package anytls

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"fmt"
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
	"github.com/sagernet/sing-box/adapter"
	AI "github.com/sagernet/sing-box/adapter/inbound"
	"github.com/sagernet/sing-box/common/listener"
	BU "github.com/sagernet/sing-box/common/uot"
	"github.com/sagernet/sing-box/internal/hmflowfallback"
	"github.com/sagernet/sing-box/internal/hmflowlatency"
	"github.com/sagernet/sing-box/log"
	"github.com/sagernet/sing-box/option"
	"github.com/sagernet/sing/common/buf"
	M "github.com/sagernet/sing/common/metadata"
	N "github.com/sagernet/sing/common/network"
	"github.com/sagernet/sing/common/uot"
)

type probeRouter struct {
	adapter.Router
	tcp        atomic.Int32
	udp        atomic.Int32
	unexpected atomic.Int32
}

func (r *probeRouter) RouteConnectionEx(_ context.Context, conn net.Conn, metadata adapter.InboundContext, onClose N.CloseHandlerFunc) {
	if metadata.Destination.Fqdn != "echo.example" {
		r.unexpected.Add(1)
	}
	r.tcp.Add(1)
	go func() {
		defer conn.Close()
		_, _ = io.Copy(conn, conn)
		if onClose != nil {
			onClose(nil)
		}
	}()
}
func (r *probeRouter) RoutePacketConnectionEx(_ context.Context, conn N.PacketConn, _ adapter.InboundContext, onClose N.CloseHandlerFunc) {
	r.udp.Add(1)
	go func() {
		defer conn.Close()
		if onClose != nil {
			defer onClose(nil)
		}
		for {
			packet := buf.NewPacket()
			packet.Resize(N.CalculateFrontHeadroom(conn), 0)
			destination, err := conn.ReadPacket(packet)
			if err != nil {
				packet.Release()
				return
			}
			if err = conn.WritePacket(packet, destination); err != nil {
				return
			}
		}
	}()
}

type probeFixture struct {
	address string
	tls     *tls.Config
	router  *probeRouter
}

func newProbeFixture(t *testing.T, enabled bool) *probeFixture {
	t.Helper()
	certificate := httptest.NewTLSServer(http.NotFoundHandler())
	serverTLS := certificate.TLS.Clone()
	certificate.Close()
	serverTLS.NextProtos = []string{"http/1.1"}
	serverTLS.MinVersion = tls.VersionTLS13
	leaf, err := x509.ParseCertificate(serverTLS.Certificates[0].Certificate[0])
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	roots.AddCert(leaf)
	clientTLS := &tls.Config{RootCAs: roots, NextProtos: []string{"http/1.1"}, MinVersion: tls.VersionTLS13}
	logger := log.NewNOPFactory().Logger()
	ctx := context.Background()
	router := &probeRouter{}
	h := &Inbound{Adapter: AI.NewAdapter("anytls", "test"), logger: logger,
		listener: listener.New(listener.Options{Context: ctx, Logger: logger}),
		router:   BU.NewRouter(newGuardedUDPRouter(ctx, router), logger)}
	if enabled {
		h.latency = hmflowlatency.New()
		t.Cleanup(func() { _ = h.latency.Close() })
	}
	fallback, err := hmflowfallback.New(strings.Repeat("e", 64))
	if err != nil {
		t.Fatal(err)
	}
	fallback.Start()
	t.Cleanup(func() { _ = fallback.Close() })
	service, err := lib.NewService(lib.ServiceConfig{Users: []lib.User{{Name: "test", Password: "correct-password"}},
		PaddingScheme: padding.DefaultPaddingScheme, Handler: (*inboundHandler)(h), Logger: logger, FallbackHandler: &s3FallbackAdapter{server: fallback}})
	if err != nil {
		t.Fatal(err)
	}
	ln, err := tls.Listen("tcp", "127.0.0.1:0", serverTLS)
	if err != nil {
		t.Fatal(err)
	}
	var connections sync.Map
	var handlers sync.WaitGroup
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			conn, acceptErr := ln.Accept()
			if acceptErr != nil {
				return
			}
			connections.Store(conn, true)
			handlers.Add(1)
			go func() {
				defer handlers.Done()
				if conn.(*tls.Conn).Handshake() != nil {
					_ = conn.Close()
					return
				}
				if service.NewConnection(ctx, hmflowfallback.BoundFirstRead(conn, time.Second), M.Socksaddr{}, nil) != nil {
					_ = conn.Close()
				}
			}()
		}
	}()
	t.Cleanup(func() {
		_ = ln.Close()
		<-done
		connections.Range(func(conn, _ any) bool { _ = conn.(net.Conn).Close(); return true })
		handlers.Wait()
	})
	return &probeFixture{address: ln.Addr().String(), tls: clientTLS, router: router}
}
func (f *probeFixture) client(t *testing.T, password string) *lib.Client {
	t.Helper()
	client, err := lib.NewClient(context.Background(), lib.ClientConfig{Password: password, Logger: log.NewNOPFactory().Logger(),
		IdleSessionCheckInterval: time.Second, IdleSessionTimeout: 10 * time.Second,
		DialOut: func(ctx context.Context) (net.Conn, error) {
			return (&tls.Dialer{Config: f.tls.Clone()}).DialContext(ctx, "tcp", f.address)
		}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = client.Close() })
	return client
}
func openProbe(t *testing.T, client *lib.Client, port uint16) net.Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	t.Cleanup(cancel)
	conn, err := client.CreateProxy(ctx, M.ParseSocksaddrHostPort(hmflowlatency.Host, port))
	if err != nil {
		t.Fatal(err)
	}
	_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
	t.Cleanup(func() { _ = conn.Close() })
	return conn
}
func readProbe(conn net.Conn, path string) (*http.Response, error) {
	if _, err := io.WriteString(conn, "HEAD "+path+" HTTP/1.1\r\nHost: "+hmflowlatency.Host+"\r\n\r\n"); err != nil {
		return nil, err
	}
	return http.ReadResponse(bufio.NewReader(conn), nil)
}

func TestLatencyRequiresTLSAndAuthenticatedContext(t *testing.T) {
	_, err := NewInbound(context.Background(), nil, log.NewNOPFactory().Logger(), "test", option.AnyTLSInboundOptions{LatencyProbe: true})
	if err == nil || !strings.Contains(err.Error(), "requires TLS") {
		t.Fatal("probe accepted without TLS")
	}
	h := &inboundHandler{latency: hmflowlatency.New()}
	defer h.latency.Close()
	client, server := net.Pipe()
	defer client.Close()
	h.NewConnectionEx(context.Background(), server, M.Socksaddr{}, M.ParseSocksaddrHostPort(hmflowlatency.Host, 80), nil)
	if _, err = client.Read(make([]byte, 1)); err == nil {
		t.Fatal("probe accepted without authentication context")
	}
}

func TestLatencyPrivateEndpointAndDisabledBehavior(t *testing.T) {
	for _, enabled := range []bool{false, true} {
		t.Run(fmt.Sprint(enabled), func(t *testing.T) {
			f := newProbeFixture(t, enabled)
			// Public HTTPS /ping must remain the unauthenticated S3 error response.
			transport := &http.Transport{TLSClientConfig: f.tls.Clone()}
			defer transport.CloseIdleConnections()
			web := &http.Client{Transport: transport, Timeout: 2 * time.Second}
			response, err := web.Get("https://" + f.address + "/ping")
			if err != nil {
				t.Fatal(err)
			}
			body, _ := io.ReadAll(response.Body)
			_ = response.Body.Close()
			if response.StatusCode != 403 || response.Header.Get("X-HMengine-Flow-Probe") != "" || !strings.Contains(string(body), "AccessDenied") {
				t.Fatal("probe exposed on public HTTPS")
			}
			client := f.client(t, "correct-password")
			response, err = readProbe(openProbe(t, client, 80), "/ping")
			if enabled {
				if err != nil {
					t.Fatal(err)
				}
				defer response.Body.Close()
				if response.StatusCode != 204 || response.Header.Get("X-HMengine-Flow-Probe") != "1" {
					t.Fatal("probe failed")
				}
			} else if err == nil {
				response.Body.Close()
				t.Fatal("disabled probe returned HTTP")
			}
			if response, err = readProbe(openProbe(t, client, 81), "/ping"); err == nil {
				response.Body.Close()
				t.Fatal("wrong internal port accepted")
			}
			wrong := f.client(t, "wrong-password")
			if response, err = readProbe(openProbe(t, wrong, 80), "/ping"); err == nil {
				response.Body.Close()
				t.Fatal("unauthenticated probe returned HTTP")
			}
			if f.router.tcp.Load() != 0 || f.router.unexpected.Load() != 0 || f.router.udp.Load() != 0 {
				t.Fatal("probe reached normal DNS/outbound routing")
			}
		})
	}
}

func TestLatencyConcurrentWithTCPAndUoT(t *testing.T) {
	f := newProbeFixture(t, true)
	client := f.client(t, "correct-password")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	tcp, err := client.CreateProxy(ctx, M.ParseSocksaddrHostPort("echo.example", 443))
	if err != nil {
		t.Fatal(err)
	}
	defer tcp.Close()
	stream, err := client.CreateProxy(ctx, uot.RequestDestination(2))
	if err != nil {
		t.Fatal(err)
	}
	destination := M.ParseSocksaddrHostPort("203.0.113.9", 53)
	udp := uot.NewLazyConn(stream, uot.Request{IsConnect: true, Destination: destination})
	defer udp.Close()
	_ = tcp.SetDeadline(time.Now().Add(5 * time.Second))
	_ = udp.SetDeadline(time.Now().Add(5 * time.Second))
	errors := make(chan error, 2)
	start := make(chan struct{})
	go func() {
		<-start
		for i := 0; i < 30; i++ {
			text := fmt.Sprintf("tcp-%02d", i)
			if _, err := io.WriteString(tcp, text); err != nil {
				errors <- err
				return
			}
			data := make([]byte, len(text))
			if _, err := io.ReadFull(tcp, data); err != nil || string(data) != text {
				errors <- fmt.Errorf("TCP changed: %v", err)
				return
			}
			time.Sleep(3 * time.Millisecond)
		}
		errors <- nil
	}()
	go func() {
		<-start
		for i := 0; i < 30; i++ {
			text := []byte(fmt.Sprintf("udp-%02d", i))
			if _, err := udp.WriteTo(text, destination.UDPAddr()); err != nil {
				errors <- err
				return
			}
			data := make([]byte, 64)
			n, _, err := udp.ReadFrom(data)
			if err != nil || string(data[:n]) != string(text) {
				errors <- fmt.Errorf("UoT changed: %v", err)
				return
			}
			time.Sleep(3 * time.Millisecond)
		}
		errors <- nil
	}()
	close(start)
	for i := 0; i < 8; i++ {
		conn := openProbe(t, client, 80)
		response, err := readProbe(conn, "/ping")
		if err != nil {
			t.Fatal(err)
		}
		if response.StatusCode != 204 {
			t.Fatal(response.StatusCode)
		}
		response.Body.Close()
		conn.Close()
	}
	response, err := readProbe(openProbe(t, client, 80), "/wrong-path")
	if err != nil {
		t.Fatal(err)
	}
	if response.StatusCode != 404 {
		t.Fatal("bad path accepted")
	}
	response.Body.Close()
	for i := 0; i < 2; i++ {
		if err := <-errors; err != nil {
			t.Fatal(err)
		}
	}
	if f.router.tcp.Load() != 1 || f.router.udp.Load() != 1 || f.router.unexpected.Load() != 0 {
		t.Fatal("probe altered normal routing")
	}
}
