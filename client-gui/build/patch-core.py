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
replace('adapter/adapter.go', '\tdefer func() {\n\t\talive := err == nil', '''\tdefer func() {
        if url == hmflowLatencyURL { return }
\t\talive := err == nil''')
replace('adapter/adapter.go', '\t_ = resp.Body.Close()\n\n\tif unifiedDelay {', '''\t_ = resp.Body.Close()

    if url == hmflowLatencyURL {
        if resp.StatusCode != http.StatusNoContent || resp.Header.Get("X-HMengine-Flow-Probe") != "1" {
            return 0, fmt.Errorf("HMFlow: latency endpoint unavailable (HTTP %d)", resp.StatusCode)
        }
        t = uint16(time.Since(start) / time.Millisecond)
        if t == 0 { t = 1 }
        return
    }

\tif unifiedDelay {''')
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
