// Package hmflowfallback serves S3-compatible errors on established TLS
// connections rejected by AnyTLS. It opens no additional TCP listener.
package hmflowfallback

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"html"
	"io"
	"log"
	"mime"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

type Server struct {
	http     *http.Server
	listener *connListener
	start    sync.Once
}

func New(hostID string) (*Server, error) {
	decoded, err := hex.DecodeString(hostID)
	if err != nil || len(decoded) != 32 {
		return nil, errors.New("S3 fallback host ID must be 32 bytes encoded as hex")
	}
	return &Server{
		listener: &connListener{queue: make(chan net.Conn, 64), done: make(chan struct{})},
		http: &http.Server{
			Handler:           errorHandler{hostID: strings.ToLower(hostID)},
			ReadHeaderTimeout: 5 * time.Second,
			ReadTimeout:       10 * time.Second,
			WriteTimeout:      10 * time.Second,
			IdleTimeout:       15 * time.Second,
			MaxHeaderBytes:    16 << 10,
			// Never log request contents or credentials from failed probes.
			ErrorLog: log.New(io.Discard, "", 0),
		},
	}, nil
}

func (s *Server) Start() {
	s.start.Do(func() { go func() { _ = s.http.Serve(s.listener) }() })
}

// Handle takes ownership of the decrypted connection, including any bytes
// buffered by the AnyTLS authenticator. TLS remains active on the outer socket.
func (s *Server) Handle(conn net.Conn, onClose func(error)) {
	wrapped := &notifyConn{Conn: conn, onClose: onClose}
	if !s.listener.enqueue(wrapped) {
		_ = wrapped.Close()
	}
}

func (s *Server) Close() error {
	_ = s.listener.Close()
	return s.http.Close()
}

type s3Error struct {
	XMLName   xml.Name `xml:"Error"`
	Code      string   `xml:"Code"`
	Message   string   `xml:"Message"`
	Resource  string   `xml:"Resource"`
	RequestID string   `xml:"RequestId"`
	HostID    string   `xml:"HostId"`
}

type errorHandler struct{ hostID string }

func (h errorHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var requestBytes [8]byte
	if _, err := rand.Read(requestBytes[:]); err != nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	requestID := strings.ToUpper(hex.EncodeToString(requestBytes[:]))
	resource := r.URL.EscapedPath()
	if resource == "" {
		resource = "/"
	}
	// Never reflect query strings, authentication headers or request bodies.
	body, err := xml.Marshal(s3Error{
		Code: "AccessDenied", Message: "Access Denied.", Resource: resource,
		RequestID: requestID, HostID: h.hostID,
	})
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	payload := append([]byte(xml.Header), body...)
	payload = append(payload, '\n')
	contentType := "application/xml"
	if acceptsHTML(r.Header) {
		contentType = "text/html; charset=utf-8"
		payload = []byte("<!doctype html>\n<html><head><meta charset=\"utf-8\"><title>AccessDenied</title></head>\n" +
			"<body><h1>AccessDenied</h1><pre>" + html.EscapeString(string(payload)) + "</pre></body></html>\n")
	}
	w.Header().Set("Server", "MinIO")
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Vary", "Accept")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Length", strconv.Itoa(len(payload)))
	w.Header().Set("X-Amz-Request-Id", requestID)
	w.Header().Set("X-Amz-Id-2", h.hostID)
	w.WriteHeader(http.StatusForbidden)
	if r.Method != http.MethodHead {
		_, _ = w.Write(payload)
	}
}

// An explicit HTML preference selects the browser page. Other requests keep XML.
func acceptsHTML(header http.Header) bool {
	var htmlQuality, xmlQuality float64
	for _, value := range header.Values("Accept") {
		for _, item := range strings.Split(value, ",") {
			mediaType, parameters, err := mime.ParseMediaType(strings.TrimSpace(item))
			if err != nil {
				continue
			}
			quality := 1.0
			if text, exists := parameters["q"]; exists {
				quality, err = strconv.ParseFloat(text, 64)
				if err != nil || !(quality >= 0 && quality <= 1) {
					continue
				}
			}
			switch mediaType {
			case "text/html":
				if quality > htmlQuality {
					htmlQuality = quality
				}
			case "application/xml", "text/xml":
				if quality > xmlQuality {
					xmlQuality = quality
				}
			}
		}
	}
	return htmlQuality > 0 && htmlQuality >= xmlQuality
}

type notifyConn struct {
	net.Conn
	onClose func(error)
	once    sync.Once
	err     error
}

func (c *notifyConn) Close() error {
	c.once.Do(func() {
		c.err = c.Conn.Close()
		if c.onClose != nil {
			c.onClose(c.err)
		}
	})
	return c.err
}

type connListener struct {
	queue  chan net.Conn
	done   chan struct{}
	mu     sync.Mutex
	closed bool
}

func (l *connListener) enqueue(conn net.Conn) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return false
	}
	select {
	case l.queue <- conn:
		return true
	default:
		return false
	}
}

func (l *connListener) Accept() (net.Conn, error) {
	select {
	case <-l.done:
		return nil, net.ErrClosed
	case conn := <-l.queue:
		return conn, nil
	}
}

func (l *connListener) Close() error {
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return nil
	}
	l.closed = true
	close(l.done)
	var pending []net.Conn
drain:
	for {
		select {
		case conn := <-l.queue:
			pending = append(pending, conn)
		default:
			break drain
		}
	}
	l.mu.Unlock()
	for _, conn := range pending {
		_ = conn.Close()
	}
	return nil
}

func (l *connListener) Addr() net.Addr { return &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)} }

// BoundFirstRead bounds the initial authentication read and removes its
// deadline immediately afterwards, so established proxy streams keep working.
func BoundFirstRead(conn net.Conn, timeout time.Duration) net.Conn {
	return &firstReadConn{Conn: conn, timeout: timeout}
}

type firstReadConn struct {
	net.Conn
	timeout time.Duration
	read    bool
}

func (c *firstReadConn) Read(p []byte) (int, error) {
	if c.read {
		return c.Conn.Read(p)
	}
	c.read = true
	if err := c.Conn.SetReadDeadline(time.Now().Add(c.timeout)); err != nil {
		return 0, err
	}
	n, err := c.Conn.Read(p)
	_ = c.Conn.SetReadDeadline(time.Time{})
	return n, err
}
