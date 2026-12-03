# 密码以独立 JSON 文件读入，不放入命令行参数。
(if env.FLOW_TCP_CONGESTION == "bbr" then {tcp_congestion_control: "bbr"} else {} end) as $tcp |
($local_password[0]) as $local |
(if env.FLOW_LOCAL_USERNAME != "" then
  [{username: env.FLOW_LOCAL_USERNAME, password: $local}]
 else [] end) as $users |
{
  log: {level: env.FLOW_LOG_LEVEL, timestamp: true},
  dns: {
    servers: [{type: "tcp", tag: "bootstrap-dns", server: env.FLOW_DNS_SERVER,
               server_port: (env.FLOW_DNS_PORT | tonumber)}],
    final: "bootstrap-dns", strategy: "prefer_ipv4"
  },
  inbounds: [
    {type: "http", tag: "http-in", listen: env.FLOW_LISTEN,
     listen_port: (env.FLOW_HTTP_PORT | tonumber), users: $users},
    {type: "socks", tag: "socks-in", listen: env.FLOW_LISTEN,
     listen_port: (env.FLOW_SOCKS_PORT | tonumber), users: $users}
  ],
  outbounds: ([{
    type: "anytls", tag: "anytls-out", server: env.FLOW_SERVER,
    server_port: (env.FLOW_SERVER_PORT | tonumber), password: $password[0],
    tls: ({enabled: true, server_name: env.FLOW_TLS_SERVER_NAME,
           min_version: env.FLOW_TLS_MIN_VERSION, alpn: ["http/1.1"]}
      + (if env.FLOW_TLS_TRUST == "certificate" then
           {certificate_path: env.FLOW_TLS_CERT_FILE}
         elif env.FLOW_TLS_TRUST == "pin" then
           {certificate_public_key_sha256: [env.FLOW_TLS_PUBLIC_KEY_SHA256]}
         else {} end))
  } + (if env.FLOW_UPSTREAM_HTTP_SERVER != "" then {detour: "upstream-http"}
       else ({domain_resolver: "bootstrap-dns", connect_timeout: env.FLOW_CONNECT_TIMEOUT} + $tcp) end)]
    + (if env.FLOW_UPSTREAM_HTTP_SERVER != "" then [{
         type: "http", tag: "upstream-http", server: env.FLOW_UPSTREAM_HTTP_SERVER,
         server_port: (env.FLOW_UPSTREAM_HTTP_PORT | tonumber),
         username: env.FLOW_UPSTREAM_HTTP_USERNAME, password: $upstream_password[0],
         domain_resolver: "bootstrap-dns", connect_timeout: env.FLOW_CONNECT_TIMEOUT
       } + $tcp] else [] end)),
  route: {
    default_domain_resolver: "bootstrap-dns",
    rules: (if env.FLOW_UDP_ENABLED == "false" then [{network: "udp", action: "reject"}] else [] end),
    final: "anytls-out"
  }
}
