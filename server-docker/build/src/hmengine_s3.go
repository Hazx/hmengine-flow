// HMengine-Flow additions to the upstream AnyTLS inbound.
package anytls

import (
	"context"
	"net"

	"github.com/sagernet/sing-box/internal/hmflowfallback"
	M "github.com/sagernet/sing/common/metadata"
	N "github.com/sagernet/sing/common/network"
)

type s3FallbackAdapter struct{ server *hmflowfallback.Server }

func (h *s3FallbackAdapter) NewConnectionEx(_ context.Context, conn net.Conn, _ M.Socksaddr, _ M.Socksaddr, onClose N.CloseHandlerFunc) {
	h.server.Handle(conn, onClose)
}
