//go:build linux

package hmflowtcp

import (
	"errors"
	"strings"

	"golang.org/x/sys/unix"
)

func platformErrorKind(err error) string {
	switch {
	case errors.Is(err, unix.EPERM), errors.Is(err, unix.EACCES):
		return "permission"
	case errors.Is(err, unix.ENOENT), errors.Is(err, unix.EINVAL):
		return "unavailable"
	case errors.Is(err, unix.ENOPROTOOPT), errors.Is(err, unix.EOPNOTSUPP):
		return "unsupported"
	default:
		return "socket"
	}
}

func readPlatform(fd int) (string, error) {
	value, err := unix.GetsockoptString(fd, unix.IPPROTO_TCP, unix.TCP_CONGESTION)
	return strings.TrimRight(value, "\x00"), err
}

func applyPlatform(fd int, algorithm string) error {
	return selectAndVerify(algorithm,
		func(value string) error {
			return unix.SetsockoptString(fd, unix.IPPROTO_TCP, unix.TCP_CONGESTION, value)
		},
		func() (string, error) { return readPlatform(fd) })
}

func checkPlatform(algorithm string) error {
	fd, err := unix.Socket(unix.AF_INET, unix.SOCK_STREAM|unix.SOCK_CLOEXEC, unix.IPPROTO_TCP)
	if errors.Is(err, unix.EAFNOSUPPORT) {
		fd, err = unix.Socket(unix.AF_INET6, unix.SOCK_STREAM|unix.SOCK_CLOEXEC, unix.IPPROTO_TCP)
	}
	if err != nil {
		return failure("socket", algorithm, err)
	}
	defer unix.Close(fd)
	return applyPlatform(fd, algorithm)
}
