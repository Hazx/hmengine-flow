package outbound

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"testing"

	C "github.com/metacubex/mihomo/constant"
)

type capturePacketConn struct {
	net.PacketConn
	writes int
}

func (c *capturePacketConn) WriteTo(p []byte, _ net.Addr) (int, error) {
	c.writes++
	return len(p), nil
}

func TestHMFlowIPv4LinePolicy(t *testing.T) {
	ctx := context.Background()
	node := &AnyTLS{option: &AnyTLSOption{HMIPv4Only: true}}
	v6 := &C.Metadata{DstIP: netip.MustParseAddr("2001:db8::1"), DstPort: 443}
	if _, err := node.hmflowTCPDestination(ctx, v6); !errors.Is(err, errHMFlowIPv6Disabled) {
		t.Fatalf("IPv6 target: %v", err)
	}
	probe := &C.Metadata{Host: "latency.hmengine-flow.invalid", DstPort: 80}
	if dest, err := node.hmflowTCPDestination(ctx, probe); err != nil || dest.Fqdn != probe.Host {
		t.Fatalf("private latency endpoint did not retain its name: %v, %v", dest, err)
	}
	node.option.HMIPv4Only = false
	if dest, err := node.hmflowTCPDestination(ctx, v6); err != nil || dest.Addr != v6.DstIP {
		t.Fatalf("IPv6-enabled line rejected target: %v, %v", dest, err)
	}
	if err := node.ResolveUDP(ctx, v6); err != nil {
		t.Fatalf("IPv6-enabled line rejected UDP target: %v", err)
	}
}

func TestHMFlowIPv4ChecksEveryDatagram(t *testing.T) {
	wire := &capturePacketConn{}
	guarded := hmflowIPv4PacketConn{wire}
	data := []byte{1}
	if _, err := guarded.WriteTo(data, &net.UDPAddr{IP: net.ParseIP("192.0.2.10"), Port: 53}); err != nil {
		t.Fatal(err)
	}
	if _, err := guarded.WriteTo(data, &net.UDPAddr{IP: net.ParseIP("2001:db8::1"), Port: 443}); !errors.Is(err, errHMFlowIPv6Disabled) {
		t.Fatalf("IPv6 datagram on an existing stream: %v", err)
	}
	if wire.writes != 1 {
		t.Fatalf("expected only one outgoing datagram, got %d", wire.writes)
	}
}
