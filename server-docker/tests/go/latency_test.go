package hmflowlatency

import (
	"bufio"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"
)

func exchange(t *testing.T, server *Server, raw string) (*http.Response, <-chan error) {
	t.Helper()
	client, local := net.Pipe()
	t.Cleanup(func() { _ = client.Close() })
	closed := make(chan error, 1)
	server.Handle(local, func(err error) { closed <- err })
	_ = client.SetDeadline(time.Now().Add(time.Second))
	if _, err := io.WriteString(client, raw); err != nil {
		t.Fatal(err)
	}
	response, err := http.ReadResponse(bufio.NewReader(client), nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = response.Body.Close() })
	return response, closed
}

func TestLatencyHTTPResponses(t *testing.T) {
	server := New()
	defer server.Close()
	for _, method := range []string{"HEAD", "GET"} {
		response, closed := exchange(t, server, method+" /ping HTTP/1.1\r\nHost: "+Host+"\r\n\r\n")
		if response.StatusCode != 204 || response.Header.Get("X-HMengine-Flow-Probe") != "1" || response.Header.Get("Cache-Control") != "no-store" {
			t.Fatal("invalid probe response")
		}
		body, _ := io.ReadAll(response.Body)
		if len(body) != 0 {
			t.Fatal("probe returned a body")
		}
		if err := <-closed; err != nil {
			t.Fatal(err)
		}
	}
	for _, test := range []struct {
		raw  string
		code int
	}{
		{"POST /ping HTTP/1.1\r\nHost: " + Host + "\r\n\r\n", 405},
		{"HEAD /other HTTP/1.1\r\nHost: " + Host + "\r\n\r\n", 404},
		{"HEAD /ping HTTP/1.1\r\nHost: other.invalid\r\n\r\n", 404},
		{"HEAD /ping HTTP/1.1\r\nHost: " + Host + "\r\nContent-Length: 100000\r\n\r\n", 400},
		{"HEAD /ping HTTP/1.1\r\nHost: " + Host + "\r\nTransfer-Encoding: chunked\r\n\r\n", 400},
	} {
		response, closed := exchange(t, server, test.raw)
		if response.StatusCode != test.code || response.Header.Get("X-HMengine-Flow-Probe") != "" {
			t.Fatalf("wrong rejection: %d", response.StatusCode)
		}
		<-closed
	}
}

func TestLatencyLimitsAndClose(t *testing.T) {
	server := New()
	server.limit, server.timeout = 1, 50*time.Millisecond
	first, local := net.Pipe()
	defer first.Close()
	closed := make(chan error, 1)
	server.Handle(local, func(err error) { closed <- err })
	second, extra := net.Pipe()
	defer second.Close()
	server.Handle(extra, nil)
	_ = second.SetReadDeadline(time.Now().Add(time.Second))
	if _, err := second.Read(make([]byte, 1)); err == nil {
		t.Fatal("overloaded probe was accepted")
	}
	select {
	case <-closed:
	case <-time.After(time.Second):
		t.Fatal("slow probe did not expire")
	}
	_ = server.Close()
	client, after := net.Pipe()
	defer client.Close()
	server.Handle(after, nil)
	if _, err := client.Read(make([]byte, 1)); err == nil {
		t.Fatal("closed server accepted a probe")
	}
}

func TestLatencyRejectsOversizedHeadersAndShutdownCancelsRead(t *testing.T) {
	server := New()
	client, local := net.Pipe()
	defer client.Close()
	server.Handle(local, nil)
	_ = client.SetDeadline(time.Now().Add(time.Second))
	_, _ = io.WriteString(client, "HEAD /ping HTTP/1.1\r\nHost: "+Host+"\r\nX-Large: "+strings.Repeat("a", 5000)+"\r\n\r\n")
	if _, err := client.Read(make([]byte, 1)); err == nil {
		t.Fatal("oversized headers were accepted")
	}
	other, active := net.Pipe()
	defer other.Close()
	server.Handle(active, nil)
	start := time.Now()
	_ = server.Close()
	if time.Since(start) > time.Second {
		t.Fatal("shutdown waited for the request timeout")
	}
}

func TestLatencyDestinationIsExact(t *testing.T) {
	for _, host := range []string{Host, strings.ToUpper(Host), Host + "."} {
		if !IsDestination(host) {
			t.Fatal(host)
		}
	}
	for _, host := range []string{"other." + Host, "127.0.0.1", "", Host + ".example"} {
		if IsDestination(host) {
			t.Fatal(host)
		}
	}
}

func TestLatencyCloseCallbackCanCloseServer(t *testing.T) {
	server := New()
	client, local := net.Pipe()
	defer client.Close()
	done := make(chan struct{})
	server.Handle(local, func(error) { _ = server.Close(); close(done) })
	_ = client.Close()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("callback deadlocked during shutdown")
	}
}
