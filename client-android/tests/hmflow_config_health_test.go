package executor

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/binary"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"net/http/httptest"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"github.com/metacubex/mihomo/adapter/outbound"
	"github.com/metacubex/mihomo/transport/anytls/padding"
	"github.com/metacubex/mihomo/transport/anytls/session"
)

func TestHMFlowParsedAnyTLSHealth(t *testing.T) {
	certSource := httptest.NewTLSServer(nil)
	tlsConfig := certSource.TLS.Clone()
	certificate := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: certSource.Certificate().Raw})
	certSource.Close()

	listener, err := tls.Listen("tcp", "127.0.0.1:0", tlsConfig)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	authenticated := make(chan error, 1)
	var streams atomic.Int32
	go func() {
		conn, err := listener.Accept()
		if err != nil {
			authenticated <- err
			return
		}
		defer conn.Close()
		_ = conn.SetDeadline(time.Now().Add(4 * time.Second))
		var auth [34]byte
		if _, err := io.ReadFull(conn, auth[:]); err != nil {
			authenticated <- err
			return
		}
		want := sha256.Sum256([]byte("test-password"))
		if string(auth[:32]) != string(want[:]) {
			authenticated <- fmt.Errorf("test authentication hash did not match")
			return
		}
		if _, err := io.CopyN(io.Discard, conn, int64(binary.BigEndian.Uint16(auth[32:]))); err != nil {
			authenticated <- err
			return
		}
		authenticated <- nil

		var pad atomic.Pointer[padding.PaddingFactory]
		padding.UpdatePaddingScheme(padding.DefaultPaddingScheme, &pad)
		s := session.NewServerSession(conn, func(*session.Stream) { streams.Add(1) }, &pad)
		s.Run()
	}()

	host, portText, err := net.SplitHostPort(listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(portText)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(map[string]any{
		"proxies": []map[string]any{{
			"name": "test-anytls", "type": "anytls", "server": host, "port": port,
			"password": "test-password", "sni": "example.com",
			"hmflow-root-pem": string(certificate), "hmflow-min-tls": true,
		}},
		"rules": []string{"MATCH,test-anytls"},
	})
	if err != nil {
		t.Fatal(err)
	}
	cfg, err := ParseWithBytes(raw)
	if err != nil {
		t.Fatal(err)
	}
	parsed := cfg.Proxies["test-anytls"]
	if parsed == nil {
		t.Fatal("configured AnyTLS proxy missing")
	}
	defer parsed.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	supported, err := outbound.HMFlowCheckHealth(ctx, parsed.Adapter())
	if !supported || err != nil {
		t.Fatalf("parsed AnyTLS health check: supported=%v, err=%v", supported, err)
	}
	if err := <-authenticated; err != nil {
		t.Fatal(err)
	}
	if streams.Load() != 0 {
		t.Fatal("health check opened a target stream")
	}
	direct := cfg.Proxies["DIRECT"]
	if direct == nil {
		t.Fatal("default DIRECT proxy missing")
	}
	if supported, err := outbound.HMFlowCheckHealth(ctx, direct.Adapter()); supported || err != nil {
		t.Fatalf("DIRECT unexpectedly supports heartbeat: supported=%v, err=%v", supported, err)
	}
}
