package outbound

import (
	"context"
	"errors"
	"net"
	"net/netip"

	"github.com/metacubex/mihomo/component/resolver"
	C "github.com/metacubex/mihomo/constant"
	M "github.com/metacubex/sing/common/metadata"
)

var errHMFlowIPv6Disabled = errors.New("HMFlow: IPv6 is disabled for this route")

func hmflowTargetIPv4(ctx context.Context, metadata *C.Metadata) (netip.Addr, error) {
	if ip := metadata.DstIP.Unmap(); ip.IsValid() {
		if !ip.Is4() {
			return netip.Addr{}, errHMFlowIPv6Disabled
		}
		return ip, nil
	}
	return resolver.ResolveIPv4(ctx, metadata.Host)
}

func (t *AnyTLS) hmflowTCPDestination(ctx context.Context, metadata *C.Metadata) (M.Socksaddr, error) {
	destination := metadata.Pure()
	// The authenticated latency endpoint is addressed by its reserved name.
	if !t.option.HMIPv4Only || (destination.Host == "latency.hmengine-flow.invalid" && destination.DstPort == 80) {
		return M.ParseSocksaddrHostPort(destination.String(), destination.DstPort), nil
	}
	ip, err := hmflowTargetIPv4(ctx, destination)
	if err != nil {
		return M.Socksaddr{}, err
	}
	return M.ParseSocksaddrHostPort(ip.String(), destination.DstPort), nil
}

func (t *AnyTLS) ResolveUDP(ctx context.Context, metadata *C.Metadata) error {
	if !t.option.HMIPv4Only {
		return t.Base.ResolveUDP(ctx, metadata)
	}
	ip, err := hmflowTargetIPv4(ctx, metadata)
	if err == nil {
		metadata.DstIP = ip
	}
	return err
}

type hmflowIPv4PacketConn struct{ net.PacketConn }

func (c hmflowIPv4PacketConn) WriteTo(data []byte, address net.Addr) (int, error) {
	// UoT allows later packets on an open stream to choose another destination.
	if address == nil || !M.SocksaddrFromNet(address).Addr.Unmap().Is4() {
		return 0, errHMFlowIPv6Disabled
	}
	return c.PacketConn.WriteTo(data, address)
}
