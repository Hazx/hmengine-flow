package anytls

import (
	"errors"
	"fmt"
	"io"
	"net"
	"testing"
)

func TestHMFlowHealthCode(t *testing.T) {
	tests := []struct {
		err  error
		want string
	}{
		{hmflowHealthError{"dial", &net.DNSError{Err: "not found", Name: "private.example"}}, "dns"},
		{hmflowHealthError{"dial", errors.New("dns resolve failed: timeout")}, "dns"},
		{hmflowHealthError{"dial", errors.New("connection refused")}, "dial"},
		{hmflowHealthError{"tls", errors.New("untrusted certificate")}, "tls"},
		{hmflowHealthError{"heartbeat", io.ErrClosedPipe}, "heartbeat"},
		{io.EOF, "heartbeat"},
	}
	for _, test := range tests {
		if got := HMFlowHealthCode(fmt.Errorf("wrapped: %w", test.err)); got != test.want {
			t.Errorf("code = %q, want %q", got, test.want)
		}
	}
}
