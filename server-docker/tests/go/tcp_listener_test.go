package listener

import (
	"context"
	"net"
	"testing"

	"github.com/sagernet/sing-box/common/hmflowtcp"
	"github.com/sagernet/sing-box/log"
	"github.com/sagernet/sing-box/option"
)

func TestHMFLOWListenerCongestionInheritance(t *testing.T) {
	for _, algorithm := range []string{"reno", "bbr"} {
		t.Run(algorithm, func(t *testing.T) {
			if err := hmflowtcp.Check(algorithm); err != nil {
				t.Skip(err)
			}
			listener := New(Options{Context: context.Background(), Logger: log.NewNOPFactory().Logger(), Listen: option.ListenOptions{TCPCongestionControl: algorithm}})
			tcp, err := listener.ListenTCP()
			if err != nil {
				t.Fatal(err)
			}
			defer tcp.Close()
			accepted := make(chan error, 1)
			go func() {
				conn, err := tcp.Accept()
				if err != nil {
					accepted <- err
					return
				}
				defer conn.Close()
				accepted <- hmflowtcp.Verify(conn, algorithm)
			}()
			conn, err := net.Dial("tcp", tcp.Addr().String())
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			if err = <-accepted; err != nil {
				t.Fatal(err)
			}
		})
	}
}
