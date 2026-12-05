# 配置由启动脚本输入已验证的用户列表和填充策略；秘密不经命令行传递。
(if env.FLOW_TCP_CONGESTION == "bbr" then {tcp_congestion_control: "bbr"} else {} end) as $tcp |
{
  log: {level: env.FLOW_LOG_LEVEL, timestamp: true},
  dns: {
    servers: [{type: "tcp", tag: "dns-tcp", server: env.FLOW_DNS_SERVER,
               server_port: (env.FLOW_DNS_PORT | tonumber)}],
    final: "dns-tcp",
    strategy: "prefer_ipv4"
  },
  inbounds: [{
    type: "anytls", tag: "anytls-in", listen: env.FLOW_LISTEN,
    listen_port: (env.FLOW_PORT | tonumber), users: $users[0],
    latency_probe: (env.FLOW_LATENCY_ENABLED == "true"),
    tls: {enabled: true, min_version: env.FLOW_TLS_MIN_VERSION,
          alpn: ["http/1.1"],
          certificate_path: env.FLOW_TLS_CERT, key_path: env.FLOW_TLS_KEY}
  } + $tcp + (if env.FLOW_FALLBACK_ENABLED == "true" then
         {s3_fallback: {enabled: true, host_id: env.FLOW_FALLBACK_HOST_ID}} else {} end)
    + (if ($padding[0] | length) > 0 then {padding_scheme: $padding[0]} else {} end)],
  outbounds: [{type: "direct", tag: "direct", connect_timeout: env.FLOW_CONNECT_TIMEOUT} + $tcp],
  route: {
    default_domain_resolver: "dns-tcp",
    rules: ((if env.FLOW_UDP_ENABLED == "false" then [{network: "udp", action: "reject"}] else [] end) + [
      {action: "resolve", server: "dns-tcp", strategy: "prefer_ipv4"},
      {ip_is_private: true, action: "reject"},
      {ip_cidr: ["0.0.0.0/8", "100.64.0.0/10", "224.0.0.0/4", "240.0.0.0/4", "::/128", "ff00::/8"], action: "reject"}
    ]),
    final: "direct"
  }
}
