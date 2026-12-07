package anytls

import (
	"context"
	"errors"
	"net/netip"
	"time"

	"github.com/sagernet/sing-box/adapter"
	C "github.com/sagernet/sing-box/constant"
	"github.com/sagernet/sing/common/buf"
	M "github.com/sagernet/sing/common/metadata"
	N "github.com/sagernet/sing/common/network"
	"github.com/sagernet/sing/service"
)

// UoT 非 connect 会话的后续数据包可以改变目标，需对每个目标单独校验。
type guardedUDPRouter struct {
	adapter.ConnectionRouterEx
	resolver adapter.DNSRouter
}

func newGuardedUDPRouter(ctx context.Context, router adapter.ConnectionRouterEx) adapter.ConnectionRouterEx {
	return &guardedUDPRouter{router, service.FromContext[adapter.DNSRouter](ctx)}
}

func (r *guardedUDPRouter) RoutePacketConnection(ctx context.Context, conn N.PacketConn, metadata adapter.InboundContext) error {
	return r.ConnectionRouterEx.RoutePacketConnection(ctx, &guardedUDPPacketConn{conn, ctx, r.resolver}, metadata)
}

func (r *guardedUDPRouter) RoutePacketConnectionEx(ctx context.Context, conn N.PacketConn, metadata adapter.InboundContext, onClose N.CloseHandlerFunc) {
	r.ConnectionRouterEx.RoutePacketConnectionEx(ctx, &guardedUDPPacketConn{conn, ctx, r.resolver}, metadata, onClose)
}

type guardedUDPPacketConn struct {
	N.PacketConn
	ctx      context.Context
	resolver adapter.DNSRouter
}

var blockedUDPPrefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("240.0.0.0/4"),
}

func allowedUDPAddress(address netip.Addr) bool {
	address = address.Unmap()
	if !address.IsGlobalUnicast() || address.IsPrivate() || address.IsLoopback() || address.IsLinkLocalUnicast() {
		return false
	}
	for _, prefix := range blockedUDPPrefixes {
		if prefix.Contains(address) {
			return false
		}
	}
	return true
}

func (c *guardedUDPPacketConn) ReadPacket(buffer *buf.Buffer) (M.Socksaddr, error) {
	destination, err := c.PacketConn.ReadPacket(buffer)
	if err != nil {
		return M.Socksaddr{}, err
	}
	if destination.Port == 0 {
		return M.Socksaddr{}, errors.New("UDP target port is zero")
	}
	if destination.IsFqdn() {
		if c.resolver == nil {
			return M.Socksaddr{}, errors.New("UDP DNS resolver is unavailable")
		}
		addresses, err := c.resolver.Lookup(c.ctx, destination.Fqdn, adapter.DNSQueryOptions{
			Strategy: C.DomainStrategyPreferIPv4, Timeout: 10 * time.Second,
		})
		if err != nil {
			return M.Socksaddr{}, err
		}
		if len(addresses) == 0 {
			return M.Socksaddr{}, errors.New("UDP DNS returned no addresses")
		}
		// 混合公私地址的应答也拒绝，并把实际转发目标固定为已检查的 IP。
		for _, address := range addresses {
			if !allowedUDPAddress(address) {
				return M.Socksaddr{}, errors.New("UDP target address is blocked")
			}
		}
		destination = M.Socksaddr{Addr: addresses[0].Unmap(), Port: destination.Port}
	}
	if !allowedUDPAddress(destination.Addr) {
		return M.Socksaddr{}, errors.New("UDP target address is blocked")
	}
	return destination.Unwrap(), nil
}

// 仅传递缓冲区空间要求，不暴露可绕过逐包目标检查的底层读取器。
func (c *guardedUDPPacketConn) FrontHeadroom() int {
	return N.CalculateFrontHeadroom(c.PacketConn)
}

func (c *guardedUDPPacketConn) RearHeadroom() int {
	return N.CalculateRearHeadroom(c.PacketConn)
}
