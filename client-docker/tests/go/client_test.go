package anytls_test

import (
	"bufio"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	stdjson "encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/miekg/dns"
	box "github.com/sagernet/sing-box"
	"github.com/sagernet/sing-box/adapter"
	"github.com/sagernet/sing-box/common/hmflowtcp"
	"github.com/sagernet/sing-box/include"
	"github.com/sagernet/sing-box/log"
	"github.com/sagernet/sing-box/option"
	"github.com/sagernet/sing-box/protocol/anytls"
	"github.com/sagernet/sing/common"
	"github.com/sagernet/sing/common/buf"
	"github.com/sagernet/sing/common/canceler"
	sjson "github.com/sagernet/sing/common/json"
	M "github.com/sagernet/sing/common/metadata"
	N "github.com/sagernet/sing/common/network"
	"github.com/sagernet/sing/common/uot"
	"github.com/sagernet/sing/protocol/socks"
	"github.com/sagernet/sing/protocol/socks/socks5"
	"github.com/sagernet/sing/service"
)

type fixtureDNS struct{ adapter.DNSRouter }

func (*fixtureDNS) Lookup(context.Context, string, adapter.DNSQueryOptions) ([]netip.Addr, error) {
	return []netip.Addr{netip.MustParseAddr("198.51.100.1")}, nil
}

type fixtureRouter struct {
	adapter.Router
	httpAddress, httpsAddress string
	udpTargets                map[string]string
	udpPackets                atomic.Int32
	activeUDP                 atomic.Int32
	connections               sync.Map
}

func (r *fixtureRouter) RouteConnectionEx(ctx context.Context, conn net.Conn, metadata adapter.InboundContext, onClose N.CloseHandlerFunc) {
	target := r.httpAddress
	if metadata.Destination.Port == 443 {
		target = r.httpsAddress
	}
	upstream, err := (&net.Dialer{Timeout: time.Second}).DialContext(ctx, "tcp", target)
	if err != nil {
		N.CloseOnHandshakeFailure(conn, onClose, err)
		return
	}
	r.connections.Store(conn, true)
	go func() {
		defer r.connections.Delete(conn)
		defer conn.Close()
		defer upstream.Close()
		go io.Copy(upstream, conn)
		_, err := io.Copy(conn, upstream)
		if onClose != nil {
			onClose(err)
		}
	}()
}

func (r *fixtureRouter) RoutePacketConnectionEx(_ context.Context, conn N.PacketConn, _ adapter.InboundContext, onClose N.CloseHandlerFunc) {
	r.activeUDP.Add(1)
	r.connections.Store(conn, true)
	go func() {
		defer r.activeUDP.Add(-1)
		defer r.connections.Delete(conn)
		defer conn.Close()
		if onClose != nil {
			defer onClose(nil)
		}
		for {
			buffer := buf.NewPacket()
			buffer.Resize(N.CalculateFrontHeadroom(conn), 0)
			destination, err := conn.ReadPacket(buffer)
			if err != nil {
				buffer.Release()
				return
			}
			target, ok := r.udpTargets[destination.Addr.String()]
			if !ok {
				buffer.Release()
				return
			}
			r.udpPackets.Add(1)
			udp, err := net.DialTimeout("udp", target, time.Second)
			if err != nil {
				buffer.Release()
				return
			}
			_ = udp.SetDeadline(time.Now().Add(time.Second))
			_, err = udp.Write(buffer.Bytes())
			buffer.Resize(N.CalculateFrontHeadroom(conn), 0)
			var response [2048]byte
			if err == nil {
				var n int
				n, err = udp.Read(response[:])
				if err == nil {
					_, _ = buffer.Write(response[:n])
				}
			}
			udp.Close()
			if err != nil {
				buffer.Release()
				return
			}
			if err = conn.WritePacket(buffer, destination); err != nil {
				return
			}
		}
	}()
}

type flowFixture struct {
	serverPort    int
	certPath, pin string
	rootPool      *x509.CertPool
	router        *fixtureRouter
}

func freePort(t *testing.T) int {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := l.Addr().(*net.TCPAddr).Port
	l.Close()
	return port
}

func udpEcho(t *testing.T, prefix string) string {
	t.Helper()
	conn, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	go func() {
		var buffer [2048]byte
		for {
			n, addr, err := conn.ReadFrom(buffer[:])
			if err != nil {
				return
			}
			_, _ = conn.WriteTo(append([]byte(prefix), buffer[:n]...), addr)
		}
	}()
	return conn.LocalAddr().String()
}

func newFlowFixture(t *testing.T, congestion ...string) *flowFixture {
	t.Helper()
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Proxy-Authorization") != "" {
			t.Error("proxy password leaked to target")
		}
		_, _ = io.WriteString(w, "flow-target")
	})
	plain := httptest.NewServer(handler)
	secure := httptest.NewTLSServer(handler)
	t.Cleanup(plain.Close)
	t.Cleanup(secure.Close)
	certificate := secure.TLS.Certificates[0]
	leaf, err := x509.ParseCertificate(certificate.Certificate[0])
	if err != nil {
		t.Fatal(err)
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(certificate.PrivateKey)
	if err != nil {
		t.Fatal(err)
	}
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: leaf.Raw})
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER})
	certPath := filepath.Join(t.TempDir(), "server.pem")
	if err = os.WriteFile(certPath, certPEM, 0600); err != nil {
		t.Fatal(err)
	}
	public, _ := x509.MarshalPKIXPublicKey(leaf.PublicKey)
	hash := sha256.Sum256(public)
	pool := x509.NewCertPool()
	pool.AddCert(leaf)
	router := &fixtureRouter{httpAddress: plain.Listener.Addr().String(), httpsAddress: secure.Listener.Addr().String(),
		udpTargets: map[string]string{"198.51.100.1": udpEcho(t, "one:"), "198.51.100.2": udpEcho(t, "two:")}}
	ctx, cancel := context.WithCancel(service.ContextWithDefaultRegistry(context.Background()))
	t.Cleanup(cancel)
	ctx = service.ContextWith[adapter.DNSRouter](ctx, &fixtureDNS{})
	port := freePort(t)
	algorithm := ""
	if len(congestion) > 0 {
		algorithm = congestion[0]
	}
	data, _ := stdjson.Marshal(map[string]any{
		"tcp_congestion_control": algorithm,
		"listen":                 "127.0.0.1", "listen_port": port, "users": []map[string]string{{"name": "test", "password": "remote-password"}},
		"tls":           map[string]any{"enabled": true, "min_version": "1.3", "alpn": []string{"http/1.1"}, "certificate": []string{string(certPEM)}, "key": []string{string(keyPEM)}},
		"s3_fallback":   map[string]any{"enabled": true, "host_id": strings.Repeat("a", 64)},
		"latency_probe": true,
	})
	var options option.AnyTLSInboundOptions
	if err = stdjson.Unmarshal(data, &options); err != nil {
		t.Fatal(err)
	}
	logger := log.NewNOPFactory().Logger()
	inbound, err := anytls.NewInbound(ctx, router, logger, "test-server", options)
	if err != nil {
		t.Fatal(err)
	}
	scope := adapter.NewScope(ctx, logger)
	t.Cleanup(func() {
		_ = scope.Close()
		router.connections.Range(func(key, _ any) bool { key.(io.Closer).Close(); return true })
	})
	if err = inbound.Start(adapter.StartStateStart, scope); err != nil {
		t.Fatal(err)
	}
	return &flowFixture{port, certPath, base64.StdEncoding.EncodeToString(hash[:]), pool, router}
}

type runningClient struct{ httpAddress, socksAddress string }

// 测试专用：隐藏优化读取接口，保留普通 PacketConn 读写，适配 WSL 1。
type portableUDPTracker struct{ adapter.ConnectionTracker }
type portableUDPPacketConn struct{ N.PacketConn }

func (c *portableUDPPacketConn) FrontHeadroom() int {
	return N.CalculateFrontHeadroom(c.PacketConn)
}

func (c *portableUDPPacketConn) RearHeadroom() int {
	return N.CalculateRearHeadroom(c.PacketConn)
}

func (c *portableUDPPacketConn) Timeout() time.Duration {
	if timeout, ok := common.Cast[canceler.PacketConn](c.PacketConn); ok {
		return timeout.Timeout()
	}
	return 0
}

func (c *portableUDPPacketConn) SetTimeout(duration time.Duration) bool {
	if timeout, ok := common.Cast[canceler.PacketConn](c.PacketConn); ok {
		return timeout.SetTimeout(duration)
	}
	return false
}

func (*portableUDPTracker) RoutedConnection(_ context.Context, conn net.Conn, _ adapter.InboundContext, _ adapter.Rule, _ adapter.Outbound) net.Conn {
	return conn
}

func (*portableUDPTracker) RoutedPacketConnection(_ context.Context, conn N.PacketConn, _ adapter.InboundContext, _ adapter.Rule, _ adapter.Outbound) N.PacketConn {
	return &portableUDPPacketConn{conn}
}

func startFlowClient(t *testing.T, fixture *flowFixture, overrides map[string]string, configure ...func(*option.Options)) *runningClient {
	t.Helper()
	project := os.Getenv("HM_FLOW_PROJECT")
	if project == "" {
		t.Fatal("HM_FLOW_PROJECT is required")
	}
	root := filepath.Join(t.TempDir(), "flow_client")
	for _, name := range []string{"bin", "etc"} {
		if err := os.MkdirAll(filepath.Join(root, name), 0700); err != nil {
			t.Fatal(err)
		}
	}
	script, err := os.ReadFile(filepath.Join(project, "client-docker/build/IDR-client-sh"))
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(root, "bin/client.sh"), []byte(strings.ReplaceAll(string(script), "/flow_client", root)), 0700); err != nil {
		t.Fatal(err)
	}
	template, _ := os.ReadFile(filepath.Join(project, "client-docker/build/etc/client.jq"))
	_ = os.WriteFile(filepath.Join(root, "etc/client.jq"), template, 0600)
	_ = os.WriteFile(filepath.Join(root, "bin/sing-box"), []byte("#!/bin/sh\nexit 0\n"), 0700)
	httpPort, socksPort := freePort(t), freePort(t)
	for socksPort == httpPort {
		socksPort = freePort(t)
	}
	settings := map[string]string{"FLOW_SERVER": "127.0.0.1", "FLOW_SERVER_PORT": strconv.Itoa(fixture.serverPort),
		"FLOW_TCP_CONGESTION": "system",
		"FLOW_PASSWORD":       "remote-password", "FLOW_TLS_SERVER_NAME": "example.com", "FLOW_TLS_CERT_FILE": fixture.certPath,
		"FLOW_LISTEN": "127.0.0.1", "FLOW_HTTP_PORT": strconv.Itoa(httpPort), "FLOW_SOCKS_PORT": strconv.Itoa(socksPort), "TZ": "UTC"}
	for key, value := range overrides {
		settings[key] = value
	}
	command := exec.Command("bash", filepath.Join(root, "bin/client.sh"), "check")
	for _, value := range os.Environ() {
		if !strings.HasPrefix(value, "FLOW_") {
			command.Env = append(command.Env, value)
		}
	}
	for key, value := range settings {
		command.Env = append(command.Env, key+"="+value)
	}
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("client config: %v %s", err, output)
	}
	raw, _ := os.ReadFile(filepath.Join(root, "run/config.json"))
	ctx := include.Context(context.Background())
	options, err := sjson.UnmarshalExtendedContext[option.Options](ctx, raw)
	if err != nil {
		t.Fatal(err)
	}
	for _, apply := range configure {
		apply(&options)
	}
	instance, err := box.New(box.Options{Context: ctx, Options: options})
	if err != nil {
		t.Fatal(err)
	}
	if os.Getenv("HM_FLOW_PORTABLE_UDP") == "1" {
		instance.Router().AppendTracker(&portableUDPTracker{})
	}
	t.Cleanup(func() { instance.Close() })
	if err = instance.Start(); err != nil {
		t.Fatal(err)
	}
	return &runningClient{net.JoinHostPort("127.0.0.1", strconv.Itoa(httpPort)), net.JoinHostPort("127.0.0.1", strconv.Itoa(socksPort))}
}

func throughHTTP(t *testing.T, client *runningClient, fixture *flowFixture, target, username, password string, success bool) {
	t.Helper()
	proxy := &url.URL{Scheme: "http", Host: client.httpAddress}
	if username != "" {
		proxy.User = url.UserPassword(username, password)
	}
	transport := &http.Transport{Proxy: http.ProxyURL(proxy), TLSClientConfig: &tls.Config{RootCAs: fixture.rootPool}, DisableKeepAlives: true}
	defer transport.CloseIdleConnections()
	response, err := (&http.Client{Transport: transport, Timeout: 3 * time.Second}).Get(target)
	if err != nil {
		if success {
			t.Fatal(err)
		}
		return
	}
	defer response.Body.Close()
	body, _ := io.ReadAll(response.Body)
	if success && (response.StatusCode != 200 || string(body) != "flow-target") {
		t.Fatalf("HTTP %d %s", response.StatusCode, body)
	}
	if !success && response.StatusCode == 200 && string(body) == "flow-target" {
		t.Fatal("invalid credentials were accepted")
	}
}

func socksConnection(t *testing.T, client *runningClient, command byte, destination M.Socksaddr, username, password string) (net.Conn, M.Socksaddr) {
	t.Helper()
	conn, err := net.DialTimeout("tcp", client.socksAddress, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
	response, err := socks.ClientHandshake5(conn, command, destination, username, password)
	if err != nil {
		conn.Close()
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	return conn, response.Bind
}

func TestDockerClientPrivateLatencyEndpoint(t *testing.T) {
	for _, parent := range []bool{false, true} {
		t.Run(fmt.Sprint(parent), func(t *testing.T) {
			fixture := newFlowFixture(t)
			overrides := map[string]string{}
			if parent {
				host, port, _ := connectProxy(t, fixture, false)
				overrides["FLOW_UPSTREAM_HTTP_SERVER"] = host
				overrides["FLOW_UPSTREAM_HTTP_PORT"] = strconv.Itoa(port)
				overrides["FLOW_SERVER"] = "server.test"
			}
			client := startFlowClient(t, fixture, overrides)
			transport := &http.Transport{Proxy: http.ProxyURL(&url.URL{Scheme: "http", Host: client.httpAddress}), DisableKeepAlives: true}
			defer transport.CloseIdleConnections()
			response, err := (&http.Client{Transport: transport, Timeout: 3 * time.Second}).Head("http://latency.hmengine-flow.invalid/ping")
			if err != nil {
				t.Fatal(err)
			}
			if response.StatusCode != 204 || response.Header.Get("X-HMengine-Flow-Probe") != "1" {
				t.Fatal("HTTP entry did not reach internal probe")
			}
			response.Body.Close()
			conn, _ := socksConnection(t, client, socks5.CommandConnect, M.ParseSocksaddrHostPort("latency.hmengine-flow.invalid", 80), "", "")
			_, err = io.WriteString(conn, "HEAD /ping HTTP/1.1\r\nHost: latency.hmengine-flow.invalid\r\n\r\n")
			if err != nil {
				t.Fatal(err)
			}
			response, err = http.ReadResponse(bufio.NewReader(conn), nil)
			if err != nil {
				t.Fatal(err)
			}
			if response.StatusCode != 204 || response.Header.Get("X-HMengine-Flow-Probe") != "1" {
				t.Fatal("SOCKS entry did not reach internal probe")
			}
			response.Body.Close()
			conn.Close()
			throughHTTP(t, client, fixture, "http://ordinary.example/", "", "", true)
		})
	}
}

func TestDockerClientDualTCPEntrances(t *testing.T) {
	fixture := newFlowFixture(t)
	client := startFlowClient(t, fixture, nil)
	throughHTTP(t, client, fixture, "http://example.com/", "", "", true)
	throughHTTP(t, client, fixture, "https://example.com/", "", "", true)
	conn, _ := socksConnection(t, client, socks5.CommandConnect, M.ParseSocksaddr("example.com:80"), "", "")
	_, _ = io.WriteString(conn, "GET / HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n")
	response, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	body, _ := io.ReadAll(response.Body)
	if string(body) != "flow-target" {
		t.Fatalf("SOCKS5 target: %s", body)
	}
	// 相对 URL 请求在本地被拒绝；自动健康检查不使用这类主动请求。
	local, _ := net.DialTimeout("tcp", client.httpAddress, time.Second)
	defer local.Close()
	_ = local.SetDeadline(time.Now().Add(time.Second))
	_, _ = io.WriteString(local, "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
	bad, err := http.ReadResponse(bufio.NewReader(local), nil)
	if err != nil {
		t.Fatal(err)
	}
	bad.Body.Close()
	if bad.StatusCode != 400 {
		t.Fatalf("relative URL rejection status %d", bad.StatusCode)
	}
}

func TestDockerClientLocalAuthentication(t *testing.T) {
	fixture := newFlowFixture(t)
	client := startFlowClient(t, fixture, map[string]string{"FLOW_LOCAL_USERNAME": "local", "FLOW_LOCAL_PASSWORD": "local-pass"})
	throughHTTP(t, client, fixture, "http://example.com/", "", "", false)
	throughHTTP(t, client, fixture, "http://example.com/", "local", "local-pass", true)
	throughHTTP(t, client, fixture, "https://example.com/", "local", "local-pass", true)
	conn, _ := socksConnection(t, client, socks5.CommandConnect, M.ParseSocksaddr("example.com:80"), "local", "local-pass")
	conn.Close()
	wrong, _ := net.DialTimeout("tcp", client.socksAddress, time.Second)
	defer wrong.Close()
	_ = wrong.SetDeadline(time.Now().Add(time.Second))
	if _, err := socks.ClientHandshake5(wrong, socks5.CommandConnect, M.ParseSocksaddr("example.com:80"), "local", "wrong"); err == nil {
		t.Fatal("wrong SOCKS password accepted")
	}
}

func udpRoundTrip(t *testing.T, client *runningClient, fixture *flowFixture) {
	t.Helper()
	control, relay := socksConnection(t, client, socks5.CommandUDPAssociate, M.ParseSocksaddr("0.0.0.0:0"), "", "")
	defer control.Close()
	udp, err := net.Dial("udp", relay.String())
	if err != nil {
		t.Fatal(err)
	}
	defer udp.Close()
	for _, last := range []byte{1, 2} {
		packet := []byte{0, 0, 0, 1, 198, 51, 100, last, 0, 53, 'u', 'd', 'p'}
		_ = udp.SetDeadline(time.Now().Add(3 * time.Second))
		if _, err = udp.Write(packet); err != nil {
			t.Fatal(err)
		}
		var response [2048]byte
		n, err := udp.Read(response[:])
		if err != nil {
			t.Fatal(err)
		}
		prefix := "one:udp"
		if last == 2 {
			prefix = "two:udp"
		}
		if n < 10 || string(response[10:n]) != prefix {
			t.Fatalf("UDP response %x", response[:n])
		}
	}
	before := fixture.router.udpPackets.Load()
	_, _ = udp.Write([]byte{0, 0, 0, 1, 127, 0, 0, 1, 0, 53, 'x'})
	_ = udp.SetReadDeadline(time.Now().Add(250 * time.Millisecond))
	var response [128]byte
	if _, err = udp.Read(response[:]); err == nil {
		t.Fatal("private UDP target accepted")
	}
	if fixture.router.udpPackets.Load() != before {
		t.Fatal("private UDP packet reached target")
	}
}

func TestDockerClientUDPOverTCP(t *testing.T) {
	fixture := newFlowFixture(t)
	client := startFlowClient(t, fixture, nil)
	udpRoundTrip(t, client, fixture)
	// 本地也可经 SOCKS TCP + UoT 提交 UDP，整个调用链无需本地 UDP。
	conn, _ := socksConnection(t, client, socks5.CommandConnect, uot.RequestDestination(uot.Version), "", "")
	packet, err := (&uot.Client{Version: uot.Version}).DialConn(conn, false, M.ParseSocksaddr("198.51.100.1:53"))
	if err != nil {
		t.Fatal(err)
	}
	defer packet.Close()
	payload := buf.NewPacket()
	payload.Resize(N.CalculateFrontHeadroom(packet), 0)
	_, _ = payload.Write([]byte("tcp-local"))
	if err = packet.WritePacket(payload, M.ParseSocksaddr("udp.test:53")); err != nil {
		t.Fatal(err)
	}
	buffer := buf.NewPacket()
	defer buffer.Release()
	if _, err = packet.ReadPacket(buffer); err != nil || string(buffer.Bytes()) != "one:tcp-local" {
		t.Fatalf("local UoT: %v %q", err, buffer.Bytes())
	}
}

func connectProxy(t *testing.T, fixture *flowFixture, authenticated bool) (string, int, *atomic.Int32) {
	t.Helper()
	count := new(atomic.Int32)
	var connections sync.Map
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "CONNECT" || !strings.HasPrefix(r.Host, "server.test:") {
			http.Error(w, "bad target", 400)
			return
		}
		if authenticated && r.Header.Get("Proxy-Authorization") != "Basic "+base64.StdEncoding.EncodeToString([]byte("basic:proxy-pass")) {
			w.WriteHeader(407)
			return
		}
		upstream, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(fixture.serverPort)), time.Second)
		if err != nil {
			w.WriteHeader(502)
			return
		}
		conn, reader, err := w.(http.Hijacker).Hijack()
		if err != nil {
			upstream.Close()
			return
		}
		count.Add(1)
		connections.Store(conn, true)
		defer connections.Delete(conn)
		defer conn.Close()
		defer upstream.Close()
		_, _ = conn.Write([]byte("HTTP/1.1 200 Connection established\r\n\r\n"))
		go io.Copy(upstream, reader)
		_, _ = io.Copy(conn, upstream)
	}))
	t.Cleanup(func() {
		connections.Range(func(key, _ any) bool { key.(net.Conn).Close(); return true })
		proxy.Close()
	})
	address := proxy.Listener.Addr().(*net.TCPAddr)
	return "127.0.0.1", address.Port, count
}

func TestDockerClientUpstreamHTTPConnect(t *testing.T) {
	for _, authenticated := range []bool{false, true} {
		t.Run(fmt.Sprintf("basic_%v", authenticated), func(t *testing.T) {
			fixture := newFlowFixture(t)
			host, port, count := connectProxy(t, fixture, authenticated)
			env := map[string]string{"FLOW_SERVER": "server.test", "FLOW_UPSTREAM_HTTP_SERVER": host, "FLOW_UPSTREAM_HTTP_PORT": strconv.Itoa(port), "FLOW_DNS_SERVER": "127.0.0.1", "FLOW_DNS_PORT": "1"}
			if authenticated {
				env["FLOW_UPSTREAM_HTTP_USERNAME"] = "basic"
				env["FLOW_UPSTREAM_HTTP_PASSWORD"] = "proxy-pass"
			}
			client := startFlowClient(t, fixture, env)
			throughHTTP(t, client, fixture, "https://example.com/", "", "", true)
			udpRoundTrip(t, client, fixture)
			if count.Load() == 0 {
				t.Fatal("upstream HTTP proxy bypassed")
			}
		})
	}
}

func TestDockerClientTrustAndAuthenticationFailures(t *testing.T) {
	fixture := newFlowFixture(t)
	for name, settings := range map[string]map[string]string{
		"untrusted":      {"FLOW_TLS_TRUST": "system", "FLOW_TLS_CERT_FILE": ""},
		"wrong_name":     {"FLOW_TLS_SERVER_NAME": "wrong.test"},
		"wrong_pin":      {"FLOW_TLS_TRUST": "pin", "FLOW_TLS_CERT_FILE": "", "FLOW_TLS_PUBLIC_KEY_SHA256": strings.Repeat("A", 43) + "="},
		"wrong_password": {"FLOW_PASSWORD": "wrong-password"},
	} {
		t.Run(name, func(t *testing.T) {
			client := startFlowClient(t, fixture, settings)
			throughHTTP(t, client, fixture, "http://example.com/", "", "", false)
		})
	}
	t.Run("correct_pin", func(t *testing.T) {
		client := startFlowClient(t, fixture, map[string]string{"FLOW_TLS_TRUST": "pin", "FLOW_TLS_CERT_FILE": "", "FLOW_TLS_PUBLIC_KEY_SHA256": fixture.pin})
		throughHTTP(t, client, fixture, "http://example.com/", "", "", true)
	})
}

func TestDockerClientTCPDNSBootstrap(t *testing.T) {
	fixture := newFlowFixture(t)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var queries atomic.Int32
	server := &dns.Server{Listener: listener, Net: "tcp", Handler: dns.HandlerFunc(func(w dns.ResponseWriter, r *dns.Msg) {
		queries.Add(1)
		response := new(dns.Msg)
		response.SetReply(r)
		for _, q := range r.Question {
			if q.Qtype == dns.TypeA {
				response.Answer = append(response.Answer, &dns.A{Hdr: dns.RR_Header{Name: q.Name, Rrtype: dns.TypeA, Class: dns.ClassINET, Ttl: 30}, A: net.ParseIP("127.0.0.1")})
			}
		}
		_ = w.WriteMsg(response)
	})}
	go server.ActivateAndServe()
	t.Cleanup(func() { server.Shutdown() })
	client := startFlowClient(t, fixture, map[string]string{"FLOW_SERVER": "server.test", "FLOW_DNS_SERVER": "127.0.0.1", "FLOW_DNS_PORT": strconv.Itoa(listener.Addr().(*net.TCPAddr).Port)})
	throughHTTP(t, client, fixture, "http://example.com/", "", "", true)
	if queries.Load() == 0 {
		t.Fatal("TCP DNS was not queried")
	}
}

func TestDockerClientUDPDisabled(t *testing.T) {
	fixture := newFlowFixture(t)
	client := startFlowClient(t, fixture, map[string]string{"FLOW_UDP_ENABLED": "false"})
	control, relay := socksConnection(t, client, socks5.CommandUDPAssociate, M.ParseSocksaddr("0.0.0.0:0"), "", "")
	defer control.Close()
	udp, err := net.Dial("udp", relay.String())
	if err != nil {
		t.Fatal(err)
	}
	defer udp.Close()
	_, _ = udp.Write([]byte{0, 0, 0, 1, 198, 51, 100, 1, 0, 53, 'x'})
	_ = udp.SetReadDeadline(time.Now().Add(250 * time.Millisecond))
	var response [128]byte
	if _, err = udp.Read(response[:]); err == nil {
		t.Fatal("disabled UDP returned data")
	}
	if fixture.router.udpPackets.Load() != 0 {
		t.Fatal("disabled UDP reached server")
	}
}

func TestDockerClientBBRTransport(t *testing.T) {
	if err := hmflowtcp.Check("bbr"); err != nil {
		if os.Getenv("HM_FLOW_REQUIRE_BBR") == "1" {
			t.Fatal(err)
		}
		t.Skipf("当前内核不能选择 BBR: %v", err)
	}
	for _, upstream := range []bool{false, true} {
		t.Run(fmt.Sprintf("upstream_%v", upstream), func(t *testing.T) {
			fixture := newFlowFixture(t, "bbr")
			env := map[string]string{"FLOW_TCP_CONGESTION": "bbr"}
			if upstream {
				host, port, _ := connectProxy(t, fixture, true)
				env["FLOW_SERVER"] = "server.test"
				env["FLOW_UPSTREAM_HTTP_SERVER"] = host
				env["FLOW_UPSTREAM_HTTP_PORT"] = strconv.Itoa(port)
				env["FLOW_UPSTREAM_HTTP_USERNAME"] = "basic"
				env["FLOW_UPSTREAM_HTTP_PASSWORD"] = "proxy-pass"
			}
			client := startFlowClient(t, fixture, env)
			throughHTTP(t, client, fixture, "https://example.com/", "", "", true)
			udpRoundTrip(t, client, fixture)
		})
	}
}

func TestDockerClientBBRConfigurationRouting(t *testing.T) {
	for _, upstream := range []bool{false, true} {
		t.Run(fmt.Sprintf("upstream_%v", upstream), func(t *testing.T) {
			fixture := newFlowFixture(t)
			env := map[string]string{"FLOW_TCP_CONGESTION": "bbr"}
			physicalType := "anytls"
			if upstream {
				host, port, _ := connectProxy(t, fixture, false)
				env["FLOW_SERVER"] = "server.test"
				env["FLOW_UPSTREAM_HTTP_SERVER"] = host
				env["FLOW_UPSTREAM_HTTP_PORT"] = strconv.Itoa(port)
				physicalType = "http"
			}
			client := startFlowClient(t, fixture, env, func(options *option.Options) {
				selected := 0
				for _, outbound := range options.Outbounds {
					wrapper := outbound.Options.(option.DialerOptionsWrapper)
					dial := wrapper.TakeDialerOptions()
					if outbound.Type == physicalType {
						if dial.TCPCongestionControl != "bbr" {
							t.Fatal("physical TCP outbound lost bbr configuration")
						}
						selected++
					} else if dial.TCPCongestionControl != "" {
						t.Fatal("bbr assigned to a virtual detour")
					}
					// 本用例校验真实配置解码和路径选择，后续传输不要求本机支持 BBR。
					dial.TCPCongestionControl = ""
					wrapper.ReplaceDialerOptions(dial)
				}
				if selected != 1 {
					t.Fatal("expected one physical TCP outbound")
				}
			})
			throughHTTP(t, client, fixture, "https://example.com/", "", "", true)
		})
	}
}

func TestDockerClientUDPSessionLifecycle(t *testing.T) {
	for _, idle := range []bool{false, true} {
		t.Run(fmt.Sprintf("idle_%v", idle), func(t *testing.T) {
			fixture := newFlowFixture(t)
			client := startFlowClient(t, fixture, nil, func(options *option.Options) {
				if idle {
					options.Inbounds[1].Options.(*option.SocksInboundOptions).UDPTimeout = option.UDPTimeoutCompat(100 * time.Millisecond)
				}
			})
			control, relay := socksConnection(t, client, socks5.CommandUDPAssociate, M.ParseSocksaddr("0.0.0.0:0"), "", "")
			udp, err := net.Dial("udp", relay.String())
			if err != nil {
				t.Fatal(err)
			}
			defer udp.Close()
			_, _ = udp.Write([]byte{0, 0, 0, 1, 198, 51, 100, 1, 0, 53, 'x'})
			_ = udp.SetReadDeadline(time.Now().Add(time.Second))
			var response [128]byte
			if _, err = udp.Read(response[:]); err != nil {
				t.Fatal(err)
			}
			if !idle {
				control.Close()
			}
			deadline := time.Now().Add(2 * time.Second)
			for fixture.router.activeUDP.Load() != 0 && time.Now().Before(deadline) {
				time.Sleep(10 * time.Millisecond)
			}
			if fixture.router.activeUDP.Load() != 0 {
				t.Fatal("UDP session was not released")
			}
		})
	}
}
