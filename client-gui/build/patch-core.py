#!/usr/bin/env python3
"""为 AnyTLS 添加独立证书根、SPKI 固定和最低 TLS 版本配置。"""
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
with (root / 'transport/vmess/hmflow_tls.go').open('w', encoding='utf-8', newline='\n') as output:
    output.write((pathlib.Path(__file__).parent / 'hmflow_tls.go').read_text(encoding='utf-8'))
