package main

/*
#include <stdlib.h>
int hm_protect(int fd);
*/
import "C"

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"sync"
	"syscall"
	"time"

	"github.com/metacubex/mihomo/adapter"
	"github.com/metacubex/mihomo/adapter/outbound"
	"github.com/metacubex/mihomo/component/dialer"
	M "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/hub/executor"
	LC "github.com/metacubex/mihomo/listener/config"
	"github.com/metacubex/mihomo/listener/sing_tun"
	"github.com/metacubex/mihomo/transport/anytls"
	"github.com/metacubex/mihomo/tunnel"
)

var engine struct {
	sync.Mutex
	tun      *sing_tun.Listener
	selected string
	ctx      context.Context
	cancel   context.CancelFunc
	token    int64
}

func answer(value any, err error) *C.char {
	result := map[string]any{"ok": err == nil, "value": value}
	if err != nil {
		result["error"] = "核心操作失败，请检查线路、证书、网络或规则配置"
	}
	data, _ := json.Marshal(result)
	return C.CString(string(data))
}

// startFailure shares only fixed failure codes with the Android UI.
func startFailure(code string) *C.char {
	data, _ := json.Marshal(map[string]any{"ok": false, "code": code})
	return C.CString(string(data))
}

func protect(_ string, _ string, conn syscall.RawConn) error {
	success := false
	err := conn.Control(func(fd uintptr) { success = C.hm_protect(C.int(fd)) != 0 })
	if err != nil {
		return err
	}
	if !success {
		return errors.New("socket protection failed")
	}
	return nil
}

// openTUN retains the listener only after successful initialization.
func openTUN(options LC.Tun) error {
	listener, err := sing_tun.New(options, tunnel.Tunnel)
	if err != nil {
		return err
	}
	engine.tun = listener
	return nil
}

//export HMStart
func HMStart(config *C.char, home *C.char, selected *C.char, fd C.int, token C.longlong) *C.char {
	engine.Lock()
	defer engine.Unlock()
	if engine.cancel != nil {
		return startFailure("core-state")
	}
	engine.token = int64(token)
	M.SetHomeDir(C.GoString(home))
	dialer.DefaultSocketHook = protect
	cfg, err := parseAndroidConfig([]byte(C.GoString(config)))
	if err != nil {
		return startFailure("core-config")
	}
	executor.ApplyConfig(cfg, true)
	ctx, cancel := context.WithCancel(context.Background())
	engine.ctx, engine.cancel, engine.selected = ctx, cancel, C.GoString(selected)
	cleanup := func() { cancel(); engine.cancel = nil; executor.Shutdown() }
	proxy := tunnel.Proxies()[engine.selected]
	if proxy == nil {
		cleanup()
		return startFailure("core-line")
	}
	probe, stop := context.WithTimeout(ctx, 8*time.Second)
	supported, err := outbound.HMFlowCheckHealth(probe, proxy.Adapter())
	stop()
	if !supported {
		cleanup()
		return startFailure("health-unavailable")
	}
	if err != nil {
		cleanup()
		return startFailure(anytls.HMFlowHealthCode(err))
	}
	// The imported-TUN wrapper duplicates fd at ownership transfer; Kotlin retains its fd.
	options := LC.Tun{Enable: true, Device: "HMengine-Flow", Stack: M.TunGvisor,
		AutoRoute: false, AutoDetectInterface: false, FileDescriptor: int(fd), MTU: 1500,
		Inet4Address: []netip.Prefix{netip.MustParsePrefix("172.19.0.1/30")},
		Inet6Address: []netip.Prefix{netip.MustParsePrefix("fdfe:dcba:9876::1/126")},
		DNSHijack:    []string{"0.0.0.0:53", "[::]:53"}}
	if err := openTUN(options); err != nil {
		cleanup()
		return startFailure("tun")
	}
	return answer(nil, nil)
}

//export HMStop
func HMStop(token C.longlong) C.int {
	engine.Lock()
	defer engine.Unlock()
	if token != 0 && engine.token != int64(token) {
		return 0
	}
	if engine.cancel != nil {
		engine.cancel()
		engine.cancel = nil
	}
	if engine.tun != nil {
		_ = engine.tun.Close()
		engine.tun = nil
	}
	// Release pooled AnyTLS sessions and all remaining connections.
	for _, proxy := range tunnel.Proxies() {
		_ = proxy.Close()
	}
	executor.Shutdown()
	return 1
}

//export HMCancel
func HMCancel(token C.longlong) {
	engine.Lock()
	defer engine.Unlock()
	if engine.cancel != nil && engine.token == int64(token) {
		engine.cancel()
	}
}
func current() (context.Context, M.Proxy, error) {
	engine.Lock()
	defer engine.Unlock()
	if engine.cancel == nil {
		return nil, nil, errors.New("not running")
	}
	proxy := tunnel.Proxies()[engine.selected]
	if proxy == nil {
		return nil, nil, errors.New("missing proxy")
	}
	return engine.ctx, proxy, nil
}

//export HMLatency
func HMLatency(diagnostics C.int) *C.char {
	ctx, proxy, err := current()
	if err != nil {
		return answer(nil, err)
	}
	var timing *adapter.HMFlowLatencyTiming
	if diagnostics != 0 {
		timing = &adapter.HMFlowLatencyTiming{}
		ctx = adapter.WithHMFlowLatencyTiming(ctx, timing)
	}
	ms, err := proxy.URLTest(ctx, "http://latency.hmengine-flow.invalid/ping", nil)
	if err != nil {
		return answer(nil, err)
	}
	return answer(struct {
		Delay  uint16                       `json:"delay"`
		Timing *adapter.HMFlowLatencyTiming `json:"timing,omitempty"`
	}{Delay: ms, Timing: timing}, nil)
}

//export HMFetch
func HMFetch(source *C.char) *C.char {
	// The bridge only downloads the two rule sources; no general URL API.
	sources := map[string]string{
		"cn-domain": "https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/geosite/cn.list",
		"cn-ip":     "https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/geoip/cn.list",
	}
	url, ok := sources[C.GoString(source)]
	if !ok {
		return answer(nil, errors.New("invalid source"))
	}
	ctx, proxy, err := current()
	if err != nil {
		return answer(nil, err)
	}
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	transport := &http.Transport{DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, err
		}
		n, err := strconv.Atoi(port)
		if err != nil {
			return nil, err
		}
		metadata := &M.Metadata{Host: host, DstPort: uint16(n), NetWork: M.TCP, Type: M.INNER}
		return proxy.DialContext(ctx, metadata)
	}, TLSHandshakeTimeout: 15 * time.Second}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return answer(nil, err)
	}
	res, err := client.Do(req)
	if err != nil {
		return answer(nil, err)
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return answer(nil, fmt.Errorf("HTTP %d", res.StatusCode))
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, 16*1024*1024+1))
	if len(body) > 16*1024*1024 {
		err = errors.New("rule size limit")
	}
	return answer(string(body), err)
}

//export HMReload
func HMReload(config *C.char) *C.char {
	engine.Lock()
	defer engine.Unlock()
	if engine.cancel == nil {
		return answer(nil, errors.New("not running"))
	}
	cfg, err := parseAndroidConfig([]byte(C.GoString(config)))
	if err == nil {
		executor.ApplyConfig(cfg, true)
	}
	return answer(nil, err)
}
func main() {}
