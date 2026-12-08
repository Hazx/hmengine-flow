package anytls

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/binary"
	"io"
	"net"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/metacubex/mihomo/transport/anytls/padding"
	"github.com/metacubex/mihomo/transport/anytls/session"
	"github.com/metacubex/mihomo/transport/vmess"
	M "github.com/metacubex/sing/common/metadata"
	N "github.com/metacubex/sing/common/network"
)

type healthDialer struct {
	N.Dialer
	address string
	calls   atomic.Int32
}

func (d *healthDialer) DialContext(ctx context.Context, network string, destination M.Socksaddr) (net.Conn, error) {
	d.calls.Add(1)
	return (&net.Dialer{}).DialContext(ctx, network, d.address)
}

func TestHMFlowHealthAuthenticatedHeartbeat(t *testing.T) {
	for _, mode := range []string{"native", "wrong-password", "invalid-response", "timeout", "tls-untrusted"} {
		t.Run(mode, func(t *testing.T) {
			sample := httptest.NewTLSServer(nil)
			serverTLS := sample.TLS.Clone()
			sample.Close()
			listener, err := tls.Listen("tcp", "127.0.0.1:0", serverTLS)
			if err != nil {
				t.Fatal(err)
			}
			defer listener.Close()
			var streams atomic.Int32
			done := make(chan struct{})
			go func() {
				defer close(done)
				conn, err := listener.Accept()
				if err != nil {
					return
				}
				defer conn.Close()
				_ = conn.SetDeadline(time.Now().Add(time.Second))
				auth := make([]byte, 34)
				if _, err = io.ReadFull(conn, auth); err != nil {
					return
				}
				pw := sha256.Sum256([]byte("secret"))
				if string(auth[:32]) != string(pw[:]) {
					return
				}
				if _, err = io.CopyN(io.Discard, conn, int64(binary.BigEndian.Uint16(auth[32:]))); err != nil {
					return
				}
				if mode == "native" || mode == "wrong-password" {
					var pad atomic.Pointer[padding.PaddingFactory]
					padding.UpdatePaddingScheme(padding.DefaultPaddingScheme, &pad)
					s := session.NewServerSession(conn, func(*session.Stream) { streams.Add(1) }, &pad)
					s.Run()
					return
				}
				// Consume SETTINGS and HEART_REQUEST; no SYN or destination is sent.
				for i := 0; i < 2; i++ {
					var h [7]byte
					if _, err = io.ReadFull(conn, h[:]); err != nil {
						return
					}
					if (i == 0 && h[0] != 4) || (i == 1 && h[0] != 8) {
						streams.Add(1)
						return
					}
					_, err = io.CopyN(io.Discard, conn, int64(binary.BigEndian.Uint16(h[5:])))
					if err != nil {
						return
					}
				}
				if mode == "timeout" {
					_, _ = io.Copy(io.Discard, conn)
					return
				}
				_, _ = conn.Write([]byte{9, 0, 0, 0, 2, 0, 0})
			}()
			d := &healthDialer{address: listener.Addr().String()}
			pw := "secret"
			if mode == "wrong-password" {
				pw = "wrong"
			}
			c := NewClient(context.Background(), ClientConfig{Password: pw, Dialer: d, Server: M.ParseSocksaddr(listener.Addr().String()), TLSConfig: &vmess.TLSConfig{Host: "example.com", SkipCertVerify: mode != "tls-untrusted"}})
			defer c.Close()
			ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
			defer cancel()
			err = c.HMFlowHealth(ctx)
			if mode == "native" && err != nil {
				t.Fatal(err)
			}
			if mode != "native" && err == nil {
				t.Fatal("accepted failed health check")
			}
			<-done
			if streams.Load() != 0 {
				t.Fatal("health check opened a target stream")
			}
			if d.calls.Load() != 1 {
				t.Fatal("health check did not use configured dialer")
			}
		})
	}
}

func TestHMFlowHealthCancellation(t *testing.T) {
	d := &healthDialer{address: "127.0.0.1:1"}
	c := NewClient(context.Background(), ClientConfig{Password: "secret", Dialer: d, TLSConfig: &vmess.TLSConfig{Host: "example.com"}})
	defer c.Close()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if c.HMFlowHealth(ctx) == nil {
		t.Fatal("cancelled health check succeeded")
	}
}
