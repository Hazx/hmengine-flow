package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	C "github.com/metacubex/mihomo/constant"
)

const androidConfigFixture = `{
	"log-level": "warning",
	"proxies": [{
		"name": "test-anytls",
		"type": "anytls",
		"server": "example.test",
		"port": 8443,
		"password": "密码\/\\\/😀",
		"hmflow-min-tls": true
	}],
	"proxy-groups": [{"name": "FLOW", "type": "select", "proxies": ["test-anytls"]}],
	"rule-providers": {
		"fixture": {"type": "file", "behavior": "domain", "format": "text", "path": "rules\/fixture.list"}
	},
	"rules": ["RULE-SET,fixture,DIRECT", "MATCH,FLOW"],
	"dns": {
		"enable": true,
		"nameserver": ["udp:\/\/223.5.5.5:53#FLOW&hmflow-dns=udp-tcp"],
		"default-nameserver": ["udp:\/\/223.5.5.5:53#hmflow-dns=udp-tcp"],
		"proxy-server-nameserver": ["udp:\/\/223.5.5.5:53#hmflow-dns=udp-tcp"]
	}
}`

func TestParseAndroidConfigWithEscapedSlashes(t *testing.T) {
	home := t.TempDir()
	previousHome := C.Path.HomeDir()
	C.SetHomeDir(home)
	t.Cleanup(func() { C.SetHomeDir(previousHome) })
	if err := os.Mkdir(filepath.Join(home, "rules"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, "rules", "fixture.list"), []byte("example.test\n"), 0600); err != nil {
		t.Fatal(err)
	}
	cfg, err := parseAndroidConfig([]byte(androidConfigFixture))
	if err != nil {
		t.Fatalf("parse Android JSON: %v", err)
	}
	proxy := cfg.Proxies["test-anytls"]
	if proxy == nil {
		t.Fatal("missing AnyTLS proxy")
	}
	defer proxy.Close()
	if proxy.Addr() != "example.test:8443" || cfg.RuleProviders["fixture"] == nil || len(cfg.Rules) != 2 {
		t.Fatal("proxy or rules changed during parsing")
	}
	if len(cfg.DNS.NameServer) != 1 || cfg.DNS.NameServer[0].Addr != "223.5.5.5:53" ||
		cfg.DNS.NameServer[0].ProxyName != "FLOW" {
		t.Fatal("DNS address or proxy changed during parsing")
	}
}

func TestNormalizeAndroidConfigPreservesPassword(t *testing.T) {
	normalized, err := normalizeAndroidConfig([]byte(androidConfigFixture))
	if err != nil {
		t.Fatal(err)
	}
	var config struct {
		Proxies []struct{ Password string }
	}
	if err := json.Unmarshal(normalized, &config); err != nil {
		t.Fatal(err)
	}
	if len(config.Proxies) != 1 || config.Proxies[0].Password != `密码/\/😀` {
		t.Fatal("password changed during configuration normalization")
	}
}

func TestNormalizeAndroidConfigRejectsInvalidPayloads(t *testing.T) {
	for _, input := range []string{"null", "[]", "{}", "{", "{} {}", "mode: rule"} {
		_, err := normalizeAndroidConfig([]byte(input))
		if (err == nil) != (input == "{}") {
			t.Errorf("unexpected normalization result for %q: %v", input, err)
		}
	}
}
