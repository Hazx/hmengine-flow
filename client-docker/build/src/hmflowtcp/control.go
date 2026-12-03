// Package hmflowtcp 为 Linux TCP socket 选择并回查拥塞算法。
package hmflowtcp

import (
	"fmt"
	"net"
	"strings"
	"syscall"
)

func enabled(algorithm string) bool { return algorithm != "" && algorithm != "system" }

func failure(kind, algorithm string, err error) error {
	return fmt.Errorf("HMFLOW_TCP_CONGESTION:%s: TCP congestion %q: %w", kind, algorithm, err)
}

// Check 仅对临时 socket 设置选项，不建立连接、不修改全局或网络命名空间参数。
func Check(algorithm string) error {
	if !enabled(algorithm) {
		return nil
	}
	if len(algorithm) > 15 || strings.IndexFunc(algorithm, func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '_' || r == '-')
	}) >= 0 {
		return failure("invalid", algorithm, fmt.Errorf("invalid algorithm name"))
	}
	return checkPlatform(algorithm)
}

// Control 在 connect/listen 前设置 TCP 选项，UDP socket 不受影响。
func Control(algorithm string) func(string, string, syscall.RawConn) error {
	return socketControl(algorithm, applyPlatform)
}

func socketControl(algorithm string, apply func(int, string) error) func(string, string, syscall.RawConn) error {
	return func(network, _ string, raw syscall.RawConn) error {
		if !enabled(algorithm) || !strings.HasPrefix(network, "tcp") {
			return nil
		}
		var optionErr error
		if err := raw.Control(func(fd uintptr) { optionErr = apply(int(fd), algorithm) }); err != nil {
			return failure("socket", algorithm, err)
		}
		return optionErr
	}
}

// Verify 回查已建立或已接受的连接，检测路由锁定等造成的算法变化。
func Verify(conn net.Conn, algorithm string) error {
	if !enabled(algorithm) {
		return nil
	}
	socket, ok := conn.(syscall.Conn)
	if !ok {
		return failure("socket", algorithm, fmt.Errorf("TCP connection has no raw socket"))
	}
	raw, err := socket.SyscallConn()
	if err != nil {
		return failure("socket", algorithm, err)
	}
	var optionErr error
	if err = raw.Control(func(fd uintptr) {
		actual, err := readPlatform(int(fd))
		if err != nil {
			optionErr = failure("readback", algorithm, err)
			return
		}
		if actual != algorithm {
			optionErr = failure("mismatch", algorithm, fmt.Errorf("actual algorithm is %q", actual))
		}
	}); err != nil {
		return failure("socket", algorithm, err)
	}
	return optionErr
}

func selectAndVerify(algorithm string, set func(string) error, get func() (string, error)) error {
	if err := set(algorithm); err != nil {
		return failure(platformErrorKind(err), algorithm, err)
	}
	actual, err := get()
	if err != nil {
		return failure("readback", algorithm, err)
	}
	if actual != algorithm {
		return failure("mismatch", algorithm, fmt.Errorf("actual algorithm is %q", actual))
	}
	return nil
}
