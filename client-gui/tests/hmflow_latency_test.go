package adapter

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
	"testing"
	"time"

	C "github.com/metacubex/mihomo/constant"
)

type latencyAdapter struct {
	C.ProxyAdapter
	status   int
	marker   string
	fail     bool
	requests chan string
}

func (a *latencyAdapter) Name() string { return "probe-test" }
func (a *latencyAdapter) DialContext(_ context.Context, metadata *C.Metadata) (C.Conn, error) {
	if a.fail {
		return nil, errors.New("fixture dial failure")
	}
	if metadata.Host != "latency.hmengine-flow.invalid" && metadata.Host != "ordinary.invalid" {
		return nil, errors.New("unexpected destination")
	}
	client, server := net.Pipe()
	go func() {
		defer server.Close()
		_ = server.SetDeadline(time.Now().Add(time.Second))
		reader := bufio.NewReader(server)
		line, _ := reader.ReadString('\n')
		a.requests <- line
		for {
			header, err := reader.ReadString('\n')
			if err != nil || header == "\r\n" {
				break
			}
		}
		_, _ = io.WriteString(server, fmt.Sprintf("HTTP/1.1 %d Result\r\nContent-Length: 0\r\nX-HMengine-Flow-Probe: %s\r\nConnection: close\r\n\r\n", a.status, a.marker))
	}()
	return &latencyConn{raw: client}, nil
}

type latencyConn struct {
	C.Conn
	raw net.Conn
}

func (c *latencyConn) Read(p []byte) (int, error)         { return c.raw.Read(p) }
func (c *latencyConn) Write(p []byte) (int, error)        { return c.raw.Write(p) }
func (c *latencyConn) Close() error                       { return c.raw.Close() }
func (c *latencyConn) LocalAddr() net.Addr                { return c.raw.LocalAddr() }
func (c *latencyConn) RemoteAddr() net.Addr               { return c.raw.RemoteAddr() }
func (c *latencyConn) SetDeadline(t time.Time) error      { return c.raw.SetDeadline(t) }
func (c *latencyConn) SetReadDeadline(t time.Time) error  { return c.raw.SetReadDeadline(t) }
func (c *latencyConn) SetWriteDeadline(t time.Time) error { return c.raw.SetWriteDeadline(t) }

func TestHMFlowLatencyEndpointValidationAndHealthIsolation(t *testing.T) {
	for _, fixture := range []struct {
		status int
		marker string
		fail   bool
		valid  bool
	}{
		{204, "1", false, true}, {204, "", false, false}, {403, "1", false, false}, {204, "1", true, false},
	} {
		a := &latencyAdapter{status: fixture.status, marker: fixture.marker, fail: fixture.fail, requests: make(chan string, 4)}
		proxy := NewProxy(a)
		for _, alive := range []bool{true, false} {
			proxy.alive.Store(alive)
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			delay, err := proxy.URLTest(ctx, hmflowLatencyURL, nil)
			cancel()
			if fixture.valid && (err != nil || delay == 0) {
				t.Fatalf("valid probe failed: %v", err)
			}
			if !fixture.valid && err == nil {
				t.Fatal("invalid endpoint accepted")
			}
			if proxy.alive.Load() != alive || proxy.history.Len() != 0 {
				t.Fatal("probe changed business health state")
			}
			if !fixture.fail && !strings.HasPrefix(<-a.requests, "HEAD /ping ") {
				t.Fatal("unexpected HTTP request")
			}
		}
	}
}

func TestHMFlowLatencyDoesNotChangeOrdinaryURLTests(t *testing.T) {
	a := &latencyAdapter{status: 204, requests: make(chan string, 1)}
	proxy := NewProxy(a)
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if _, err := proxy.URLTest(ctx, "http://ordinary.invalid/", nil); err != nil {
		t.Fatal(err)
	}
	if !proxy.alive.Load() || proxy.history.Len() != 1 {
		t.Fatal("ordinary URL test history changed")
	}
}
