package adapter

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/http/httptrace"
	"time"

	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/transport/anytls/session"
)

type hmflowTimingKey struct{}

// HMFlowLatencyTiming contains only phase durations and coarse transport metadata.
type HMFlowLatencyTiming struct {
	WarmupMS    int64  `json:"warmupMs"`
	SubstreamMS int64  `json:"substreamMs"`
	WriteMS     *int64 `json:"writeMs,omitempty"`
	ResponseMS  *int64 `json:"responseMs,omitempty"`
	Session     string `json:"session"`
	Family      string `json:"family"`
}

func WithHMFlowLatencyTiming(ctx context.Context, timing *HMFlowLatencyTiming) context.Context {
	return context.WithValue(ctx, hmflowTimingKey{}, timing)
}

// hmflowLatency discards warm-up timing and measures a fresh authenticated substream.
func (p *Proxy) hmflowLatency(ctx context.Context) (uint16, error) {
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	addr, err := urlToMetadata(hmflowLatencyURL)
	if err != nil {
		return 0, err
	}
	timing, _ := ctx.Value(hmflowTimingKey{}).(*HMFlowLatencyTiming)
	warmupStart := time.Now()
	if _, err = p.hmflowLatencyRequest(ctx, &addr, nil); err != nil {
		return 0, fmt.Errorf("HMFlow: latency warm-up failed: %w", err)
	}
	if timing != nil {
		timing.WarmupMS = time.Since(warmupStart).Milliseconds()
	}
	elapsed, err := p.hmflowLatencyRequest(ctx, &addr, timing)
	if err != nil {
		return 0, fmt.Errorf("HMFlow: latency measurement failed: %w", err)
	}
	ms := elapsed / time.Millisecond
	if ms < 1 {
		ms = 1
	}
	return uint16(ms), nil
}

func (p *Proxy) hmflowLatencyRequest(ctx context.Context, addr *C.Metadata, timing *HMFlowLatencyTiming) (time.Duration, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	req, err := http.NewRequest(http.MethodHead, hmflowLatencyURL, nil)
	if err != nil {
		return 0, err
	}
	req.Close = true
	dialContext := ctx
	var wrote chan time.Time
	if timing != nil {
		dialContext = session.WithHMFlowSessionObserver(ctx, func(reused bool, peer net.Addr) {
			timing.Session = "new"
			if reused {
				timing.Session = "reused"
			}
			if tcp, ok := peer.(*net.TCPAddr); ok {
				switch {
				case tcp.IP.To4() != nil:
					timing.Family = "IPv4"
				case tcp.IP.To16() != nil:
					timing.Family = "IPv6"
				}
			}
		})
		wrote = make(chan time.Time, 1)
		ctx = httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
			WroteRequest: func(info httptrace.WroteRequestInfo) {
				if info.Err == nil {
					select {
					case wrote <- time.Now():
					default:
					}
				}
			},
		})
	}
	req = req.WithContext(ctx)
	dialStart := time.Now()
	instance, err := p.DialContext(dialContext, addr)
	if timing != nil {
		timing.SubstreamMS = time.Since(dialStart).Milliseconds()
	}
	if err != nil {
		return 0, err
	}
	defer instance.Close()
	stop := context.AfterFunc(ctx, func() { _ = instance.Close() })
	defer stop()
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	transport := &http.Transport{
		DisableKeepAlives: true,
		DialContext:       func(context.Context, string, string) (net.Conn, error) { return instance, nil },
	}
	client := &http.Client{
		Transport:     transport,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	defer client.CloseIdleConnections()
	// TCP/TLS and substream establishment finish before the measured request.
	start := time.Now()
	resp, err := client.Do(req)
	received := time.Now()
	elapsed := received.Sub(start)
	if timing != nil {
		select {
		case written := <-wrote:
			if !written.Before(start) && !written.After(received) {
				writeMS := written.Sub(start).Milliseconds()
				responseMS := received.Sub(written).Milliseconds()
				timing.WriteMS, timing.ResponseMS = &writeMS, &responseMS
			}
		default:
		}
	}
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	if resp.StatusCode != http.StatusNoContent || resp.Header.Get("X-HMengine-Flow-Probe") != "1" {
		return 0, fmt.Errorf("HMFlow: latency endpoint unavailable (HTTP %d)", resp.StatusCode)
	}
	return elapsed, nil
}
