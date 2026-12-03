package main

import (
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"testing"
)

func TestHealthAndMissingListener(t *testing.T) {
	httpServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.IsAbs() {
			t.Error("health tried to visit a remote target")
		}
		w.WriteHeader(400)
	}))
	defer httpServer.Close()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			var greeting [3]byte
			_, _ = io.ReadFull(conn, greeting[:])
			_, _ = conn.Write([]byte{5, greeting[2]})
			conn.Close()
		}
	}()
	config := checkConfig{Inbounds: []proxyInbound{
		{Type: "http", Listen: "0.0.0.0", Port: httpServer.Listener.Addr().(*net.TCPAddr).Port},
		{Type: "socks", Listen: "127.0.0.1", Port: listener.Addr().(*net.TCPAddr).Port, Users: []proxyUser{{Username: "u", Password: "p"}}},
	}}
	path := filepath.Join(t.TempDir(), "config.json")
	raw, _ := json.Marshal(config)
	_ = os.WriteFile(path, raw, 0600)
	if err := run([]string{"health", path}); err != nil {
		t.Fatal(err)
	}
	listener.Close()
	if err := run([]string{"health", path}); err == nil {
		t.Fatal("missing SOCKS listener passed health")
	}
}

func TestProbeUsesLocalProxyAndAuthentication(t *testing.T) {
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Host != "target.invalid" {
			t.Error("probe did not use configured HTTP proxy")
		}
		if r.Header.Get("Proxy-Authorization") != "Basic dTpw" {
			t.Error("missing local proxy authentication")
		}
		w.WriteHeader(204)
	}))
	defer proxy.Close()
	u, _ := url.Parse(proxy.URL)
	port, _ := strconv.Atoi(u.Port())
	in := proxyInbound{Type: "http", Listen: u.Hostname(), Port: port, Users: []proxyUser{{Username: "u", Password: "p"}}}
	if err := probe(in, "http://target.invalid/"); err != nil {
		t.Fatal(err)
	}
	for _, target := range []string{"ftp://target.invalid/", "http://user:pass@target.invalid/", ":bad"} {
		if err := probe(in, target); err == nil {
			t.Fatalf("invalid probe URL accepted: %s", target)
		}
	}
}
