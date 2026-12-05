// Package hmflowlatency handles authenticated AnyTLS probe streams without
// opening a TCP listener, resolving names or dialing another destination.
package hmflowlatency

import (
	"bufio"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

const Host = "latency.hmengine-flow.invalid"

func IsDestination(host string) bool {
	return strings.EqualFold(strings.TrimSuffix(host, "."), Host)
}

type Server struct {
	mu      sync.Mutex
	active  map[net.Conn]struct{}
	wg      sync.WaitGroup
	closed  bool
	limit   int
	timeout time.Duration
}

func New() *Server {
	return &Server{active: make(map[net.Conn]struct{}), limit: 32, timeout: 5 * time.Second}
}

func closeStream(conn net.Conn, onClose func(error)) {
	_ = conn.Close()
	if onClose != nil {
		onClose(nil)
	}
}

// Handle takes ownership of one authenticated logical stream. Admission never
// waits: a full probe pool cannot block admission of ordinary proxy streams.
func (s *Server) Handle(conn net.Conn, onClose func(error)) {
	s.mu.Lock()
	if s.closed || len(s.active) >= s.limit {
		s.mu.Unlock()
		closeStream(conn, onClose)
		return
	}
	s.active[conn] = struct{}{}
	s.wg.Add(1)
	s.mu.Unlock()
	go func() {
		defer func() {
			_ = conn.Close()
			s.mu.Lock()
			delete(s.active, conn)
			s.mu.Unlock()
			s.wg.Done()
			if onClose != nil {
				onClose(nil)
			}
		}()
		s.serve(conn)
	}()
}

func (s *Server) serve(conn net.Conn) {
	if conn.SetDeadline(time.Now().Add(s.timeout)) != nil {
		return
	}
	input := &io.LimitedReader{R: conn, N: 4097}
	request, err := http.ReadRequest(bufio.NewReader(input))
	if err != nil || input.N <= 0 {
		return
	}
	status := http.StatusNoContent
	switch {
	case request.ContentLength != 0 || len(request.TransferEncoding) != 0:
		status = http.StatusBadRequest
	case request.Method != http.MethodHead && request.Method != http.MethodGet:
		status = http.StatusMethodNotAllowed
	case request.RequestURI != "/ping" || (!IsDestination(request.Host) && !strings.EqualFold(request.Host, Host+":80")):
		status = http.StatusNotFound
	}
	var response string
	// Static responses never reflect paths, headers or authentication data.
	switch status {
	case http.StatusNoContent:
		response = "HTTP/1.1 204 No Content\r\nX-HMengine-Flow-Probe: 1\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
	case http.StatusBadRequest:
		response = "HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
	case http.StatusMethodNotAllowed:
		response = "HTTP/1.1 405 Method Not Allowed\r\nAllow: GET, HEAD\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
	default:
		response = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
	}
	_, _ = io.WriteString(conn, response)
}

func (s *Server) Close() error {
	s.mu.Lock()
	s.closed = true
	connections := make([]net.Conn, 0, len(s.active))
	for conn := range s.active {
		connections = append(connections, conn)
	}
	s.mu.Unlock()
	for _, conn := range connections {
		_ = conn.Close()
	}
	s.wg.Wait()
	return nil
}
