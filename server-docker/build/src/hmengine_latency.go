package anytls

import (
	"context"
	"net"

	"github.com/sagernet/sing-box/internal/hmflowlatency"
	"github.com/sagernet/sing/common/auth"
	M "github.com/sagernet/sing/common/metadata"
	N "github.com/sagernet/sing/common/network"
)

func (h *inboundHandler) handleLatency(ctx context.Context, conn net.Conn, destination M.Socksaddr, onClose N.CloseHandlerFunc) bool {
	if !hmflowlatency.IsDestination(destination.Fqdn) {
		return false
	}
	_, authenticated := auth.UserFromContext[string](ctx)
	if !authenticated || h.latency == nil || destination.Port != 80 {
		_ = conn.Close()
		if onClose != nil {
			onClose(nil)
		}
		return true
	}
	h.latency.Handle(conn, onClose)
	return true
}
