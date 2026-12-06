package adapter

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	C "github.com/metacubex/mihomo/constant"
)

type latencyAdapter struct {
	C.ProxyAdapter
	status      int
	marker      string
	fail        bool
	requests    chan string
	dialDelays  []time.Duration
	replyDelays []time.Duration
	failDial    int
	replies     map[int]latencyReply
	mu          sync.Mutex
	calls       int
	connections []*latencyConn
}

type latencyReply struct {
	status     int
	marker     string
	disconnect bool
}

func (a *latencyAdapter) snapshot() (int, []*latencyConn) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.calls, append([]*latencyConn{}, a.connections...)
}

func (a *latencyAdapter) Name() string { return "probe-test" }
func (a *latencyAdapter) DialContext(ctx context.Context, metadata *C.Metadata) (C.Conn, error) {
	a.mu.Lock()
	a.calls++
	call := a.calls
	a.mu.Unlock()
	if call <= len(a.dialDelays) && a.dialDelays[call-1] > 0 {
		timer := time.NewTimer(a.dialDelays[call-1])
		defer timer.Stop()
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-timer.C:
		}
	}
	if a.fail || a.failDial == call {
		return nil, errors.New("fixture dial failure")
	}
	if metadata.Host != "latency.hmengine-flow.invalid" && metadata.Host != "ordinary.invalid" {
		return nil, errors.New("unexpected destination")
	}
	client, server := net.Pipe()
	conn := &latencyConn{raw: client}
	a.mu.Lock()
	a.connections = append(a.connections, conn)
	a.mu.Unlock()
	reply := latencyReply{status: a.status, marker: a.marker}
	if override, ok := a.replies[call]; ok {
		reply = override
	}
	go func() {
		defer server.Close()
		_ = server.SetDeadline(time.Now().Add(time.Second))
		reader := bufio.NewReader(server)
		line, err := reader.ReadString('\n')
		if err != nil {
			return
		}
		a.requests <- line
		for {
			header, err := reader.ReadString('\n')
			if err != nil || header == "\r\n" {
				break
			}
		}
		if reply.disconnect {
			return
		}
		if call <= len(a.replyDelays) {
			time.Sleep(a.replyDelays[call-1])
		}
		_, _ = io.WriteString(server, fmt.Sprintf("HTTP/1.1 %d Result\r\nContent-Length: 0\r\nX-HMengine-Flow-Probe: %s\r\nConnection: close\r\n\r\n", reply.status, reply.marker))
	}()
	return conn, nil
}

type latencyConn struct {
	C.Conn
	raw    net.Conn
	closed atomic.Bool
}

func (c *latencyConn) Read(p []byte) (int, error)         { return c.raw.Read(p) }
func (c *latencyConn) Write(p []byte) (int, error)        { return c.raw.Write(p) }
func (c *latencyConn) Close() error                       { c.closed.Store(true); return c.raw.Close() }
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
			if !fixture.fail {
				count := 1
				if fixture.valid {
					count = 2
				}
				for i := 0; i < count; i++ {
					if !strings.HasPrefix(<-a.requests, "HEAD /ping ") {
						t.Fatal("unexpected HTTP request")
					}
				}
			}
			if _, ok := proxy.extra.Load(hmflowLatencyURL); ok {
				t.Fatal("probe changed per-URL health state")
			}
		}
	}
}

func TestHMFlowLatencyExcludesWarmupAndBothDialTimes(t *testing.T) {
	a := &latencyAdapter{status: 204, marker: "1", requests: make(chan string, 4),
		dialDelays:  []time.Duration{240 * time.Millisecond, 180 * time.Millisecond},
		replyDelays: []time.Duration{120 * time.Millisecond, 60 * time.Millisecond}}
	p := NewProxy(a)
	start := time.Now()
	delay, err := p.URLTest(context.Background(), hmflowLatencyURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	if elapsed := time.Since(start); elapsed < 580*time.Millisecond {
		t.Fatalf("warm-up skipped: %s", elapsed)
	}
	if delay < 40 || delay > 150 {
		t.Fatalf("reported %dms, expected formal 60ms without setup", delay)
	}
	if calls, connections := a.snapshot(); calls != 2 {
		t.Fatal(calls)
	} else {
		for _, c := range connections {
			if !c.closed.Load() {
				t.Fatal("leaked probe stream")
			}
		}
	}
}

func TestHMFlowLatencyFormalFailureNeverUsesWarmup(t *testing.T) {
	for _, fixture := range []struct {
		name     string
		failDial int
		reply    latencyReply
	}{
		{"dial", 2, latencyReply{204, "1", false}},
		{"missing-marker", 0, latencyReply{204, "", false}},
		{"status", 0, latencyReply{403, "1", false}},
		{"disconnect", 0, latencyReply{204, "1", true}},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			a := &latencyAdapter{status: 204, marker: "1", requests: make(chan string, 4), failDial: fixture.failDial, replies: map[int]latencyReply{2: fixture.reply}}
			p := NewProxy(a)
			p.alive.Store(false)
			delay, err := p.URLTest(context.Background(), hmflowLatencyURL, nil)
			if err == nil || delay != 0 || !strings.Contains(err.Error(), "measurement failed") {
				t.Fatalf("%d: %v", delay, err)
			}
			if calls, connections := a.snapshot(); calls != 2 {
				t.Fatal(calls)
			} else {
				for _, c := range connections {
					if !c.closed.Load() {
						t.Fatal("leaked stream")
					}
				}
			}
			if p.alive.Load() || p.history.Len() != 0 {
				t.Fatal("changed business health")
			}
		})
	}
}

func TestHMFlowLatencySharedDeadlineAndCancellation(t *testing.T) {
	for _, fixture := range []struct {
		name           string
		dials, replies []time.Duration
		wantCalls      int
	}{
		{"warmup-dial", []time.Duration{time.Second}, nil, 1},
		{"warmup-request", nil, []time.Duration{time.Second}, 1},
		{"formal-dial", []time.Duration{0, time.Second}, []time.Duration{60 * time.Millisecond}, 2},
		{"formal-request", nil, []time.Duration{60 * time.Millisecond, time.Second}, 2},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			a := &latencyAdapter{status: 204, marker: "1", requests: make(chan string, 4), dialDelays: fixture.dials, replyDelays: fixture.replies}
			p := NewProxy(a)
			ctx, cancel := context.WithTimeout(context.Background(), 120*time.Millisecond)
			defer cancel()
			start := time.Now()
			delay, err := p.URLTest(ctx, hmflowLatencyURL, nil)
			if !errors.Is(err, context.DeadlineExceeded) || delay != 0 {
				t.Fatalf("%d: %v", delay, err)
			}
			if time.Since(start) > 300*time.Millisecond {
				t.Fatal("did not share deadline")
			}
			calls, connections := a.snapshot()
			if calls != fixture.wantCalls {
				t.Fatal(calls)
			}
			for _, c := range connections {
				if !c.closed.Load() {
					t.Fatal("timeout leaked stream")
				}
			}
		})
	}
	a := &latencyAdapter{status: 204, marker: "1", requests: make(chan string, 4)}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if delay, err := NewProxy(a).URLTest(ctx, hmflowLatencyURL, nil); delay != 0 || !errors.Is(err, context.Canceled) {
		t.Fatalf("%d: %v", delay, err)
	}
	if calls, _ := a.snapshot(); calls != 0 {
		t.Fatal("dial after cancellation")
	}
}

func TestHMFlowLatencyRepeatAndUnifiedDelay(t *testing.T) {
	original := UnifiedDelay.Load()
	defer UnifiedDelay.Store(original)
	for _, unified := range []bool{false, true} {
		UnifiedDelay.Store(unified)
		a := &latencyAdapter{status: 204, marker: "1", requests: make(chan string, 8)}
		p := NewProxy(a)
		for i := 0; i < 3; i++ {
			if delay, err := p.URLTest(context.Background(), hmflowLatencyURL, nil); err != nil || delay < 1 {
				t.Fatalf("%d: %v", delay, err)
			}
		}
		if calls, connections := a.snapshot(); calls != 6 {
			t.Fatalf("extra/missing requests: %d", calls)
		} else {
			for _, c := range connections {
				if !c.closed.Load() {
					t.Fatal("repeated probe leaked stream")
				}
			}
		}
		if !p.alive.Load() || p.history.Len() != 0 {
			t.Fatal("changed business health")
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
