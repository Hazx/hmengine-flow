package anytls

import (
	"context"
	"net"
	"net/netip"
	"testing"

	"github.com/sagernet/sing-box/adapter"
	"github.com/sagernet/sing/common/buf"
	M "github.com/sagernet/sing/common/metadata"
	N "github.com/sagernet/sing/common/network"
	"github.com/sagernet/sing/common/uot"
)

type udpPacketSequence struct {
	N.PacketConn
	destinations []M.Socksaddr
}

func (s *udpPacketSequence) ReadPacket(buffer *buf.Buffer) (M.Socksaddr, error) {
	destination := s.destinations[0]
	s.destinations = s.destinations[1:]
	_, _ = buffer.Write([]byte("payload"))
	return destination, nil
}

type udpTestDNS struct {
	adapter.DNSRouter
	addresses []netip.Addr
}

func (d *udpTestDNS) Lookup(context.Context, string, adapter.DNSQueryOptions) ([]netip.Addr, error) {
	return d.addresses, nil
}

func TestUDPGuardBlocksAddressClasses(t *testing.T) {
	for _, address := range []string{"127.0.0.1", "10.1.2.3", "172.16.1.1", "192.168.1.1", "169.254.169.254",
		"0.1.2.3", "100.64.0.1", "224.0.0.1", "240.0.0.1", "255.255.255.255",
		"::", "::1", "fc00::1", "fe80::1", "ff02::1", "::ffff:127.0.0.1"} {
		if allowedUDPAddress(netip.MustParseAddr(address)) {
			t.Fatalf("allowed blocked UDP address %s", address)
		}
	}
	for _, address := range []string{"1.1.1.1", "8.8.8.8", "2606:4700:4700::1111", "::ffff:8.8.8.8"} {
		if !allowedUDPAddress(netip.MustParseAddr(address)) {
			t.Fatalf("blocked public UDP address %s", address)
		}
	}
}

func TestUDPGuardChecksLaterPacketsAndDNS(t *testing.T) {
	sequence := &udpPacketSequence{destinations: []M.Socksaddr{
		M.ParseSocksaddr("1.1.1.1:53"), M.ParseSocksaddr("127.0.0.1:53"),
	}}
	guard := &guardedUDPPacketConn{PacketConn: sequence, ctx: context.Background()}
	buffer := buf.NewPacket()
	defer buffer.Release()
	if _, err := guard.ReadPacket(buffer); err != nil {
		t.Fatal(err)
	}
	buffer.Reset()
	if _, err := guard.ReadPacket(buffer); err == nil {
		t.Fatal("second packet bypassed the target guard")
	}
	for _, addresses := range [][]netip.Addr{
		{netip.MustParseAddr("127.0.0.1")},
		{netip.MustParseAddr("1.1.1.1"), netip.MustParseAddr("192.168.1.1")},
		nil,
	} {
		guard.PacketConn = &udpPacketSequence{destinations: []M.Socksaddr{M.ParseSocksaddr("target.test:53")}}
		guard.resolver = &udpTestDNS{addresses: addresses}
		buffer.Reset()
		if _, err := guard.ReadPacket(buffer); err == nil {
			t.Fatal("unsafe DNS result was accepted")
		}
	}
	guard.PacketConn = &udpPacketSequence{destinations: []M.Socksaddr{M.ParseSocksaddr("target.test:53")}}
	guard.resolver = &udpTestDNS{addresses: []netip.Addr{netip.MustParseAddr("8.8.8.8")}}
	buffer.Reset()
	destination, err := guard.ReadPacket(buffer)
	if err != nil || destination.IsFqdn() || destination.Addr.String() != "8.8.8.8" {
		t.Fatalf("DNS target was not fixed to its checked IP: %v %v", destination, err)
	}
}

func TestUDPGuardPreservesUoTHeadroom(t *testing.T) {
	for _, connected := range []bool{false, true} {
		left, right := net.Pipe()
		underlying := uot.NewConn(left, uot.Request{IsConnect: connected})
		guard := &guardedUDPPacketConn{PacketConn: underlying}
		want := N.CalculateFrontHeadroom(underlying)
		if got := N.CalculateFrontHeadroom(guard); want == 0 || got != want {
			t.Fatalf("connected=%v: headroom=%d, want %d", connected, got, want)
		}
		if got, want := N.CalculateRearHeadroom(guard), N.CalculateRearHeadroom(underlying); got != want {
			t.Fatalf("rear headroom=%d, want %d", got, want)
		}
		left.Close()
		right.Close()
	}
}
