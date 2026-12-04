package http

import (
	stdbufio "bufio"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	stdhttp "net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sagernet/sing/common/auth"
	"github.com/sagernet/sing/common/bufio"
	M "github.com/sagernet/sing/common/metadata"
	N "github.com/sagernet/sing/common/network"
)

type lifecycleDialHandler struct{ fail bool }

func (h lifecycleDialHandler) NewConnectionEx(ctx context.Context, conn net.Conn, source, destination M.Socksaddr, onClose N.CloseHandlerFunc) {
	if h.fail {
		N.CloseOnHandshakeFailure(conn, onClose, errors.New("test target dial failure"))
		return
	}
	upstream, err := net.DialTimeout("tcp", destination.String(), time.Second)
	if err != nil {
		N.CloseOnHandshakeFailure(conn, onClose, err)
		return
	}
	defer upstream.Close()
	defer conn.Close()
	err = bufio.CopyConn(ctx, conn, upstream)
	if onClose != nil {
		onClose(err)
	}
}

type lifecycleResult struct {
	err, closedWith error
	callbacks       int32
}

func lifecycleProxy(t *testing.T, fail bool, authenticators ...*auth.Authenticator) (*net.TCPConn, <-chan lifecycleResult) {
	t.Helper()
	var authenticator *auth.Authenticator
	if len(authenticators) > 0 {
		authenticator = authenticators[0]
	}
	listener, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	client, err := net.DialTCP("tcp4", nil, listener.Addr().(*net.TCPAddr))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { client.Close() })
	server, err := listener.AcceptTCP()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { server.Close() })
	client.SetDeadline(time.Now().Add(4 * time.Second))
	server.SetDeadline(time.Now().Add(4 * time.Second))
	done := make(chan lifecycleResult, 1)
	go func() {
		var calls atomic.Int32
		var closedWith error
		onClose := func(err error) { calls.Add(1); closedWith = err }
		err := HandleConnectionEx(context.Background(), server, NewReader(server), authenticator, lifecycleDialHandler{fail}, M.SocksaddrFromNet(server.RemoteAddr()), onClose)
		// Match the core HTTP inbound's failure cleanup contract.
		if err != nil {
			server.Close()
			onClose(err)
		}
		done <- lifecycleResult{err, closedWith, calls.Load()}
	}()
	return client, done
}

func lifecycleDone(t *testing.T, done <-chan lifecycleResult, success bool) {
	t.Helper()
	select {
	case result := <-done:
		if (result.err == nil) != success || (result.closedWith == nil) != success || result.callbacks != 1 {
			t.Fatalf("unexpected completion: %+v", result)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("HTTP connection was not released")
	}
}

func lifecycleTarget(t *testing.T) *httptest.Server {
	t.Helper()
	target := httptest.NewServer(stdhttp.HandlerFunc(func(w stdhttp.ResponseWriter, r *stdhttp.Request) {
		if r.Method == "POST" {
			_, _ = io.Copy(io.Discard, r.Body)
			w.WriteHeader(stdhttp.StatusBadRequest)
			return
		}
		if r.URL.Path == "/redirect" {
			w.Header().Set("Location", "https://target.example/")
			w.WriteHeader(stdhttp.StatusMovedPermanently)
			_, _ = io.WriteString(w, "redirect")
			return
		}
		if r.URL.Path == "/truncated" {
			conn, _, err := w.(stdhttp.Hijacker).Hijack()
			if err != nil {
				return
			}
			_, _ = io.WriteString(conn, "HTTP/1.1 200 OK\r\nContent-Length: 20\r\n\r\nshort")
			conn.Close()
			return
		}
		_, _ = io.WriteString(w, "ok")
	}))
	t.Cleanup(target.Close)
	return target
}

func lifecycleGet(t *testing.T, conn net.Conn, reader *stdbufio.Reader, target string, keepAlive bool, status int, credentials ...string) {
	t.Helper()
	headers := "Connection: close"
	if keepAlive {
		headers = "Proxy-Connection: Keep-Alive"
	}
	if len(credentials) > 0 {
		headers += "\r\nProxy-Authorization: Basic " + credentials[0]
	}
	if _, err := fmt.Fprintf(conn, "GET %s HTTP/1.1\r\nHost: target.example\r\n%s\r\n\r\n", target, headers); err != nil {
		t.Fatal(err)
	}
	response, err := stdhttp.ReadResponse(reader, nil)
	if err != nil {
		t.Fatal(err)
	}
	data, err := io.ReadAll(response.Body)
	response.Body.Close()
	if err != nil || response.StatusCode != status || len(data) == 0 {
		t.Fatalf("HTTP response: status=%d data=%q error=%v", response.StatusCode, data, err)
	}
}

func TestHTTPLifecycleNormalCompletion(t *testing.T) {
	for _, mode := range []string{"short", "curl-301", "keep-alive-reuse"} {
		t.Run(mode, func(t *testing.T) {
			target := lifecycleTarget(t)
			conn, done := lifecycleProxy(t, false)
			reader := stdbufio.NewReader(conn)
			if mode == "short" {
				lifecycleGet(t, conn, reader, target.URL+"/", false, 200)
			} else {
				lifecycleGet(t, conn, reader, target.URL+"/redirect", true, 301)
				if mode == "keep-alive-reuse" {
					lifecycleGet(t, conn, reader, target.URL+"/", true, 200)
				}
				conn.Close()
			}
			lifecycleDone(t, done, true)
		})
	}
}

func TestHTTPLifecyclePreservesIncompleteRequests(t *testing.T) {
	for _, test := range []struct {
		name, partial string
		completed     bool
	}{
		{"initial-empty", "", false},
		{"initial-header", "GET http://target.example/ HTTP/1.1\r\nHost:", false},
		{"next-header", "GET http://target.example/ HTTP/1.1\r\nHost:", true},
		{"next-blank-line", "\r\n", true},
	} {
		t.Run(test.name, func(t *testing.T) {
			target := lifecycleTarget(t)
			conn, done := lifecycleProxy(t, false)
			if test.completed {
				lifecycleGet(t, conn, stdbufio.NewReader(conn), target.URL+"/", true, 200)
			}
			_, _ = io.WriteString(conn, test.partial)
			conn.CloseWrite()
			lifecycleDone(t, done, false)
		})
	}
}

func TestHTTPLifecyclePreservesTransferFailures(t *testing.T) {
	for _, mode := range []string{"dial", "request-body", "response-body"} {
		t.Run(mode, func(t *testing.T) {
			target := lifecycleTarget(t)
			conn, done := lifecycleProxy(t, mode == "dial")
			if mode == "request-body" {
				_, _ = fmt.Fprintf(conn, "POST %s/ HTTP/1.1\r\nHost: target.example\r\nProxy-Connection: keep-alive\r\nContent-Length: 16\r\n\r\nabc", target.URL)
				conn.CloseWrite()
			} else {
				path := "/"
				if mode == "response-body" {
					path = "/truncated"
				}
				_, _ = fmt.Fprintf(conn, "GET %s%s HTTP/1.1\r\nHost: target.example\r\nProxy-Connection: keep-alive\r\n\r\n", target.URL, path)
			}
			if response, err := stdhttp.ReadResponse(stdbufio.NewReader(conn), nil); err == nil {
				_, _ = io.Copy(io.Discard, response.Body)
				response.Body.Close()
			}
			lifecycleDone(t, done, false)
		})
	}
}

func TestHTTPReaderRetainsHeaderLimit(t *testing.T) {
	request := "GET http://target.example/ HTTP/1.1\r\nX-Large: " + strings.Repeat("x", stdhttp.DefaultMaxHeaderBytes+1) + "\r\n\r\n"
	_, err := NewReader(strings.NewReader(request)).ReadRequest()
	if !errors.Is(err, errHeaderTooLarge) {
		t.Fatalf("header limit no longer applies: %v", err)
	}
}

func TestHTTPLifecyclePreservesAuthenticationFailures(t *testing.T) {
	for _, keepAlive := range []bool{false, true} {
		t.Run(fmt.Sprintf("keep-alive-%t", keepAlive), func(t *testing.T) {
			target := lifecycleTarget(t)
			au := auth.NewAuthenticator([]auth.User{{Username: "u", Password: "p"}})
			conn, done := lifecycleProxy(t, false, au)
			reader := stdbufio.NewReader(conn)
			lifecycleGet(t, conn, reader, target.URL+"/", true, 200, base64.StdEncoding.EncodeToString([]byte("u:p")))
			lifecycleGet(t, conn, reader, target.URL+"/", keepAlive, 407, base64.StdEncoding.EncodeToString([]byte("u:bad")))
			conn.CloseWrite()
			lifecycleDone(t, done, false)
		})
	}
}
