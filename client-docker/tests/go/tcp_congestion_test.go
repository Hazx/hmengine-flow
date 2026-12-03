//go:build linux

package hmflowtcp

import (
	"errors"
	"net"
	"os"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

type fakeRawConn struct{ err error }

func (c fakeRawConn) Control(fn func(uintptr)) error {
	if c.err != nil {
		return c.err
	}
	fn(123)
	return nil
}
func (fakeRawConn) Read(func(uintptr) bool) error  { panic("unexpected read") }
func (fakeRawConn) Write(func(uintptr) bool) error { panic("unexpected write") }

func TestSystemDoesNotAccessSocket(t *testing.T) {
	for _, mode := range []string{"", "system"} {
		if err := Check(mode); err != nil {
			t.Fatal(err)
		}
		if err := Control(mode)("tcp4", "unused", nil); err != nil {
			t.Fatal(err)
		}
		if err := Verify(nil, mode); err != nil {
			t.Fatal(err)
		}
	}
}

func TestControlTCPOnlyAndStrictFailure(t *testing.T) {
	calls := 0
	control := socketControl("bbr", func(fd int, mode string) error {
		calls++
		if fd != 123 || mode != "bbr" {
			t.Fatal("incorrect socket or algorithm")
		}
		return unix.EPERM
	})
	for _, network := range []string{"udp", "udp4", "udp6"} {
		if err := control(network, "", nil); err != nil {
			t.Fatal(err)
		}
	}
	if calls != 0 {
		t.Fatal("TCP congestion touched a UDP socket")
	}
	for _, network := range []string{"tcp", "tcp4", "tcp6"} {
		if err := control(network, "", fakeRawConn{}); !errors.Is(err, unix.EPERM) {
			t.Fatal("socket option failure was ignored")
		}
	}
	if err := control("tcp4", "", fakeRawConn{syscall.EBADF}); !strings.Contains(err.Error(), "HMFLOW_TCP_CONGESTION:socket:") {
		t.Fatal(err)
	}
}

func TestSelectionAndReadbackFailures(t *testing.T) {
	for _, test := range []struct {
		name              string
		setErr, errorRead error
		actual, kind      string
	}{
		{"selected", nil, nil, "bbr", ""},
		{"permission", unix.EPERM, nil, "", "permission"},
		{"unavailable", unix.ENOENT, nil, "", "unavailable"},
		{"unsupported", unix.ENOPROTOOPT, nil, "", "unsupported"},
		{"readback", nil, unix.EBADF, "", "readback"},
		{"route_override", nil, nil, "cubic", "mismatch"},
	} {
		t.Run(test.name, func(t *testing.T) {
			getCalled := false
			err := selectAndVerify("bbr", func(mode string) error {
				if mode != "bbr" {
					t.Fatal(mode)
				}
				return test.setErr
			}, func() (string, error) { getCalled = true; return test.actual, test.errorRead })
			if test.kind == "" {
				if err != nil {
					t.Fatal(err)
				}
			} else if err == nil || !strings.Contains(err.Error(), "HMFLOW_TCP_CONGESTION:"+test.kind+":") {
				t.Fatalf("wrong failure: %v", err)
			}
			if test.setErr != nil && getCalled {
				t.Fatal("readback occurred after failed selection")
			}
		})
	}
}

func TestCheckRejectsInvalidAlgorithm(t *testing.T) {
	for _, name := range []string{"BBR", "bbr\x00", "bbr;other", strings.Repeat("x", 16)} {
		if err := Check(name); err == nil || !strings.Contains(err.Error(), "HMFLOW_TCP_CONGESTION:invalid:") {
			t.Fatal(name, err)
		}
	}
}

func TestNativeTCPSelectionAndInheritance(t *testing.T) {
	for _, mode := range []string{"reno", "bbr"} {
		t.Run(mode, func(t *testing.T) {
			if err := Check(mode); err != nil {
				if mode == "bbr" && os.Getenv("HM_FLOW_REQUIRE_BBR") == "1" {
					t.Fatal(err)
				}
				t.Skipf("当前内核不能选择 %s: %v", mode, err)
			}
			for _, network := range []string{"tcp4", "tcp6"} {
				t.Run(network, func(t *testing.T) {
					address := "127.0.0.1:0"
					if network == "tcp6" {
						address = "[::1]:0"
					}
					listener, err := (&net.ListenConfig{Control: Control(mode)}).Listen(t.Context(), network, address)
					if err != nil {
						if network == "tcp6" {
							t.Skip(err)
						}
						t.Fatal(err)
					}
					defer listener.Close()
					accepted := make(chan error, 1)
					go func() {
						conn, err := listener.Accept()
						if err != nil {
							accepted <- err
							return
						}
						defer conn.Close()
						accepted <- Verify(conn, mode)
					}()
					conn, err := (&net.Dialer{Control: Control(mode), Timeout: time.Second}).DialContext(t.Context(), network, listener.Addr().String())
					if err != nil {
						t.Fatal(err)
					}
					defer conn.Close()
					if err = Verify(conn, mode); err != nil {
						t.Fatal(err)
					}
					if err = <-accepted; err != nil {
						t.Fatal(err)
					}
				})
			}
		})
	}
}
