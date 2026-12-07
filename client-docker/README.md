# HMengine-Flow Docker 客户端

本目录提供 HMengine-Flow 的 Docker 客户端，使用 sing-box 提供 HTTP 和 SOCKS5 接入，通过 TCP + TLS 连接 AnyTLS 服务端。

[返回项目介绍](../README.md) · [服务端说明](../server-docker/README.md)

以下构建与验证命令均在本目录（`client-docker/`）执行。

客户端提供源码编译、镜像打包和环境变量配置，支持上游 HTTP CONNECT 代理及 UDP over TCP。

对应镜像及版本：

- 客户端：`hazx/hmengine-flow:client-1.2-r0`

# 组件版本

- sing-box：`1.14.8`，源码提交 `b5576563db0e9cd475f2140d40c269e99dab0085`，附加 HMengine-Flow TCP 拥塞控制及 HTTP 连接生命周期补丁
- HTTP 协议源码：sing `v0.9.7-0.20261206004712-46da6330808e`，在独立副本中修正普通 HTTP 请求完成后的连接收尾
- Go 编译工具链：`1.27.4`，官方 Linux 发行包按 SHA-256 校验
- 编译环境和最终运行环境基础镜像：`ubuntu:resolute-20261123`
- APT 源：清华大学镜像站，amd64 使用 `ubuntu`，arm64 使用 `ubuntu-ports`

上游来源：[sing-box](https://github.com/SagerNet/sing-box/releases/tag/v1.14.8)、[Go](https://go.dev/dl/)。具体锁定值见 `build/IDR-buildvar-sh`。APT 软件包由 resolute 仓库解析安装，未锁定仓库快照，不承诺每次构建的字节级一致性。

# 使用镜像

镜像构建完成后，可从本地镜像或导出的镜像包启动。两个 CPU 架构各自在相应 Docker 引擎上制作，使用相同 tag；导出文件带架构后缀。

## 内部路径映射参考

- 可信服务端证书：可只读挂载到 `/flow_client/certs/server.pem`
- 自动生成的运行配置：`/flow_client/run/config.json`，目录权限 `0700`、文件权限 `0600`，每次启动重新生成，无需持久化
- 核心进程记录：`/flow_client/run/client.pid`，文件权限 `0600`，启动时写入，供健康检查使用，无需持久化
- 内核及运行脚本：`/flow_client/bin/`
- 组件版本：`/flow_client/components.json`

*容器以 root 权限运行。客户端只需服务端公开证书或公钥指纹，不需要服务端私钥。生成配置中包含密码，不应公开或提交到代码库。*

## 内部端口映射参考

- `2079/TCP`：HTTP 协议端口。
- `2080/TCP`：SOCKS5 协议端口。
- 普通 SOCKS5 UDP ASSOCIATE 的本地 UDP 中继端口动态分配，并非固定 `2080/UDP`，详见 [UDP over TCP](#udp-over-tcp)。

## 创建容器示例

默认模式需要准备服务端的证书、AnyTLS 密码及证书中的服务端名称。从可信管理通道取得证书，保存到 `/path/to/hmengine-flow/client/server.pem`；`FLOW_TLS_SERVER_NAME` 填写 `identity.json` 中的 `server_name`，详见[服务端连接约定](../server-docker/README.md#客户端连接约定)。

```shell
docker run -d \
    --name hmengine-flow-client \
    --restart unless-stopped \
    --network host \
    -v /path/to/hmengine-flow/server.pem:/flow_client/certs/server.pem:ro \
    -e FLOW_SERVER=服务器IP \
    -e FLOW_SERVER_PORT=8443 \
    -e FLOW_PASSWORD=你的密码 \
    -e FLOW_TLS_SERVER_NAME=证书中的server_name \
    -e FLOW_TLS_CERT_FILE=/flow_client/certs/server.pem \
    -e FLOW_LISTEN=127.0.0.1 \
    hazx/hmengine-flow:client-1.2-r0
```

示例使用 Linux host 网络，无需设置 `-p`，应用可直接访问协商出的 UDP 中继端口。`FLOW_LISTEN=127.0.0.1` 仅允许宿主机本地访问；局域网访问时改为 `0.0.0.0` 或指定网卡地址，并配置本地认证和防火墙规则。

仅使用 HTTP、SOCKS5 TCP 或支持 UoT 的调用端时，可改为 bridge 网络：去掉 `--network host`、设置 `FLOW_LISTEN=0.0.0.0`，增加以下映射：

```shell
-p 2079:2079/tcp \
-p 2080:2080/tcp
```

普通 SOCKS5 UDP 中继需要访问动态分配的端口，单独增加 `2080/UDP` 映射不能解决 bridge 模式的中继访问问题。同机其他容器可使用 `--network container:hmengine-flow-client` 共享网络命名空间，访问 `127.0.0.1:2079` 和 `127.0.0.1:2080`。

## 应用使用示例

```shell
curl --proxy http://127.0.0.1:2079 https://example.com/
curl --proxy socks5h://127.0.0.1:2080 https://example.com/
```

`socks5h` 将目标域名交给代理处理；HTTP 代理同样将目标域名交给服务端解析。应用若自行解析域名，其 DNS 行为由应用决定。

普通 HTTP 请求完成后，短连接正常释放；长连接可继续复用，调用端正常断开时结束该连接。半截请求、认证失败及转发失败仍记录错误。

启用本地认证时，在容器参数中增加 `-e FLOW_LOCAL_USERNAME=local -e FLOW_LOCAL_PASSWORD=你的本地代理密码`，两个入口同时生效。例如 `curl --proxy-user 'local:你的本地代理密码' --proxy http://127.0.0.1:2079 https://example.com/`。

## 环境变量

以下变量由 HMengine-Flow 启动脚本解析。所有配置在容器启动时读取；修改环境变量须重新创建容器，修改密码文件或证书后须重启客户端。

环境变量 | 功能说明 | 参数值 | 默认值
---|---|---|---
FLOW_SERVER | 服务端地址，必填，不带协议或端口 | IP / 域名 | 无
FLOW_SERVER_PORT | 服务端对外 TCP 端口 | `1`~`65535` | `8443`
FLOW_PASSWORD | AnyTLS 密码，与文件来源二选一 | 非空字符串 | 无
FLOW_PASSWORD_FILE | AnyTLS 密码文件 | 容器内文件路径 | 无
FLOW_LISTEN | 两个入口的监听 IP | IPv4 / IPv6 | `0.0.0.0`
FLOW_HTTP_PORT | HTTP 入口端口 | `1`~`65535` | `2079`
FLOW_SOCKS_PORT | SOCKS5 入口端口，与 HTTP 不同 | `1`~`65535` | `2080`
FLOW_UDP_ENABLED | 接受 UDP 并通过 AnyTLS TCP 隧道转发 | `true` / `false` | `true`
FLOW_TLS_SERVER_NAME | TLS 名称，自签证书使用对应 SAN 名称 | DNS 名称 / IP | `FLOW_SERVER`
FLOW_TLS_TRUST | 服务端身份验证模式 | `certificate` / `system` / `pin` | `certificate`
FLOW_TLS_CERT_FILE | certificate 模式的可信证书或 CA 文件 | PEM 文件路径 | 无
FLOW_TLS_PUBLIC_KEY_SHA256 | pin 模式的 SHA-256 公钥指纹 | Base64 字符串 | 无
FLOW_TLS_MIN_VERSION | 最低 TLS 版本 | `1.2` / `1.3` | `1.3`
FLOW_LOCAL_USERNAME | 两个本地入口共用的用户名 | 不含冒号，最多 255 字节 | 空，关闭认证
FLOW_LOCAL_PASSWORD | 本地代理密码 | 非空文本，最多 255 字节 | 无
FLOW_LOCAL_PASSWORD_FILE | 本地代理密码文件，与上一项二选一 | 文件路径 | 无
FLOW_UPSTREAM_HTTP_SERVER | 上游 HTTP CONNECT 代理地址 | IP / 域名 | 空，直连
FLOW_UPSTREAM_HTTP_PORT | 启用上游代理时必填 | `1`~`65535` | 无
FLOW_UPSTREAM_HTTP_USERNAME | 上游 Basic 认证用户名 | 不含冒号的非空文本 | 空，关闭认证
FLOW_UPSTREAM_HTTP_PASSWORD | 上游 Basic 认证密码 | 非空文本 | 无
FLOW_UPSTREAM_HTTP_PASSWORD_FILE | 上游密码文件，与上一项二选一 | 文件路径 | 无
FLOW_DNS_SERVER | 解析服务端或上游代理自身地址的 TCP DNS | IP 地址 | `223.5.5.5`
FLOW_DNS_PORT | TCP DNS 端口 | `1`~`65535` | `53`
FLOW_CONNECT_TIMEOUT | 建立底层 TCP 连接的超时 | 正整数加 `ms` / `s` / `m` / `h` | `10s`
FLOW_TCP_CONGESTION | TCP 拥塞算法 | `bbr` / `system` | `system`
FLOW_LOG_LEVEL | 日志级别 | `info` / `warn` / `error` | `warn`
TZ | 日志时区 | 系统时区名称 | `Asia/Shanghai`

**Tips:**

- `FLOW_PASSWORD`、`FLOW_PASSWORD_FILE` 必须且只能设置一种；本地代理及上游代理的密码与对应 `_FILE` 来源同样互斥，显式空值不会被当作未设置。密码文件只去掉末尾的一组 LF/CRLF，不接受空密码或 NUL 字节。
- 本地认证和上游 Basic 认证分别要求用户名与密码成对配置，独立于 AnyTLS 密码。
- `certificate` 导入证书并验证证书链、有效期和 TLS 名称；`system` 使用系统 CA。自签证书优先使用 `certificate`。
- `pin` 固定叶证书公钥 SHA-256，按锁定内核的语义替代证书链、有效期和名称校验，与 certificate 模式互斥。TLS 名称仍用于 SNI；指纹须通过可信管理通道取得，不从首次未认证连接自动学习。
- 最低 TLS 版本默认 1.3，ALPN 为 `http/1.1`，加密套件由 Go TLS 协商；不提供接受任意证书的选项。
- AnyTLS 使用内置会话复用及填充协商，与服务端自定义填充策略协商，使用锁定内核的默认会话参数。
- 认证凭据、证书或配置不符合要求时，容器启动失败；可用相同挂载和环境变量将启动命令改成 `check`，只生成并检查配置，不启动服务。

## 客户端默认参数

参数名 | 参数值
---|---
代理协议 | AnyTLS
客户端到服务端传输 | TCP + TLS
HTTP 监听 | `0.0.0.0:2079/TCP`，支持 HTTP 请求及 HTTPS CONNECT
SOCKS5 监听 | `0.0.0.0:2080/TCP`，支持 TCP CONNECT、UDP ASSOCIATE 及 UoT v2
UDP 目标转发 | 默认开启，通过 AnyTLS TCP 隧道承载 UoT；`FLOW_UDP_ENABLED=false` 时拒绝
引导 DNS | `223.5.5.5:53/TCP`，用于解析服务端或上游代理自身的地址
引导 DNS 地址选择 | 优先 IPv4
代理目标域名解析 | 应用传入域名时，交由服务端解析
服务端证书验证 | `certificate`，加载指定的可信证书并验证证书链、有效期及 TLS 名称
最低 TLS 版本 | `1.3`
TLS ALPN | `http/1.1`
本地代理认证 | 默认关闭，HTTP 和 SOCKS5 共用认证配置
上游 HTTP 代理 | 默认关闭，直接连接服务端
TCP 拥塞选择 | `bbr`，使用运行节点提供的实现
容器运行用户 | `root`
日志输出 | stdout / stderr，不在镜像内累计日志文件
健康检查 | 每 30 秒只读核对核心进程及 HTTP、SOCKS5 两个 TCP 监听 socket

上述为未覆盖环境变量时的默认值；创建容器示例将监听地址设为 `127.0.0.1`。

## 经上游 HTTP 代理连接

在创建容器时增加以下参数：

```shell
-e FLOW_UPSTREAM_HTTP_SERVER=代理IP \
-e FLOW_UPSTREAM_HTTP_PORT=3128 \
-e FLOW_UPSTREAM_HTTP_USERNAME=你的代理用户名 \
-e FLOW_UPSTREAM_HTTP_PASSWORD=你的代理密码
```

无需认证时省略最后两项。上游使用 HTTP/1.1 CONNECT，支持无认证和 Basic 认证，需要允许连接服务端对外端口。AnyTLS TLS 握手在隧道内完成，继续验证服务端身份。

服务端域名交给上游代理解析。上游代理自身使用域名时，由配置的 TCP DNS 解析；只能访问代理的网络可填写代理 IP，避免额外 DNS 访问。直连时，服务端域名通过 TCP DNS 解析。构建节点的 `http_proxy` 等变量不会自动作为运行时代理。

## UDP over TCP

应用先连接 `2080/TCP`，通过 SOCKS5 UDP ASSOCIATE 获取客户端动态分配的 UDP 中继地址和端口，再将数据报发送到该端口。客户端使用 UoT v2 封装，经 AnyTLS TCP + TLS 隧道发送到服务端，再由服务端通过 UDP 访问目标，响应按原路径返回。

- 客户端到服务端只需 TCP；服务端仍只开放 AnyTLS TCP 入站端口，需要允许 UDP 出站及返回流量。
- 两端的 `FLOW_UDP_ENABLED` 均须开启；任一端关闭都会拒绝 UDP 转发。
- 普通 UDP ASSOCIATE 在应用到客户端这一段需要 UDP，使用前述 host 网络示例可直接访问动态中继端口。
- 应用到客户端也只能使用 TCP 时，调用端须支持 SOCKS TCP + UoT v2，可通过 `2080/TCP` 提交 UDP 请求。普通 HTTP 代理只承载 TCP，不自动接管应用的原始 UDP socket。
- UDP 使用服务端 DNS 及地址限制，服务端对 UoT 会话的后续数据包目标单独检查。
- UDP 数据仍受 TCP 有序交付和重传等待影响。空闲会话按内核默认超时释放，SOCKS 控制连接关闭时释放对应 UDP 会话。

## 健康检查与连接检查

Docker 健康检查读取核心进程记录和 Linux `/proc`，核对可执行文件、启动参数及其持有的 HTTP、SOCKS5 两个监听 socket 的地址、端口与状态。检查不建立连接，不会因探测产生 HTTP EOF 或未完成的 SOCKS5 协商；任一入口缺失或不属于该核心进程时失败。

健康检查用于确认本地监听状态，不依赖服务端可达性。完整链路检查通过 HTTP 入口访问指定目标，覆盖本地 HTTP 代理、上游 CONNECT、AnyTLS 认证、服务端 TLS 信任及目标访问：

```shell
docker exec hmengine-flow-client /flow_client/bin/client.sh probe
docker exec hmengine-flow-client /flow_client/bin/client.sh probe https://你的检测网站/
```

默认发送 HEAD 到 `https://example.com/`，不跟随重定向。代理认证、连接错误或 5xx 状态导致检查失败。容器命令 `check` 只生成并校验配置；`version` 输出内核版本。

只检查客户端到 HMengine-Flow 服务端的链路时，可使用已认证隧道内的专用端点，服务端须包含此功能并开启 `FLOW_LATENCY_ENABLED`：

```shell
docker exec hmengine-flow-client /flow_client/bin/client.sh probe http://latency.hmengine-flow.invalid/ping
```

该端点直接在服务端进程内返回，不经服务端 DNS 或外部出站，也不需要映射新端口。可在应用所在机器经 HTTP 或 SOCKS5 入口检查响应，`curl` 由应用机器提供：

```shell
curl --head --proxy http://127.0.0.1:2079 http://latency.hmengine-flow.invalid/ping
curl --head --proxy socks5h://127.0.0.1:2080 http://latency.hmengine-flow.invalid/ping
```

正常响应为 `204`，并包含 `X-HMengine-Flow-Probe: 1`。本地启用认证时增加 `--proxy-user '本地用户名:本地密码'`。该地址是 AnyTLS 隧道内的保留目的地，不能通过直接访问服务端公网 HTTP/HTTPS 地址调用；健康检查仍为原有被动监听检查。

## BBRv3 拥塞控制

`FLOW_TCP_CONGESTION` 默认 `system`，不为 TCP socket 设置拥塞算法，沿用容器所在网络命名空间的系统默认值。需要显式选择 bbr 时增加 `-e FLOW_TCP_CONGESTION=bbr`，程序会设置并回查算法；默认创建容器示例无需节点提供 bbr。

作用于直连服务端的底层 TCP，或启用上游 HTTP CONNECT 时连接上游代理的底层 TCP；本地 HTTP/SOCKS 入口和引导 DNS 使用系统默认。

Google BBRv3 在 Linux 中的注册名仍为 `bbr`。宿主机实际加载的实现决定其版本，仅看到 `bbr` 名称或较新的内核版本号，不能证明运行的是 v3。项目选择已有实现，不安装内核或模块、不写 sysctl、不修改宿主机路由与队列。最低 TLS、认证、填充及 AnyTLS 通信格式保持一致。

显式选择 `bbr` 时，启动配置检查使用临时 TCP socket 验证算法可用性和权限，不建立外部连接；实际拨号及监听设置后回查，并在连接建立和接受时再次检查。算法不可用、无权限或实际值不一致时失败，不自动切换为其他算法。`system` 模式不执行这些算法选择操作。

### 宿主机配合

1. **运行真正提供 BBRv3 的内核。** 根据内核构建来源、补丁及模块版本确认实现，模块形式须在容器启动前可用。`uname -r` 和可用算法列表只能辅助检查，不能单独鉴定 BBRv3。
2. **允许容器选择 bbr。** 容器所处网络命名空间的 `tcp_available_congestion_control` 应包含 `bbr`，权限策略应允许本进程选择它。普通容器可使用允许列表内的算法；root 身份不等于自动具有 `CAP_NET_ADMIN`。优先由宿主机管理相应命名空间的允许列表，不需要授予容器加载内核模块的权限。
3. **配置并检查实际出口 pacing。** 推荐实际出口使用 `fq`，多队列网卡检查 `mq` 下的各个叶子队列；经过隧道时同时检查实际承载流量的出口。宿主机配置管理可使用 `net.core.default_qdisc=fq` 作为新建队列的默认值，但它不自动替换现有网卡队列；veth 显示 `noqueue` 也不能说明物理出口如何排队。现代内核具备内部 TCP pacing，fq 并非硬性启动条件，高负载场景仍值得优先配置并测量效果。
4. **保留窗口自动调优。** 使用 TCP 接收缓冲区自动调优，依据“带宽 × RTT”检查 `tcp_rmem`、`tcp_wmem` 等上限是否限制窗口。同步检查内存、CPU 配额、网卡和虚拟化瓶颈，不套用统一的超大缓冲区参数，不因启用 BBR 就关闭常规卸载能力。
5. **按网络条件决定 ECN。** 普通公网不盲目套用仅适用于已确认 DCTCP/L4S 环境的 `ecn_low` 路由标记。BBR 不依赖开启这种标记才能工作。

以下检查在宿主机执行，`eth0` 替换成实际出口网卡：

```shell
uname -r
sysctl net.ipv4.tcp_available_congestion_control net.ipv4.tcp_allowed_congestion_control
sysctl net.core.default_qdisc net.ipv4.tcp_moderate_rcvbuf
tc -s qdisc show dev eth0
```

检查容器命名空间看到的算法及允许列表：

```shell
docker exec hmengine-flow-client cat /proc/sys/net/ipv4/tcp_available_congestion_control
docker exec hmengine-flow-client cat /proc/sys/net/ipv4/tcp_allowed_congestion_control
```

host 网络模式可在宿主机用 `ss -tin` 检查实际连接；bridge 模式可从宿主机进入容器的网络命名空间检查：

```shell
nsenter -t "$(docker inspect -f '{{.State.Pid}}' hmengine-flow-client)" -n ss -tin
```

应结合实际连接的 `bbr`、pacing、RTT、重传及吞吐判断运行效果。应用显式选择 bbr 时无需把宿主机所有程序的默认算法一并改为 bbr；需要其他程序也使用时，由宿主机配置管理单独决定。

拥塞控制作用于发送方向：服务端主要影响下载方向，客户端主要影响上传方向。经上游 HTTP CONNECT 代理时，两段 TCP 分别受各自发送端控制，本程序不能替中间代理选择其算法。UDP over TCP 受益于承载它的 TCP 算法，服务端到 UDP 目标的一段仍为 UDP。效果依赖线路，应对比有效吞吐、RTT、重传和业务延迟，不以算法名称承诺固定提升。

参考：[Google BBRv3](https://github.com/google/bbr/blob/v3/README.md)、[BBR pacing 与 fq](https://github.com/google/bbr/blob/master/Documentation/bbr-quick-start.md)、[Linux TCP socket 接口](https://man7.org/linux/man-pages/man7/tcp.7.html)。

# 编译与打包

*需要 root 权限的 Linux 打包节点、支持 BuildKit 的 Linux Docker 引擎、gzip 和互联网连接。构建入口制作 Docker 引擎当前架构的镜像，支持 amd64、arm64。*

## 编译并打包

编译使用容器内安装的 Go 工具链，打包节点不需要安装 Go。所有 Docker 阶段均以 `ubuntu:resolute-20261123` 为基础镜像。

```shell
bash build.sh
```

默认编译并行度为 2，也可指定：

```shell
bash build.sh 8
```

构建完成后将输出至 `output/` 目录，文件名为 `hmengine-flow-client-1.2-r0-<架构>.tar.gz`。成品镜像保留在本地 Docker 引擎。

## 构建代理

`build.sh` 读取打包进程已导出的代理环境变量，支持小写和大写形式；小写优先，包括显式空值。

```shell
export http_proxy=http://proxy.example.com:8080
export https_proxy="$http_proxy"
export no_proxy=localhost,127.0.0.1
bash build.sh 8
```

- 未设置 HTTPS 代理变量时，沿用 HTTP 代理值。
- 通过 `sudo` 切换为 root 时，要确保代理变量仍存在于实际执行 `build.sh` 的环境中；脚本不会读取桌面系统代理或修改节点代理设置。
- 代理通过 Docker 预定义构建参数传入，用于 APT、Go 工具链下载、Git 源码和 Go 模块获取，不写入项目文件或最终镜像 `ENV`，也不会自动作为客户端运行时的上游代理。
- 基础镜像拉取由 Docker daemon / BuildKit 自身完成，需单独配置其代理。构建参数中的 `127.0.0.1` 指构建容器自身，使用本机代理时应提供构建网络可访问的代理地址。

## 编译参数

内核从固定 tag 获取源码，验证对应 Git 提交，检查并应用 `build/patches/tcp-congestion.patch`，再加入 `build/src/hmflowtcp/` 中的拥塞控制及回查源码。HTTP 入口从已校验的锁定 sing 模块复制协议源码至 `common/hmflowhttp/`，应用 `build/patches/http-lifecycle.patch` 后使用该副本；不修改 Go 模块缓存，也不替换其他入口的协议实现。

Go 官方工具链包验证固定 SHA-256，模块使用 `GOPROXY=https://proxy.golang.org,direct` 和 `GOSUMDB=sum.golang.org`，不使用 `latest` 获取内核或工具链。构建节点不需要具备 BBR 支持，运行节点需要满足所选算法的要求。

以下为镜像内的核心编译参数，不附加 QUIC、TUN 或管理 API 构建标签：

```shell
CGO_ENABLED=0 GOTOOLCHAIN=local \
go build -mod=readonly -p "${BUILD_JOBS:-2}" -trimpath -buildvcs=false \
    -ldflags "-s -w -buildid= -checklinkname=0 -X github.com/sagernet/sing-box/constant.Version=1.14.8" \
    -o /out/sing-box ./cmd/sing-box
```

本地健康检查及连接检查工具 `flow-check` 使用 Go 标准库单独编译。补丁、附加源码和构建脚本随项目提供，组件清单标明已修改上游。

项目版本由维护者指定，不自动递增。编译并行度仅影响构建；与容器运行参数无关。

## 最终镜像精简

- 编译和运行使用独立阶段，最终阶段只复制内核、检查工具、运行脚本、配置模板、组件信息及许可证材料。
- 运行阶段只安装 Bash、jq、CA 证书及时区数据及其必要依赖。
- APT 使用 `--no-install-recommends`，在安装所在层清理 `.deb` 包、下载缓存、软件包索引及安装日志。
- 运行环境初始化脚本通过 BuildKit 临时只读挂载使用，不写入镜像层。
- 源码、Git、Go 工具链、模块和编译缓存不复制到最终镜像。
- `.dockerignore` 限定构建输入，排除 `.git`、测试、镜像导出包等无关材料。

构建后检查实际体积和文件：

```shell
docker image inspect hazx/hmengine-flow:client-1.2-r0 --format '{{.Size}}'
docker history hazx/hmengine-flow:client-1.2-r0
docker run --rm --entrypoint bash hazx/hmengine-flow:client-1.2-r0 -c \
    'du -sh /flow_client /var/lib/apt/lists /var/cache/apt/archives; command -v go git gcc || true'
```

<a name="测试"></a>

## 文件逻辑验证

Linux / WSL 中安装 Python 3、Bash、jq、OpenSSL 后，可执行：

```shell
python3 tests/test_client.py
```

测试覆盖默认端口、密码文件和特殊字符、认证互斥、TLS 模式、上游代理、IPv6、UDP 开关、system 默认值及显式 BBR 模式、错误信息脱敏、配置权限及镜像导出失败处理。测试使用内核和 Docker 替身，检查配置生成及脚本逻辑。

如已有通过本项目构建流程制作的带补丁 sing-box，可额外执行真实内核配置检查，其中显式 bbr 用例要求节点能选择 bbr：

```shell
python3 tests/test_client.py --core /path/to/sing-box
```

## 部署检查

真实内核联调需要锁定的干净源码、Go 工具链及模块缓存或网络访问：

```shell
git clone --depth 1 --branch v1.14.8 https://github.com/SagerNet/sing-box.git /tmp/sing-box-tests
GOMAXPROCS=2 python3 tests/check_client.py --source /tmp/sing-box-tests
```

脚本在临时副本应用服务端补丁，检查真实 HTTP、HTTPS CONNECT、SOCKS5、本地认证、证书及公钥信任、TCP DNS、上游 CONNECT 无认证和 Basic 认证、UDP 往返及后续目标限制。UDP 目标经测试路由映射至本地回显服务，不依赖外部 UDP 服务。脚本不修改传入源码、不构建 Docker 镜像。

HTTP 生命周期测试覆盖短连接、301 响应后的正常关闭、同一长连接的多次请求、认证重试失败、初始及后续请求截断、请求体/响应体截断、目标连接失败、关闭回调及请求头大小限制。测试入口应用与构建相同的 HTTP 补丁，并将复制的协议源码与锁定模块归档比对。

健康检查专项覆盖进程及 socket 归属、双入口缺失、错误地址和端口、IPv4/IPv6，以及启用本地认证时连续检查不建立连接。proc 快照检查与真实子进程的 exe、cmdline、fd 结合验证；原生 proc 用例需要内核提供 TCP 表，缺少该能力时明确跳过。

WSL 1 不支持部分 Linux 优化 UDP 读取系统调用，可在测试命令末尾增加 `--portable-udp`，仅在测试中采用普通 PacketConn 读写；该模式不检查优化读取路径，不改变镜像中的内核。可用 `--run 测试名称正则` 运行指定测试。

BBR 主机验收使用 `GOMAXPROCS=2 python3 tests/check_client.py --source /tmp/sing-box-tests --require-bbr`。它要求原生 bbr 可选择，运行监听继承、拨号回查及 BBR 模式的直连和上游 CONNECT / UDP 联调；缺少支持时失败。默认测试在内核不支持 socket 选项时跳过对应原生用例，使用 system 模式回归普通链路；系统调用替身覆盖权限不足、算法不可用及回查不一致。测试选择名称 bbr，v3 实现由宿主机内核来源确认，不以此替代性能测量。

部署时检查应用通过 HTTP、SOCKS5 访问目标，以及本地认证、错误密码及证书拒绝、上游代理、IPv4/IPv6、UDP 中继和停止重启。使用 `probe` 检查完整链路，使用普通 SOCKS5 UDP 的应用还需单独检查动态中继端口的可达性。
