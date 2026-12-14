package anytls

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"strings"
	"time"

	"github.com/metacubex/mihomo/transport/anytls/util"
)

type hmflowHealthError struct {
	stage string
	cause error
}

func (e hmflowHealthError) Error() string { return e.cause.Error() }
func (e hmflowHealthError) Unwrap() error { return e.cause }

// HMFlowHealthCode returns a fixed code without exposing names, credentials or raw errors.
func HMFlowHealthCode(err error) string {
	var failure hmflowHealthError
	if !errors.As(err, &failure) {
		return "heartbeat"
	}
	switch failure.stage {
	case "dial":
		var dns *net.DNSError
		if errors.As(err, &dns) || strings.HasPrefix(failure.cause.Error(), "dns resolve failed:") ||
			strings.Contains(err.Error(), "couldn't find ip") {
			return "dns"
		}
		return "dial"
	case "tls":
		return "tls"
	default:
		return "heartbeat"
	}
}

// HMFlowHealth uses an isolated authenticated session and never opens a target stream.
func (c *Client) HMFlowHealth(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	conn, err := c.createOutboundTLSConnection(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	deadline, _ := ctx.Deadline()
	if err = conn.SetDeadline(deadline); err != nil {
		return err
	}
	settings := util.StringMap{"v": "2", "client": "HMengine-Flow", "padding-md5": c.padding.Load().Md5}.ToBytes()
	header := make([]byte, 7)
	header[0] = 4
	binary.BigEndian.PutUint16(header[5:], uint16(len(settings)))
	packet := append(header, settings...)
	// AnyTLS v2 heartbeat, session ID 1, with no stream or destination.
	packet = append(packet, 8, 0, 0, 0, 1, 0, 0)
	for len(packet) > 0 {
		n, writeErr := conn.Write(packet)
		if writeErr != nil {
			return writeErr
		}
		if n == 0 {
			return io.ErrNoProgress
		}
		packet = packet[n:]
	}
	for total := 0; total < 65536; {
		if _, err = io.ReadFull(conn, header); err != nil {
			return err
		}
		length := int(binary.BigEndian.Uint16(header[5:]))
		total += 7 + length
		if total > 65536 {
			return errors.New("AnyTLS health response too large")
		}
		if header[0] == 9 && binary.BigEndian.Uint32(header[1:5]) == 1 && length == 0 {
			return nil
		}
		if header[0] != 0 && header[0] != 6 && header[0] != 10 {
			return errors.New("unexpected AnyTLS health response")
		}
		if _, err = io.CopyN(io.Discard, conn, int64(length)); err != nil {
			return err
		}
	}
	return errors.New("AnyTLS heartbeat was not received")
}
