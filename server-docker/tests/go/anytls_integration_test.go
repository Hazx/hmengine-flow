package anytls

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/xml"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	lib "github.com/anytls/sing-anytls"
	"github.com/anytls/sing-anytls/padding"
	"github.com/sagernet/sing-box/internal/hmflowfallback"
	"github.com/sagernet/sing-box/log"
	"github.com/sagernet/sing-box/option"
	M "github.com/sagernet/sing/common/metadata"
	N "github.com/sagernet/sing/common/network"
)

type echoHandler struct{ routed atomic.Int32 }

func TestInboundFallbackRequiresTLS(t *testing.T) {
	_, err := NewInbound(context.Background(), nil, log.NewNOPFactory().Logger(), "test",
		option.AnyTLSInboundOptions{S3Fallback: &option.AnyTLSS3FallbackOptions{
			Enabled: true, HostID: strings.Repeat("a", 64),
		}})
	if err == nil || !strings.Contains(err.Error(), "requires TLS") {
		t.Fatalf("inbound accepted unencrypted S3 fallback: %v", err)
	}
}

func (h *echoHandler) NewConnectionEx(_ context.Context, conn net.Conn, _ M.Socksaddr, _ M.Socksaddr, _ N.CloseHandlerFunc) {
	h.routed.Add(1)
	go func() { defer conn.Close(); _, _ = io.Copy(conn, conn) }()
}

func TestAnyTLSAndHTTPSShareTLSListener(t *testing.T) {
	fixture := httptest.NewTLSServer(http.NotFoundHandler())
	serverTLS := fixture.TLS.Clone()
	fixture.Close()
	serverTLS.NextProtos = []string{"http/1.1"}
	cert, err := x509.ParseCertificate(serverTLS.Certificates[0].Certificate[0])
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	roots.AddCert(cert)
	clientTLS := &tls.Config{RootCAs: roots, NextProtos: []string{"http/1.1"}, MinVersion: tls.VersionTLS13}
	fallback, err := hmflowfallback.New(strings.Repeat("d", 64))
	if err != nil {
		t.Fatal(err)
	}
	fallback.Start()
	echo := &echoHandler{}
	logger := log.NewNOPFactory().Logger()
	service, err := lib.NewService(lib.ServiceConfig{
		Users:         []lib.User{{Name: "test", Password: "correct-password"}},
		PaddingScheme: padding.DefaultPaddingScheme, Handler: echo,
		FallbackHandler: &s3FallbackAdapter{server: fallback}, Logger: logger,
	})
	if err != nil {
		t.Fatal(err)
	}
	listener, err := tls.Listen("tcp", "127.0.0.1:0", serverTLS)
	if err != nil {
		t.Fatal(err)
	}
	var connections sync.Map
	var handlers sync.WaitGroup
	acceptDone := make(chan struct{})
	go func() {
		defer close(acceptDone)
		for {
			conn, acceptErr := listener.Accept()
			if acceptErr != nil {
				return
			}
			connections.Store(conn, true)
			handlers.Add(1)
			go func() {
				defer handlers.Done()
				if err := conn.(*tls.Conn).Handshake(); err != nil {
					conn.Close()
					return
				}
				if err := service.NewConnection(context.Background(), hmflowfallback.BoundFirstRead(conn, time.Second), M.Socksaddr{}, nil); err != nil {
					conn.Close()
				}
			}()
		}
	}()
	t.Cleanup(func() {
		listener.Close()
		<-acceptDone
		connections.Range(func(key, _ any) bool { key.(net.Conn).Close(); return true })
		fallback.Close()
		handlers.Wait()
	})
	address := listener.Addr().String()
	transport := &http.Transport{TLSClientConfig: clientTLS.Clone()}
	defer transport.CloseIdleConnections()
	web := &http.Client{Transport: transport, Timeout: 3 * time.Second}
	for _, test := range []struct{ method, accept string }{
		{"GET", "application/xml"}, {"HEAD", "application/xml"},
		{"GET", "text/html,application/xml;q=0.9"}, {"HEAD", "text/html"},
	} {
		request, _ := http.NewRequest(test.method, "https://"+address+"/bucket/object?token=not-for-reflection", nil)
		request.Header.Set("Accept", test.accept)
		response, err := web.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		data, _ := io.ReadAll(response.Body)
		response.Body.Close()
		if response.StatusCode != 403 || response.TLS == nil || response.TLS.Version != tls.VersionTLS13 {
			t.Fatal("fallback did not preserve HTTPS/TLS 1.3")
		}
		if strings.Contains(string(data), "not-for-reflection") {
			t.Fatal("query leaked into fallback response")
		}
		if test.method == "HEAD" {
			if len(data) != 0 {
				t.Fatal("HEAD returned a body")
			}
			continue
		}
		if strings.HasPrefix(response.Header.Get("Content-Type"), "text/html") {
			if !strings.HasPrefix(test.accept, "text/html") || !strings.Contains(string(data), "<title>AccessDenied</title>") {
				t.Fatal("invalid browser fallback title")
			}
			continue
		}
		if strings.HasPrefix(test.accept, "text/html") {
			t.Fatal("browser request did not receive HTML")
		}
		var body struct{ Code, Message, Resource, RequestId, HostId string }
		if err = xml.Unmarshal(data, &body); err != nil {
			t.Fatal(err)
		}
		if body.Code != "AccessDenied" || body.Resource != "/bucket/object" || body.RequestId != response.Header.Get("X-Amz-Request-Id") {
			t.Fatal("invalid S3 XML response")
		}
	}
	client, err := lib.NewClient(context.Background(), lib.ClientConfig{
		Password: "correct-password", Logger: logger,
		IdleSessionCheckInterval: time.Second, IdleSessionTimeout: time.Second,
		DialOut: func(ctx context.Context) (net.Conn, error) {
			return (&tls.Dialer{Config: clientTLS.Clone()}).DialContext(ctx, "tcp", address)
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	proxy, err := client.CreateProxy(ctx, M.ParseSocksaddrHostPort("echo.example", 443))
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()
	_ = proxy.SetDeadline(time.Now().Add(3 * time.Second))
	_, err = io.WriteString(proxy, "authenticated-traffic")
	if err != nil {
		t.Fatal(err)
	}
	data := make([]byte, len("authenticated-traffic"))
	if _, err = io.ReadFull(proxy, data); err != nil || string(data) != "authenticated-traffic" {
		t.Fatalf("valid AnyTLS traffic did not reach its target: %v", err)
	}
	if echo.routed.Load() != 1 {
		t.Fatal("unauthenticated HTTP was routed as proxy traffic")
	}
	// A browser without the imported self-signed certificate must reject it.
	if conn, err := tls.DialWithDialer(&net.Dialer{Timeout: time.Second}, "tcp", address,
		&tls.Config{RootCAs: x509.NewCertPool()}); err == nil {
		conn.Close()
		t.Fatal("untrusted self-signed certificate was accepted")
	}
	malformed, err := tls.Dial("tcp", address, clientTLS.Clone())
	if err != nil {
		t.Fatal(err)
	}
	defer malformed.Close()
	_ = malformed.SetDeadline(time.Now().Add(3 * time.Second))
	_, _ = io.WriteString(malformed, "INVALID\x00\r\n\r\n")
	bad, err := http.ReadResponse(bufio.NewReader(malformed), nil)
	if err == nil {
		defer bad.Body.Close()
		if bad.StatusCode != http.StatusBadRequest {
			t.Fatalf("malformed request returned unexpected status: %d", bad.StatusCode)
		}
	}
}
