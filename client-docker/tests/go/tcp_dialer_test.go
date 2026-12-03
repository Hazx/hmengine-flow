package dialer

import (
	"context"
	"net"
	"testing"

	"github.com/database64128/tfo-go/v2"

	"github.com/sagernet/sing-box/common/hmflowtcp"
	"github.com/sagernet/sing-box/option"
	M "github.com/sagernet/sing/common/metadata"
)

func TestHMFLOWDialerCongestion(t *testing.T) {
	for _, algorithm := range []string{"reno", "bbr"} {
		t.Run(algorithm, func(t *testing.T) {
			if err := hmflowtcp.Check(algorithm); err != nil {
				t.Skip(err)
			}
			options := option.DialerOptions{}
			options.TCPCongestionControl = algorithm
			dialer, err := NewDefault(context.Background(), options)
			if err != nil {
				t.Fatal(err)
			}
			listener, err := net.Listen("tcp4", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			defer listener.Close()
			go func() {
				conn, err := listener.Accept()
				if err == nil {
					conn.Close()
				}
			}()
			conn, err := dialer.DialContext(t.Context(), "tcp", M.SocksaddrFromNet(listener.Addr()))
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			if err = hmflowtcp.Verify(conn, algorithm); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestHMFLOWDialerPreflightFailure(t *testing.T) {
	options := option.DialerOptions{}
	options.TCPCongestionControl = "invalid:name"
	if _, err := NewDefault(context.Background(), options); err == nil {
		t.Fatal("invalid congestion accepted")
	}
}

func TestHMFLOWLazyTCPDoesNotPanic(t *testing.T) {
	for _, mode := range []string{"", "system", "bbr"} {
		t.Run(mode, func(t *testing.T) {
			// 尚未发送数据的惰性连接不具有本地地址和 raw socket。
			conn, err := DialSlowContext(&tfo.Dialer{}, t.Context(), "", "tcp", M.ParseSocksaddr("127.0.0.1:1"))
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			dialer := &DefaultDialer{tcpCongestion: mode}
			actual, err := dialer.trackConn(t.Context(), M.Socksaddr{}, conn, nil)
			if mode == "bbr" {
				if err == nil || actual != nil {
					t.Fatal("unverifiable lazy socket accepted")
				}
			} else if err != nil || actual != conn {
				t.Fatal("system mode changed lazy TCP behavior", err)
			}
		})
	}
}
