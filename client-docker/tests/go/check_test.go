package main

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"testing"
)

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
