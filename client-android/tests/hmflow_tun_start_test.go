package main

import (
	"strings"
	"testing"

	"github.com/metacubex/mihomo/constant"
	LC "github.com/metacubex/mihomo/listener/config"
	tun "github.com/metacubex/sing-tun"
)

func TestGVisorStackIsCompiledIn(t *testing.T) {
	if !tun.WithGVisor {
		t.Fatal("native core requires the with_gvisor build tag")
	}
}

func TestStopAfterTUNInitializationFailure(t *testing.T) {
	options := LC.Tun{
		Enable:    true,
		Stack:     constant.TunGvisor,
		DNSHijack: []string{"invalid-address"},
	}
	err := openTUN(options)
	if err == nil || !strings.Contains(err.Error(), "parse dns-hijack") {
		t.Fatalf("expected the listener initialization error, got %v", err)
	}
	if engine.tun != nil {
		t.Error("failed listener was retained")
	}
	for i := 0; i < 2; i++ {
		if HMStop(0) != 1 {
			t.Fatal("stop rejected after a failed TUN initialization")
		}
	}
}
