package executor

import (
	"context"
	"crypto/tls"
	"encoding/binary"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"net/http/httptest"
	"net/netip"
	"sync/atomic"
	"testing"
	"time"

	"github.com/metacubex/mihomo/component/resolver"
	"github.com/metacubex/mihomo/config"
	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/transport/anytls/padding"
	"github.com/metacubex/mihomo/transport/anytls/session"
	"github.com/metacubex/mihomo/tunnel"
	M "github.com/metacubex/sing/common/metadata"
	"github.com/metacubex/sing/common/uot"
	D "github.com/miekg/dns"
)

func TestHMFlowSplitDNS(t *testing.T) {
	const lineHost = "line.hmflow.test."
	const targetHost = "target.hmflow.test."
	const bootstrapV6Host = "bootstrap-v6.hmflow.test."
	targetIP := netip.MustParseAddr("203.0.113.10")
	targetIPv6 := netip.MustParseAddr("2001:db8::10")
	local, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer local.Close()
	localQueries := make(chan string, 8)
	bootstrap := &D.Server{Listener: local, Handler: D.HandlerFunc(func(w D.ResponseWriter, q *D.Msg) {
		question := q.Question[0]
		localQueries <- question.Name
		answer := new(D.Msg).SetReply(q)
		if question.Name == lineHost && question.Qtype == D.TypeA {
			answer.Answer = []D.RR{&D.A{Hdr: D.RR_Header{Name: lineHost, Rrtype: D.TypeA, Class: D.ClassINET}, A: net.IPv4(127, 0, 0, 1)}}
		}
		if question.Name == bootstrapV6Host && question.Qtype == D.TypeAAAA {
			answer.Answer = []D.RR{&D.AAAA{Hdr: D.RR_Header{Name: bootstrapV6Host, Rrtype: D.TypeAAAA, Class: D.ClassINET}, AAAA: targetIPv6.AsSlice()}}
		}
		_ = w.WriteMsg(answer)
	})}
	go func() { _ = bootstrap.ActivateAndServe() }()
	defer bootstrap.Shutdown()

	certSource := httptest.NewTLSServer(nil)
	tlsConfig := certSource.TLS.Clone()
	cert := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: certSource.Certificate().Raw})
	certSource.Close()
	line, err := tls.Listen("tcp", "127.0.0.1:0", tlsConfig)
	if err != nil {
		t.Fatal(err)
	}
	defer line.Close()
	streamResults := make(chan string, 8)
	go func() {
		conn, err := line.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
		var auth [34]byte
		if _, err := io.ReadFull(conn, auth[:]); err != nil {
			streamResults <- err.Error()
			return
		}
		if _, err := io.CopyN(io.Discard, conn, int64(binary.BigEndian.Uint16(auth[32:]))); err != nil {
			streamResults <- err.Error()
			return
		}
		var pad atomic.Pointer[padding.PaddingFactory]
		padding.UpdatePaddingScheme(padding.DefaultPaddingScheme, &pad)
		s := session.NewServerSession(conn, func(stream *session.Stream) {
			defer stream.Close()
			if err := handleSplitDNSStream(stream, targetHost, targetIP, streamResults); err != nil {
				streamResults <- err.Error()
			}
		}, &pad)
		s.Run()
	}()

	raw, err := json.Marshal(map[string]any{
		"proxies": []map[string]any{{
			"name": "line", "type": "anytls", "server": "line.hmflow.test", "port": line.Addr().(*net.TCPAddr).Port,
			"password": "test-password", "sni": "example.com", "hmflow-root-pem": string(cert), "hmflow-min-tls": true,
			"udp": true, "hmflow-ipv4-only": true,
		}},
		"proxy-groups": []map[string]any{{"name": "FLOW", "type": "select", "proxies": []string{"line"}}},
		"dns": map[string]any{
			"enable": true, "ipv6": false, "enhanced-mode": "redir-host",
			"nameserver":              []string{"udp://8.8.8.8:53#FLOW&hmflow-dns=udp-tcp"},
			"default-nameserver":      []string{"tcp://" + local.Addr().String() + "#hmflow-dns=tcp"},
			"proxy-server-nameserver": []string{"tcp://" + local.Addr().String() + "#hmflow-dns=tcp"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	cfg, err := ParseWithBytes(raw)
	if err != nil {
		t.Fatal(err)
	}
	oldProxies, oldProviders := tunnel.Proxies(), tunnel.Providers()
	updateProxies(cfg.Proxies, cfg.Providers)
	updateDNS(cfg.DNS, true)
	defer updateProxies(oldProxies, oldProviders)
	defer updateDNS(&config.DNS{}, false)
	defer cfg.Proxies["line"].Close()

	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	aaaa := new(D.Msg).SetQuestion(targetHost, D.TypeAAAA)
	if reply, err := resolver.DefaultService.ServeMsg(ctx, aaaa); err != nil || reply.Rcode != D.RcodeSuccess || len(reply.Answer) != 0 {
		t.Fatalf("IPv4-only line exposed an AAAA result: %v, %v", reply, err)
	}
	ips, err := resolver.ProxyServerHostResolver.LookupIPv6(ctx, "bootstrap-v6.hmflow.test")
	if err != nil || len(ips) != 1 || ips[0] != targetIPv6 {
		t.Fatalf("bootstrap AAAA changed: %v, %v", ips, err)
	}
	v6 := &C.Metadata{DstIP: targetIPv6, DstPort: 443}
	if conn, err := cfg.Proxies["FLOW"].DialContext(ctx, v6); err == nil {
		conn.Close()
		t.Fatal("IPv6 TCP target was forwarded")
	}
	if conn, err := cfg.Proxies["FLOW"].ListenPacketContext(ctx, v6); err == nil {
		conn.Close()
		t.Fatal("IPv6 UDP target was forwarded")
	}
	response, err := resolver.DefaultResolver.ExchangeContext(ctx, new(D.Msg).SetQuestion(targetHost, D.TypeA))
	if err != nil {
		t.Fatal(err)
	}
	if len(response.Answer) != 1 {
		t.Fatalf("unexpected answer: %v", response.Answer)
	}
	answer, ok := response.Answer[0].(*D.A)
	if !ok || !answer.A.Equal(net.IP(targetIP.AsSlice())) {
		t.Fatalf("unexpected business DNS result: %v", response.Answer)
	}
	metadata := &C.Metadata{Host: "target.hmflow.test", DstIP: targetIP, DstPort: 443, DNSMode: C.DNSMapping}
	conn, err := cfg.Proxies["FLOW"].DialContext(ctx, metadata)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	for _, want := range []string{"udp 8.8.8.8:53", "tcp 8.8.8.8:53", "tcp 203.0.113.10:443"} {
		select {
		case got := <-streamResults:
			if got != want {
				t.Fatalf("got %q, want %q", got, want)
			}
		case <-ctx.Done():
			t.Fatalf("missing %q: %v", want, ctx.Err())
		}
	}
	if len(localQueries) == 0 {
		t.Fatal("line did not use the bootstrap resolver")
	}
	for len(localQueries) > 0 {
		if got := <-localQueries; got != lineHost && got != bootstrapV6Host {
			t.Fatalf("business query used bootstrap resolver: %s", got)
		}
	}
	cfg.DNS.IPv6 = true
	updateDNS(cfg.DNS, true)
	response, err = resolver.DefaultService.ServeMsg(ctx, aaaa)
	if err != nil || len(response.Answer) != 1 {
		t.Fatalf("IPv6-enabled DNS did not return an answer: %v, %v", response, err)
	}
	answer6, ok := response.Answer[0].(*D.AAAA)
	if !ok || !answer6.AAAA.Equal(net.IP(targetIPv6.AsSlice())) {
		t.Fatalf("unexpected AAAA answer: %v", response.Answer)
	}
}

func handleSplitDNSStream(stream *session.Stream, host string, targetIP netip.Addr, results chan<- string) error {
	destination, err := M.SocksaddrSerializer.ReadAddrPort(stream)
	if err != nil {
		return err
	}
	if err := stream.HandshakeSuccess(); err != nil {
		return err
	}
	transport := "tcp"
	var conn net.Conn = stream
	if destination == uot.RequestDestination(2) {
		request, err := uot.ReadRequest(stream)
		if err != nil {
			return err
		}
		destination = request.Destination
		conn = uot.NewConn(stream, *request)
		transport = "udp"
	}
	results <- transport + " " + destination.String()
	if destination.Port != 53 {
		return nil
	}
	dnsConn := &D.Conn{Conn: conn, UDPSize: 4096}
	query, err := dnsConn.ReadMsg()
	if err != nil {
		return err
	}
	if query.Question[0].Name != host {
		return fmt.Errorf("unexpected DNS question: %v", query.Question)
	}
	answer := new(D.Msg).SetReply(query)
	if transport == "udp" {
		answer.Truncated = true
	} else if query.Question[0].Qtype == D.TypeAAAA {
		answer.Answer = []D.RR{&D.AAAA{Hdr: D.RR_Header{Name: host, Rrtype: D.TypeAAAA, Class: D.ClassINET},
			AAAA: net.ParseIP("2001:db8::10")}}
	} else {
		answer.Answer = []D.RR{&D.A{Hdr: D.RR_Header{Name: host, Rrtype: D.TypeA, Class: D.ClassINET}, A: net.IP(targetIP.AsSlice())}}
	}
	return dnsConn.WriteMsg(answer)
}
