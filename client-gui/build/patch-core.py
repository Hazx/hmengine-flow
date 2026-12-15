#!/usr/bin/env python3
"""添加 AnyTLS 证书信任、最低 TLS、进程监护、内部测速隔离及 DNS 传输策略。"""
import pathlib
import sys

root = pathlib.Path(sys.argv[1])


def replace(file, old, new):
    p = root / file
    data = p.read_text(encoding='utf-8')
    if data.count(old) != 1:
        raise SystemExit(f"源码补丁定位失败：{file}")
    with p.open('w', encoding='utf-8', newline='\n') as output:
        output.write(data.replace(old, new))


replace('adapter/outbound/anytls.go', 'type AnyTLSOption struct {', '''type AnyTLSOption struct {
    HMRootPEM string `proxy:"hmflow-root-pem,omitempty"`
    HMSPKI string `proxy:"hmflow-spki,omitempty"`
    HMMinTLS bool `proxy:"hmflow-min-tls,omitempty"`''')
replace('adapter/outbound/anytls.go', 'tlsConfig := &vmess.TLSConfig{', '''tlsConfig := &vmess.TLSConfig{
    HMRootPEM: option.HMRootPEM,
    HMSPKI: option.HMSPKI,
    HMMinTLS: option.HMMinTLS,''')
replace('transport/vmess/tls.go', 'type TLSConfig struct {', '''type TLSConfig struct {
    HMRootPEM string
    HMSPKI string
    HMMinTLS bool''')
replace('transport/vmess/tls.go', 'return ca.GetTLSConfig(ca.Option{', 'result, err := ca.GetTLSConfig(ca.Option{')
replace('transport/vmess/tls.go', '\n\t})\n}', '\n\t})\n\treturn hmflowTLS(result, err, cfg)\n}')
replace('main.go', 'func main() {', '''func main() {
    if os.Getenv("HMFLOW_PARENT_WATCH") == "1" {
        go func() { _, _ = io.Copy(io.Discard, os.Stdin); os.Exit(0) }()
    }''')
# 内部测速只验证认证后的服务端端点，不更新节点业务健康状态。
replace('adapter/adapter.go', 'defaultHistoriesNum = 10', '''defaultHistoriesNum = 10
    hmflowLatencyURL = "http://latency.hmengine-flow.invalid/ping"''')
replace('adapter/adapter.go', 'func (p *Proxy) URLTest(ctx context.Context, url string, expectedStatus utils.IntRanges[uint16]) (t uint16, err error) {', '''func (p *Proxy) URLTest(ctx context.Context, url string, expectedStatus utils.IntRanges[uint16]) (t uint16, err error) {
    if url == hmflowLatencyURL { return p.hmflowLatency(ctx) }''')
replace('adapter/adapter.go', '// URLTest get the delay for the specified URL', '''// hmflowLatency discards warm-up timing and measures a fresh authenticated substream.
func (p *Proxy) hmflowLatency(ctx context.Context) (uint16, error) {
    ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
    defer cancel()
    addr, err := urlToMetadata(hmflowLatencyURL)
    if err != nil { return 0, err }
    if _, err = p.hmflowLatencyRequest(ctx, &addr); err != nil {
        return 0, fmt.Errorf("HMFlow: latency warm-up failed: %w", err)
    }
    elapsed, err := p.hmflowLatencyRequest(ctx, &addr)
    if err != nil { return 0, fmt.Errorf("HMFlow: latency measurement failed: %w", err) }
    ms := elapsed / time.Millisecond
    if ms < 1 { ms = 1 }
    return uint16(ms), nil
}

func (p *Proxy) hmflowLatencyRequest(ctx context.Context, addr *C.Metadata) (time.Duration, error) {
    if err := ctx.Err(); err != nil { return 0, err }
    req, err := http.NewRequest(http.MethodHead, hmflowLatencyURL, nil)
    if err != nil { return 0, err }
    req = req.WithContext(ctx)
    req.Close = true
    instance, err := p.DialContext(ctx, addr)
    if err != nil { return 0, err }
    defer instance.Close()
    stop := context.AfterFunc(ctx, func() { _ = instance.Close() })
    defer stop()
    if err := ctx.Err(); err != nil { return 0, err }
    transport := &http.Transport{
        DisableKeepAlives: true,
        DialContext: func(context.Context, string, string) (net.Conn, error) { return instance, nil },
    }
    client := &http.Client{
        Transport: transport,
        CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
    }
    defer client.CloseIdleConnections()
    // TCP/TLS and substream establishment finish before the measured request.
    start := time.Now()
    resp, err := client.Do(req)
    elapsed := time.Since(start)
    if err != nil { return 0, err }
    defer resp.Body.Close()
    if err := ctx.Err(); err != nil { return 0, err }
    if resp.StatusCode != http.StatusNoContent || resp.Header.Get("X-HMengine-Flow-Probe") != "1" {
        return 0, fmt.Errorf("HMFlow: latency endpoint unavailable (HTTP %d)", resp.StatusCode)
    }
    return elapsed, nil
}

// URLTest get the delay for the specified URL''')
with (root / 'transport/vmess/hmflow_tls.go').open('w', encoding='utf-8', newline='\n') as output:
    output.write((pathlib.Path(__file__).parent / 'hmflow_tls.go').read_text(encoding='utf-8'))

# 单个 DNS 客户端内部依次尝试两种传输，保留原 DNS 出站路径。
replace('dns/client.go', '\tschema string\n}', '\tschema string\n\thmflowMode string\n}')
replace('dns/client.go', '\t\tschema: "udp",', '\t\tschema: "udp",\n\t\thmflowMode: params["hmflow-dns"],')
replace('dns/client.go', 'func (c *client) ExchangeContext(ctx context.Context, m *D.Msg) (*D.Msg, error) {', '''func (c *client) ExchangeContext(ctx context.Context, m *D.Msg) (*D.Msg, error) {
    if c.hmflowMode != "" {
        return hmflowDNSExchange(ctx, m, c.hmflowMode, net.JoinHostPort(c.host, c.port), c.dialer.DialContext)
    }''')
with (root / 'dns/hmflow_dns.go').open('w', encoding='utf-8', newline='\n') as output:
    output.write((pathlib.Path(__file__).parent / 'hmflow_dns.go').read_text(encoding='utf-8'))

# 原生认证心跳及固定格式的连接失败事件，与目标网站/测速端点独立。
replace('transport/anytls/client.go', '\tb := buf.NewPacket()', '\tstop := context.AfterFunc(ctx, func() { _ = conn.Close() })\n\tdefer stop()\n\n\tb := buf.NewPacket()')
with (root / 'transport/anytls/hmflow_health.go').open('w', encoding='utf-8', newline='\n') as output:
    output.write((pathlib.Path(__file__).parent / 'hmflow_health.go').read_text(encoding='utf-8'))
replace('adapter/outbound/anytls.go', '\t"context"', '\t"context"\n\t"encoding/json"\n\t"fmt"')
for destination in ['M.ParseSocksaddrHostPort(metadata.String(), metadata.DstPort)', 'uot.RequestDestination(2)']:
    old = 'c, err := t.client.CreateProxy(ctx, ' + destination + ')\n\tif err != nil {\n\t\treturn nil, err'
    new = old.replace('return nil, err', 't.hmflowFailure(ctx)\n\t\treturn nil, err')
    replace('adapter/outbound/anytls.go', old, new)
replace('adapter/outbound/anytls.go', '// SupportUOT implements', '''func (t *AnyTLS) HMFlowHealth(ctx context.Context) error { return t.client.HMFlowHealth(ctx) }

func (t *AnyTLS) hmflowFailure(ctx context.Context) {
    if errors.Is(ctx.Err(), context.Canceled) { return }
    name, _ := json.Marshal(t.Name())
    fmt.Printf("HMFLOW_LINK_FAILURE %s\\n", name)
}

// SupportUOT implements''')
# Parsed outbound adapters retain their cleanup wrapper while probing the underlying AnyTLS client.
replace('adapter/outbound/base.go', 'func NewAutoCloseProxyAdapter(', """// HMFlowCheckHealth probes the AnyTLS adapter hidden behind the cleanup wrapper.
func HMFlowCheckHealth(ctx context.Context, adapter C.ProxyAdapter) (bool, error) {
    defer runtime.KeepAlive(adapter)
    if wrapper, ok := adapter.(*autoCloseProxyAdapter); ok {
        adapter = wrapper.ProxyAdapter
    }
    target, ok := adapter.(*AnyTLS)
    if !ok {
        return false, nil
    }
    return true, target.HMFlowHealth(ctx)
}

func NewAutoCloseProxyAdapter(""")
replace('hub/route/proxies.go', '"github.com/metacubex/mihomo/adapter/outboundgroup"', '"github.com/metacubex/mihomo/adapter/outbound"\n\t"github.com/metacubex/mihomo/adapter/outboundgroup"')
replace('hub/route/proxies.go', '\t\tr.Get("/delay", getProxyDelay)', '\t\tr.Get("/delay", getProxyDelay)\n\t\tr.Get("/hmflow-health", getHMFlowHealth)')
replace('hub/route/proxies.go', 'func getProxyDelay(', '''func getHMFlowHealth(w http.ResponseWriter, r *http.Request) {
    proxy := r.Context().Value(CtxKeyProxy).(C.Proxy)
    supported, err := outbound.HMFlowCheckHealth(r.Context(), proxy.Adapter())
    if !supported { render.Status(r, http.StatusBadRequest); render.JSON(w,r,ErrBadRequest); return }
    render.JSON(w, r, render.M{"ok":err == nil})
}

func getProxyDelay(''')
