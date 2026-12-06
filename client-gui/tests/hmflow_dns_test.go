package dns

import (
	"bytes"
	"context"
	"errors"
	"net"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	D "github.com/miekg/dns"
)

type hmflowTestDNS struct {
	address string
	mu      sync.Mutex
	calls   []string
}

func hmflowDNSFixture(t *testing.T, response func(string, *D.Msg) *D.Msg) *hmflowTestDNS {
	t.Helper()
	tcp, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	udp, err := net.ListenPacket("udp", tcp.Addr().String())
	if err != nil {
		tcp.Close()
		t.Fatal(err)
	}
	f := &hmflowTestDNS{address: tcp.Addr().String()}
	for _, network := range []string{"udp", "tcp"} {
		network := network
		server := &D.Server{Handler: D.HandlerFunc(func(w D.ResponseWriter, q *D.Msg) {
			f.mu.Lock()
			f.calls = append(f.calls, network)
			f.mu.Unlock()
			if answer := response(network, q); answer != nil {
				_ = w.WriteMsg(answer)
			}
		})}
		if network == "udp" {
			server.PacketConn = udp
		} else {
			server.Listener = tcp
		}
		ready := make(chan struct{})
		server.NotifyStartedFunc = func() { close(ready) }
		go func() { _ = server.ActivateAndServe() }()
		<-ready
		t.Cleanup(func() { _ = server.Shutdown() })
	}
	return f
}

func (f *hmflowTestDNS) sequence() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string{}, f.calls...)
}

func hmflowDNSAnswer(q *D.Msg) *D.Msg {
	m := new(D.Msg)
	m.SetReply(q)
	rr, _ := D.NewRR(q.Question[0].Name + " 30 IN A 203.0.113.53")
	m.Answer = []D.RR{rr}
	return m
}

func hmflowDNSQuestion() *D.Msg {
	m := new(D.Msg)
	m.SetQuestion("test.example.", D.TypeA)
	return m
}

func TestHMFlowDNSModes(t *testing.T) {
	for _, mode := range []string{"udp-tcp", "tcp-udp", "udp", "tcp"} {
		t.Run(mode, func(t *testing.T) {
			f := hmflowDNSFixture(t, func(_ string, q *D.Msg) *D.Msg { return hmflowDNSAnswer(q) })
			q := hmflowDNSQuestion()
			original, _ := q.Pack()
			m, err := hmflowDNSExchange(context.Background(), q, mode, f.address, (&net.Dialer{}).DialContext)
			if err != nil || len(m.Answer) != 1 {
				t.Fatalf("response %v: %v", m, err)
			}
			after, _ := q.Pack()
			if !bytes.Equal(after, original) {
				t.Fatal("mutated query")
			}
			if got := f.sequence(); !reflect.DeepEqual(got, []string{strings.Split(mode, "-")[0]}) {
				t.Fatal(got)
			}
		})
	}
}

func TestHMFlowDNSReplyFallback(t *testing.T) {
	for _, mode := range []string{"udp-tcp", "tcp-udp"} {
		for _, failure := range []string{"truncated", "servfail", "refused"} {
			t.Run(mode+"/"+failure, func(t *testing.T) {
				first := strings.Split(mode, "-")[0]
				f := hmflowDNSFixture(t, func(network string, q *D.Msg) *D.Msg {
					m := hmflowDNSAnswer(q)
					if network == first {
						switch failure {
						case "truncated":
							m.Truncated = true
						case "servfail":
							m.Rcode = D.RcodeServerFailure
						case "refused":
							m.Rcode = D.RcodeRefused
						}
					}
					return m
				})
				m, err := hmflowDNSExchange(context.Background(), hmflowDNSQuestion(), mode, f.address, (&net.Dialer{}).DialContext)
				if err != nil || m.Truncated || m.Rcode != D.RcodeSuccess {
					t.Fatalf("%v: %v", m, err)
				}
				if got := f.sequence(); !reflect.DeepEqual(got, strings.Split(mode, "-")) {
					t.Fatal(got)
				}
			})
		}
	}
}

func TestHMFlowDNSStrictTransport(t *testing.T) {
	for _, mode := range []string{"udp", "tcp"} {
		t.Run(mode, func(t *testing.T) {
			f := hmflowDNSFixture(t, func(_ string, q *D.Msg) *D.Msg { m := hmflowDNSAnswer(q); m.Truncated = true; return m })
			_, err := hmflowDNSExchange(context.Background(), hmflowDNSQuestion(), mode, f.address, (&net.Dialer{}).DialContext)
			if err == nil || !strings.Contains(err.Error(), "truncated") {
				t.Fatal(err)
			}
			if got := f.sequence(); !reflect.DeepEqual(got, []string{mode}) {
				t.Fatal(got)
			}
		})
	}
}

func TestHMFlowDNSNegativeAndEmptyAnswers(t *testing.T) {
	for _, rcode := range []int{D.RcodeNameError, D.RcodeSuccess} {
		for _, mode := range []string{"udp-tcp", "tcp-udp"} {
			f := hmflowDNSFixture(t, func(_ string, q *D.Msg) *D.Msg { m := new(D.Msg); m.SetReply(q); m.Rcode = rcode; return m })
			m, err := hmflowDNSExchange(context.Background(), hmflowDNSQuestion(), mode, f.address, (&net.Dialer{}).DialContext)
			if err != nil || m.Rcode != rcode {
				t.Fatalf("%v: %v", m, err)
			}
			if got := f.sequence(); !reflect.DeepEqual(got, []string{strings.Split(mode, "-")[0]}) {
				t.Fatal(got)
			}
		}
	}
}

func TestHMFlowDNSUnsupportedUDPAndDialFailure(t *testing.T) {
	f := hmflowDNSFixture(t, func(_ string, q *D.Msg) *D.Msg { return hmflowDNSAnswer(q) })
	for _, mode := range []string{"udp-tcp", "tcp-udp", "udp", "tcp"} {
		var calls []string
		dial := func(ctx context.Context, network, address string) (net.Conn, error) {
			calls = append(calls, network)
			if address != f.address {
				t.Fatal("changed resolver address")
			}
			if network == "udp" {
				return nil, errors.New("proxy adapter [UPSTREAM] UDP is not supported")
			}
			return (&net.Dialer{}).DialContext(ctx, network, address)
		}
		_, err := hmflowDNSExchange(context.Background(), hmflowDNSQuestion(), mode, f.address, dial)
		if mode == "udp" {
			if err == nil || !strings.Contains(err.Error(), "UDP is not supported") {
				t.Fatal(err)
			}
		} else if err != nil {
			t.Fatal(err)
		}
		want := []string{"tcp"}
		if strings.HasPrefix(mode, "udp") {
			want = []string{"udp"}
			if mode == "udp-tcp" {
				want = append(want, "tcp")
			}
		}
		if !reflect.DeepEqual(calls, want) {
			t.Fatalf("%s: %v", mode, calls)
		}
	}
	for _, mode := range []string{"udp-tcp", "tcp-udp", "udp", "tcp"} {
		var calls []string
		_, err := hmflowDNSExchange(context.Background(), hmflowDNSQuestion(), mode, f.address, func(_ context.Context, network, _ string) (net.Conn, error) {
			calls = append(calls, network)
			return nil, errors.New("blocked")
		})
		if err == nil || !reflect.DeepEqual(calls, strings.Split(mode, "-")) {
			t.Fatalf("%s: %v: %v", mode, calls, err)
		}
	}
}

func TestHMFlowDNSTimeoutThenFallback(t *testing.T) {
	for _, mode := range []string{"udp-tcp", "tcp-udp"} {
		t.Run(mode, func(t *testing.T) {
			first := strings.Split(mode, "-")[0]
			f := hmflowDNSFixture(t, func(network string, q *D.Msg) *D.Msg {
				if network == first {
					return nil
				}
				return hmflowDNSAnswer(q)
			})
			start := time.Now()
			m, err := hmflowDNSExchange(context.Background(), hmflowDNSQuestion(), mode, f.address, (&net.Dialer{}).DialContext)
			if err != nil || len(m.Answer) != 1 {
				t.Fatalf("%v: %v", m, err)
			}
			if elapsed := time.Since(start); elapsed < 1900*time.Millisecond || elapsed > 4500*time.Millisecond {
				t.Fatal(elapsed)
			}
			if !reflect.DeepEqual(f.sequence(), strings.Split(mode, "-")) {
				t.Fatal(f.sequence())
			}
		})
	}
}

func TestHMFlowDNSShortDeadlineAndCancellation(t *testing.T) {
	f := hmflowDNSFixture(t, func(network string, q *D.Msg) *D.Msg {
		if network == "udp" {
			return nil
		}
		return hmflowDNSAnswer(q)
	})
	ctx, cancel := context.WithTimeout(context.Background(), 800*time.Millisecond)
	defer cancel()
	if _, err := hmflowDNSExchange(ctx, hmflowDNSQuestion(), "udp-tcp", f.address, (&net.Dialer{}).DialContext); err != nil {
		t.Fatal(err)
	}
	ctx, cancel = context.WithCancel(context.Background())
	time.AfterFunc(30*time.Millisecond, cancel)
	var calls []string
	dial := func(ctx context.Context, network, address string) (net.Conn, error) {
		calls = append(calls, network)
		return (&net.Dialer{}).DialContext(ctx, network, address)
	}
	start := time.Now()
	_, err := hmflowDNSExchange(ctx, hmflowDNSQuestion(), "udp-tcp", f.address, dial)
	if !errors.Is(err, context.Canceled) || time.Since(start) > 500*time.Millisecond {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(calls, []string{"udp"}) {
		t.Fatal(calls)
	}
	ctx, cancel = context.WithCancel(context.Background())
	cancel()
	_, err = hmflowDNSExchange(ctx, hmflowDNSQuestion(), "udp-tcp", f.address, func(context.Context, string, string) (net.Conn, error) {
		t.Fatal("dial after cancellation")
		return nil, nil
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}

func TestHMFlowDNSInvalidMode(t *testing.T) {
	_, err := hmflowDNSExchange(context.Background(), hmflowDNSQuestion(), "auto", "127.0.0.1:53", func(context.Context, string, string) (net.Conn, error) {
		t.Fatal("invalid mode dialed")
		return nil, nil
	})
	if err == nil {
		t.Fatal("accepted unknown mode")
	}
}
