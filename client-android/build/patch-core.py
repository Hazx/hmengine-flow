#!/usr/bin/env python3
"""添加 AnyTLS 证书信任、最低 TLS、内部测速隔离、DNS 策略与导入 TUN 接入。"""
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
    HMIPv4Only bool `proxy:"hmflow-ipv4-only,omitempty"`
    HMRootPEM string `proxy:"hmflow-root-pem,omitempty"`
    HMSPKI string `proxy:"hmflow-spki,omitempty"`
    HMMinTLS bool `proxy:"hmflow-min-tls,omitempty"`''')
replace('adapter/outbound/anytls.go', 'tlsConfig := &vmess.TLSConfig{', '''tlsConfig := &vmess.TLSConfig{
    HMRootPEM: option.HMRootPEM,
    HMSPKI: option.HMSPKI,
    HMMinTLS: option.HMMinTLS,''')
replace('adapter/outbound/anytls.go', 'c, err := t.client.CreateProxy(ctx, M.ParseSocksaddrHostPort(metadata.String(), metadata.DstPort))',
        '''destination, err := t.hmflowTCPDestination(ctx, metadata)
    if err != nil { return nil, err }
    c, err := t.client.CreateProxy(ctx, destination)''')
replace('adapter/outbound/anytls.go', 'return NewPacketConn(N.NewThreadSafePacketConn(uot.NewLazyConn(c, uot.Request{Destination: destination})), t), nil',
        '''var packets net.PacketConn = N.NewThreadSafePacketConn(uot.NewLazyConn(c, uot.Request{Destination: destination}))
    if t.option.HMIPv4Only { packets = hmflowIPv4PacketConn{packets} }
    return NewPacketConn(packets, t), nil''')
(root / 'adapter/outbound/hmflow_ipv4.go').write_bytes((pathlib.Path(__file__).parent / 'hmflow_ipv4.go').read_bytes())

# 业务 DNS 的地址族限制不影响线路和上游代理的引导解析。
replace('dns/resolver.go', 'ProxyServerPolicy    []Policy', 'ProxyServerPolicy    []Policy\n\tHMFlowBootstrapIPv6 bool')
replace('dns/resolver.go', 'rs.ProxyResolver = &Resolver{\n\t\t\tipv6:        config.IPv6,',
        'rs.ProxyResolver = &Resolver{\n\t\t\tipv6:        config.HMFlowBootstrapIPv6,')
replace('hub/executor/executor.go', 'ProxyServerPolicy:    c.ProxyServerPolicy,',
        'ProxyServerPolicy:    c.ProxyServerPolicy,\n\t\tHMFlowBootstrapIPv6: generalIPv6,')
replace('dns/middleware.go', 'return compose(middlewares, withResolver(resolver, mapper.ipv6))', '''next := compose(middlewares, withResolver(resolver, mapper.ipv6))
    if mapper.ipv6 { return next }
    return func(ctx *icontext.DNSContext, r *D.Msg) (*D.Msg, error) {
        if r.Question[0].Qtype == D.TypeAAAA { return handleMsgWithEmptyAnswer(r), nil }
        return next(ctx, r)
    }''')
replace('transport/vmess/tls.go', 'type TLSConfig struct {', '''type TLSConfig struct {
    HMRootPEM string
    HMSPKI string
    HMMinTLS bool''')
replace('transport/vmess/tls.go', 'return ca.GetTLSConfig(ca.Option{', 'result, err := ca.GetTLSConfig(ca.Option{')
replace('transport/vmess/tls.go', '\n\t})\n}', '\n\t})\n\treturn hmflowTLS(result, err, cfg)\n}')
# 内部测速只验证认证后的服务端端点，不更新节点业务健康状态。
replace('adapter/adapter.go', 'defaultHistoriesNum = 10', '''defaultHistoriesNum = 10
    hmflowLatencyURL = "http://latency.hmengine-flow.invalid/ping"''')
replace('adapter/adapter.go', 'func (p *Proxy) URLTest(ctx context.Context, url string, expectedStatus utils.IntRanges[uint16]) (t uint16, err error) {', '''func (p *Proxy) URLTest(ctx context.Context, url string, expectedStatus utils.IntRanges[uint16]) (t uint16, err error) {
    if url == hmflowLatencyURL { return p.hmflowLatency(ctx) }''')
(root / 'adapter/hmflow_latency.go').write_bytes((pathlib.Path(__file__).parent / 'hmflow_latency.go').read_bytes())

# 仅向主动测速的调用方报告会话来源与外层地址族所需的地址类型。
replace('transport/anytls/session/client.go', 'func (c *Client) CreateStream(ctx context.Context)', '''type hmflowSessionObserverKey struct{}

func WithHMFlowSessionObserver(ctx context.Context, observe func(bool, net.Addr)) context.Context {
    return context.WithValue(ctx, hmflowSessionObserverKey{}, observe)
}

func (c *Client) CreateStream(ctx context.Context)''')
replace('transport/anytls/session/client.go', 'if session == nil {\n\t\tsession, err = c.createSession(ctx)', '''reused := session != nil
    if session == nil {
        session, err = c.createSession(ctx)''')
replace('transport/anytls/session/client.go', '\n\tstream.dieHook = func()', '''
    if observe, ok := ctx.Value(hmflowSessionObserverKey{}).(func(bool, net.Addr)); ok {
        observe(reused, session.conn.RemoteAddr())
    }
    stream.dieHook = func()''')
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

# 标记拨号、TLS 和认证写入阶段，保留原始错误链供核心内部分类。
replace('transport/anytls/client.go', '''conn, err := c.dialer.DialContext(ctx, N.NetworkTCP, c.server)
	if err != nil {
		return nil, err
	}''', '''conn, err := c.dialer.DialContext(ctx, N.NetworkTCP, c.server)
	if err != nil {
		return nil, hmflowHealthError{"dial", err}
	}''')
replace('transport/anytls/client.go', '''tlsConn, err := vmess.StreamTLSConn(ctx, conn, c.tlsConfig)
	if err != nil {
		conn.Close()
		return nil, err
	}''', '''tlsConn, err := vmess.StreamTLSConn(ctx, conn, c.tlsConfig)
	if err != nil {
		conn.Close()
		return nil, hmflowHealthError{"tls", err}
	}''')
replace('transport/anytls/client.go', '''_, err = b.WriteTo(tlsConn)
	if err != nil {
		tlsConn.Close()
		return nil, err
	}''', '''_, err = b.WriteTo(tlsConn)
	if err != nil {
		tlsConn.Close()
		return nil, hmflowHealthError{"heartbeat", err}
	}''')

# 原生认证心跳及固定格式的连接失败事件，与目标网站/测速端点独立。
replace('transport/anytls/client.go', '\tb := buf.NewPacket()', '\tstop := context.AfterFunc(ctx, func() { _ = conn.Close() })\n\tdefer stop()\n\n\tb := buf.NewPacket()')
with (root / 'transport/anytls/hmflow_health.go').open('w', encoding='utf-8', newline='\n') as output:
    output.write((pathlib.Path(__file__).parent / 'hmflow_health.go').read_text(encoding='utf-8'))
replace('adapter/outbound/anytls.go', '\t"context"', '\t"context"\n\t"encoding/json"\n\t"fmt"')
for destination in ['destination', 'uot.RequestDestination(2)']:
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

# 应用名单和路由由 VpnService 管理，导入的 TUN 不访问系统包管理数据库。
replace('listener/sing_tun/server_android.go', 'func (l *Listener) buildAndroidRules(tunOptions *tun.Options) error {', 'func (l *Listener) buildAndroidRules(tunOptions *tun.Options) error {\n    if l.options.FileDescriptor > 0 && !l.options.AutoRoute { return nil }')

def write(file, data):
    with (root / file).open('w', encoding='utf-8', newline='\n') as output:
        output.write(data)

# 在实际接管 TUN 的位置复制 fd；早期失败不接管，后续失败由 listener.Close 释放。
replace('listener/sing_tun/server.go', 'tunIf, err := tunNew(tunOptions)', 'tunIf, err := hmflowTunNew(tunOptions)')
write('listener/sing_tun/hmflow_fd_android.go', '//go:build android\n\npackage sing_tun\n\nimport (\n    "golang.org/x/sys/unix"\n    tun "github.com/metacubex/sing-tun"\n)\n\nfunc hmflowTunNew(options tun.Options) (tun.Tun, error) {\n    duplicate := 0\n    if options.FileDescriptor > 0 {\n        var err error\n        duplicate, err = unix.FcntlInt(uintptr(options.FileDescriptor), unix.F_DUPFD_CLOEXEC, 3)\n        if err != nil { return nil, err }\n        options.FileDescriptor = duplicate\n    }\n    device, err := tunNew(options)\n    if err != nil && duplicate > 0 { _ = unix.Close(duplicate) }\n    return device, err\n}\n')
write('listener/sing_tun/hmflow_fd_notandroid.go', '//go:build !android\n\npackage sing_tun\n\nimport tun "github.com/metacubex/sing-tun"\n\nfunc hmflowTunNew(options tun.Options) (tun.Tun, error) { return tunNew(options) }\n')
