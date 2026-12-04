package hmflowfallback

import (
	"bufio"
	"encoding/xml"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestS3ResponseConsistencyAndRandomRequestIDs(t *testing.T) {
	h := errorHandler{hostID: strings.Repeat("a", 64)}
	var previous string
	for i := 0; i < 2; i++ {
		r := httptest.NewRequest("GET", "https://store.example/bucket/a%26b?secret=hidden", nil)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		var body s3Error
		if err := xml.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		if w.Code != 403 || body.Code != "AccessDenied" || body.Message != "Access Denied." {
			t.Fatalf("unexpected S3 response: %d %+v", w.Code, body)
		}
		if body.RequestID != w.Header().Get("X-Amz-Request-Id") || body.HostID != w.Header().Get("X-Amz-Id-2") {
			t.Fatal("headers and XML identifiers differ")
		}
		if len(body.RequestID) != 16 || body.RequestID == previous || body.HostID != h.hostID {
			t.Fatal("request/instance identity lifetime is incorrect")
		}
		if strings.Contains(w.Body.String(), "hidden") || body.Resource != "/bucket/a%26b" {
			t.Fatal("resource handling leaked the query or changed its escaped path")
		}
		if w.Header().Get("Content-Type") != "application/xml" || w.Header().Get("Content-Length") != strconv.Itoa(w.Body.Len()) {
			t.Fatal("incorrect response metadata")
		}
		previous = body.RequestID
	}
}

func TestHEADHasNoBody(t *testing.T) {
	for _, accept := range []string{"application/xml", "text/html"} {
		get, head := httptest.NewRecorder(), httptest.NewRecorder()
		for method, recorder := range map[string]*httptest.ResponseRecorder{"GET": get, "HEAD": head} {
			request := httptest.NewRequest(method, "/", nil)
			request.Header.Set("Accept", accept)
			errorHandler{strings.Repeat("b", 64)}.ServeHTTP(recorder, request)
		}
		if head.Code != 403 || head.Body.Len() != 0 || head.Header().Get("Content-Length") != strconv.Itoa(get.Body.Len()) || head.Header().Get("Content-Type") != "application/xml" {
			t.Fatalf("invalid HEAD response for %s", accept)
		}
	}
}

func TestBrowserRequestsReturnXML(t *testing.T) {
	h := errorHandler{hostID: strings.Repeat("a", 64)}
	var previous string
	for _, path := range []string{"/bucket/a%26b?secret=hidden", "/other/%3Cscript%3E?secret=hidden"} {
		r := httptest.NewRequest("GET", "https://store.example"+path, nil)
		r.Header.Set("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
		r.Header.Set("Authorization", "do-not-reflect")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		payload := w.Body.String()
		if w.Code != 403 || w.Header().Get("Content-Type") != "application/xml" || w.Header().Get("Vary") != "" || w.Header().Get("Content-Length") != strconv.Itoa(len(payload)) {
			t.Fatal("invalid XML response metadata for browser request")
		}
		if strings.Contains(payload, "hidden") || strings.Contains(payload, "do-not-reflect") || strings.Contains(payload, "<html") || strings.Contains(payload, "<title>") {
			t.Fatal("response contains reflected secrets or HTML")
		}
		var body s3Error
		if err := xml.Unmarshal(w.Body.Bytes(), &body); err != nil || body.XMLName.Local != "Error" {
			t.Fatal("invalid S3 XML response")
		}
		if body.Code != "AccessDenied" || body.Message != "Access Denied." || body.Resource != r.URL.EscapedPath() || body.RequestID != w.Header().Get("X-Amz-Request-Id") || body.HostID != h.hostID {
			t.Fatal("browser request changed the S3 error fields")
		}
		if len(body.RequestID) != 16 || body.RequestID == previous {
			t.Fatal("request ID is not random per response")
		}
		previous = body.RequestID
	}
}

func TestXMLResponseIgnoresAccept(t *testing.T) {
	for _, accept := range [][]string{
		nil,
		{"*/*"},
		{"application/xml"},
		{"application/json"},
		{"text/html"},
		{"text/html;q=1", "text/xml;q=0.5"},
	} {
		t.Run(strings.Join(accept, ";"), func(t *testing.T) {
			r := httptest.NewRequest("GET", "/", nil)
			for _, value := range accept {
				r.Header.Add("Accept", value)
			}
			w := httptest.NewRecorder()
			errorHandler{strings.Repeat("c", 64)}.ServeHTTP(w, r)
			if w.Header().Get("Content-Type") != "application/xml" {
				t.Fatal("fallback representation depends on Accept")
			}
			var body s3Error
			if err := xml.Unmarshal(w.Body.Bytes(), &body); err != nil || body.Code != "AccessDenied" {
				t.Fatal("request did not receive S3 XML")
			}
		})
	}
}

func TestInProcessServerAndShutdown(t *testing.T) {
	s, err := New(strings.Repeat("c", 64))
	if err != nil {
		t.Fatal(err)
	}
	s.Start()
	defer s.Close()
	server, client := net.Pipe()
	closed := make(chan struct{})
	s.Handle(server, func(error) { close(closed) })
	_ = client.SetDeadline(time.Now().Add(3 * time.Second))
	if _, err = io.WriteString(client, "GET /bucket HTTP/1.1\r\nHost: store.example\r\nConnection: close\r\n\r\n"); err != nil {
		t.Fatal(err)
	}
	response, err := http.ReadResponse(bufio.NewReader(client), nil)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, response.Body)
	response.Body.Close()
	client.Close()
	if response.StatusCode != 403 {
		t.Fatalf("unexpected status %d", response.StatusCode)
	}
	select {
	case <-closed:
	case <-time.After(3 * time.Second):
		t.Fatal("connection close callback was not called")
	}
	if err = s.Close(); err != nil {
		t.Fatal(err)
	}
	a, b := net.Pipe()
	defer b.Close()
	lateClosed := make(chan struct{})
	s.Handle(a, func(error) { close(lateClosed) })
	select {
	case <-lateClosed:
	case <-time.After(time.Second):
		t.Fatal("connection accepted after shutdown")
	}
}

func TestInitialReadDeadlineIsCleared(t *testing.T) {
	a, b := net.Pipe()
	defer a.Close()
	defer b.Close()
	conn := BoundFirstRead(a, 20*time.Millisecond)
	go func() {
		_, _ = b.Write([]byte("a"))
		time.Sleep(70 * time.Millisecond)
		_, _ = b.Write([]byte("b"))
	}()
	var one [1]byte
	if _, err := conn.Read(one[:]); err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Read(one[:]); err != nil || one[0] != 'b' {
		t.Fatalf("initial auth deadline affected established traffic: %v", err)
	}
}

func TestInitialReadTimesOut(t *testing.T) {
	a, b := net.Pipe()
	defer a.Close()
	defer b.Close()
	_, err := BoundFirstRead(a, 20*time.Millisecond).Read(make([]byte, 1))
	if err == nil {
		t.Fatal("idle authentication connection did not time out")
	}
}

func TestInvalidHostIDRejected(t *testing.T) {
	for _, id := range []string{"", "short", strings.Repeat("z", 64)} {
		if s, err := New(id); err == nil {
			s.Close()
			t.Fatal("invalid host identity accepted")
		}
	}
}
