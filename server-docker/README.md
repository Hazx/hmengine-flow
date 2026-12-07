# HMengine-Flow Docker 服务端

本目录提供 HMengine-Flow 的 Docker 服务端，使用 sing-box 实现 AnyTLS 接入，通过 TCP + TLS 接收客户端连接。

[返回项目介绍](../README.md)

以下构建与验证命令均在本目录（`server-docker/`）执行。

服务端提供源码编译、镜像打包和环境变量配置，默认生成随机自签证书，并在同一个 HTTPS 端口提供 S3 风格的认证失败回落。

对应镜像及版本：

- 服务端：`hazx/hmengine-flow:server-1.1-r0`

# 组件版本

- sing-box：`1.14.7`，源码提交 `36c518d82febfc36a2ce65ab5557ab14948e9afa`，附加 HMengine-Flow TCP 拥塞控制、S3 回落、隧道内测速及 UDP 逐包目标检查
- Go 编译工具链：`1.27.4`，官方 Linux 发行包按 SHA-256 校验
- 编译环境和最终运行环境基础镜像：`ubuntu:resolute-20261123`
- APT 源：清华大学镜像站，amd64 使用 `ubuntu`，arm64 使用 `ubuntu-ports`

上游来源：[sing-box](https://github.com/SagerNet/sing-box/releases/tag/v1.14.7)、[Go](https://go.dev/dl/)。具体锁定值见 `build/IDR-buildvar-sh`。APT 软件包由 resolute 仓库解析安装，未锁定仓库快照，不承诺每次构建的字节级一致性。

# 使用镜像

镜像构建完成并通过部署验证后，可从本地镜像或导出的镜像包启动。两个 CPU 架构各自在相应 Docker 引擎上制作，使用相同 tag；导出文件带架构后缀。

## 内部路径映射参考

- 证书链：`/flow_server/certs/fullchain.pem`
- 未加密的证书私钥：`/flow_server/certs/privkey.pem`
- 默认自签模式的公开身份信息：`/flow_server/certs/identity.json`，包含服务端名称、公钥指纹及实例 HostId，不含私钥或密码
- 外部证书模式的身份信息：`/flow_server/run/identity.json`
- 可选的多用户文件：`/flow_server/etc/users.json`
- 可选的自定义填充策略：`/flow_server/etc/padding.json`
- 自动生成的运行配置：`/flow_server/run/config.json`，目录权限 `0700`、文件权限 `0600`，每次启动重新生成，无需持久化
- 核心进程记录：`/flow_server/run/server.pid`，文件权限 `0600`，启动时写入，供健康检查使用，无需持久化
- 内核及运行脚本：`/flow_server/bin/`
- 组件版本：`/flow_server/components.json`
- 运行日志：标准输出与标准错误，使用 `docker logs` 查看

*容器以 root 权限运行。默认自签模式的证书目录需要可写并建议持久化；外部证书模式可只读挂载证书。生成配置中包含密码，不应公开或提交到代码库。*

## 内部端口映射参考

- `8443/TCP`：AnyTLS 和 HTTPS 回落共用的默认端口；宿主机端口可以自行映射。
- 回落不额外开放 HTTP 明文端口，也不提供对象上传、下载或实际存储能力。

## 创建容器示例

默认模式只需准备可写的证书目录和密码文件。第一次启动会生成证书、私钥及实例身份，后续启动复用已有文件。

```shell
install -d -m 700 /path/to/hmengine-flow/certs
docker run -d \
    --name hmengine-flow-server \
    --restart unless-stopped \
    -p 8443:8443/tcp \
    -v /path/to/hmengine-flow/certs:/flow_server/certs \
    -e FLOW_PASSWORD=你的密码 \
    -e TZ=Asia/Shanghai \
    hazx/hmengine-flow:server-1.1-r0
```

如使用已有证书，在相同示例中增加 `-e FLOW_TLS_MODE=file`，并将证书目录改为只读挂载。该模式要求目录中已有有效证书链和对应私钥，不会自动生成证书。



## 环境变量

以下变量由 HMengine-Flow 启动脚本解析。所有配置在容器启动时读取；修改环境变量须重新创建容器，修改用户或填充文件后须重启容器。

环境变量 | 功能说明 | 参数值 | 默认值
---|---|---|---
FLOW_PASSWORD | 单用户密码（与下方两种认证来源三选一） | 非空字符串 | 无
FLOW_PASSWORD_FILE | 密码文件路径（推荐） | 容器内可读文件路径 | 无
FLOW_USERS_FILE | 多用户 JSON 文件路径 | 容器内可读文件路径 | 无
FLOW_USER_NAME | 单用户管理标识（不是客户端认证用户名） | 非空字符串 | `default`
FLOW_LISTEN | 容器内监听 IP | IPv4 / IPv6 地址 | `0.0.0.0`
FLOW_PORT | 容器内监听端口 | `1`~`65535` | `8443`
FLOW_TLS_MODE | 证书生成/加载模式 | `self_signed` / `file` | `self_signed`
FLOW_TLS_VALID_DAYS | 自签证书有效期，单位为天 | `1`~`36500` 的整数 | `365`
FLOW_TLS_COUNTRY | 自签证书国家字段（C） | 两位国家代码，如 `CN` / `US`；`random` 表示随机 | `random`
FLOW_TLS_SERVER_NAME | 生成证书的名称；已有证书时验证名称是否匹配 | DNS 名称或 IP | 新证书使用随机名称；已有证书从 SAN/CN 提取
FLOW_TLS_CERT | PEM 格式证书链路径 | 文件路径 | `/flow_server/certs/fullchain.pem`
FLOW_TLS_KEY | PEM 格式未加密私钥路径 | 文件路径 | `/flow_server/certs/privkey.pem`
FLOW_TLS_MIN_VERSION | 最低 TLS 版本 | `1.2` / `1.3` | `1.3`
FLOW_FALLBACK_ENABLED | 认证失败的 S3 风格 HTTPS 回落 | `true` / `false` | `true`
FLOW_LATENCY_ENABLED | 仅供已认证 AnyTLS 隧道访问的服务端测速端点 | `true` / `false` | `true`
FLOW_UDP_ENABLED | 接受 AnyTLS TCP 隧道内封装的 UDP 请求 | `true` / `false` | `true`
FLOW_DNS_SERVER | 支持 TCP 查询的 DNS 服务器 IP | IP 地址，不接受域名 | `223.5.5.5`
FLOW_DNS_PORT | TCP DNS 端口 | `1`~`65535` | `53`
FLOW_LOG_LEVEL | 内核日志级别 | `info` / `warn` / `error` | `warn`
FLOW_CONNECT_TIMEOUT | 连接目标服务超时 | 正整数加 `ms` / `s` / `m` / `h` | `10s`
FLOW_TCP_CONGESTION | TCP 拥塞算法 | `bbr` / `system` | `system`
FLOW_PADDING_FILE | 自定义填充策略 JSON 文件 | 文件路径 | 空，使用内核默认策略
TZ | 日志时区 | 系统时区名称 | `Asia/Shanghai`

**Tips:**

- `FLOW_PASSWORD`、`FLOW_PASSWORD_FILE`、`FLOW_USERS_FILE` 必须且只能设置一种；显式空值不会被当作未设置。密码不会自动生成，也不会打印到日志。
- 密码文件只去掉末尾的一组 LF/CRLF。用户名与密码必须是非空文本，密码文件不得包含 NUL 字节。
- `FLOW_USERS_FILE` 使用非空 JSON 数组；每项仅包含 `name` 和 `password`，名称及密码各自唯一。参考 `build/etc/users.example.json`，替换示例密码后挂载使用。
- `FLOW_PADDING_FILE` 使用 JSON 字符串数组，首项为 `stop=N`，后续为分包填充规则。示例位于 `build/etc/padding.example.json`；不指定时跟随已锁定内核的默认策略。自定义策略应进行客户端兼容性验证。
- 认证凭据、证书或配置不符合要求时，容器启动失败；可用相同挂载和环境变量将启动命令改成 `check`，只生成并检查配置，不启动服务。
- `self_signed` 模式使用 ECDSA P-256 和 SHA-256，随机生成密钥、序列号、组织、组织单位及默认 CN/SAN。有效期默认 365 天，可通过 `FLOW_TLS_VALID_DAYS` 设置；国家字段默认随机，可通过 `FLOW_TLS_COUNTRY` 指定，字母自动转为大写。
- 例如增加 `-e FLOW_TLS_VALID_DAYS=730 -e FLOW_TLS_COUNTRY=CN`，生成有效期为 730 天、国家字段为 CN 的自签证书。这两个变量仅决定新证书的生成参数；已有证书继续复用，`file` 模式不使用这些参数。
- 已有证书和私钥会复用，不会因容器重启而轮换。如果文件只存在一半、名称不匹配或已过期，会停止启动；更新证书后需同步客户端信任。更换容器时应继续挂载原证书目录，才能保留原身份。
- `file` 模式加载外部证书，不写入证书目录。内核支持证书文件更新重载；实际续期与文件替换方式需在部署环境验证，不能重载时重启容器。[上游 TLS 配置](https://sing-box.sagernet.org/configuration/shared/tls/)

## HTTPS 回落响应

TLS 握手完成后，合法 AnyTLS 认证继续代理；认证失败的 HTTP 请求会通过同端口 HTTPS 返回类 S3 的 XML 错误响应。

## 隧道内测速

`http://latency.hmengine-flow.invalid/ping` 是保留的内部 HTTP 端点，仅在 TLS 和 AnyTLS 认证成功后可访问。服务端在普通 DNS 解析和目标路由前识别该目的地，直接返回带 `X-HMengine-Flow-Probe: 1` 的 `204`，不连接其他服务器。

端点复用现有 AnyTLS TCP 端口，不创建额外网络监听；URL 中的 HTTP/80 仅用于隧道内请求，外层仍由 TLS 加密。不需要解析这个保留域名、配置 hosts 或映射容器 80 端口。直接请求公网 HTTPS `/ping` 仍按认证失败回落处理，不会获得测速响应；原有私网及保留地址限制保持不变。

`FLOW_LATENCY_ENABLED=false` 时拒绝内部测速目的地，普通代理连接继续工作；此开关与 S3 回落开关独立。测速仅处理 `GET`/`HEAD /ping`，不接收请求体，最多同时处理 32 条测速子流，请求头上限约 4 KiB，单条处理上限 5 秒。超限或失败仅结束对应测速子流。

桌面客户端测量到此端点的实际往返耗时，不包含服务端再访问第三方网站的耗时。新版测速需要配套更新服务端；更新顺序建议先服务端、再桌面客户端。

## 服务端默认参数

参数名 | 参数值
---|---
代理协议 | AnyTLS
客户端到服务端传输 | TCP + TLS
出站 | 直接连接目标服务
DNS 传输 | TCP，不使用系统 UDP DNS 作为域名引导
目标域名解析 | 在服务端通过指定 DNS 解析
目标 IPv4 / IPv6 | 优先 IPv4
UDP 目标转发 | 默认开启，通过 AnyTLS TCP 隧道承载 UoT；`FLOW_UDP_ENABLED=false` 时拒绝
目标地址限制 | 域名解析后检查，拒绝内核判定的私有地址，以及额外列出的保留、共享和组播地址段
默认监听 | `0.0.0.0:8443`
容器运行用户 | `root`
默认证书 | 首次生成的随机自签证书，后续复用
TLS ALPN | `http/1.1`；本版回落不宣称支持 HTTP/2
认证失败回落 | 同端口 HTTPS，S3 风格 403 XML 响应
服务端测速 | 默认开启，仅认证隧道内访问，无额外监听端口
日志输出 | stdout / stderr，不在镜像内累计日志文件
健康检查 | 每 30 秒只读核对核心进程及其 TCP 监听 socket，不建立探测连接

如需访问服务端内网目标，须另行规划相应地址放行规则，本版不提供任意配置覆盖入口。

健康检查核对进程身份、配置路径和所持有 socket 的监听地址、端口与状态，不会产生空 TLS 握手。该检查用于确认本地监听状态；客户端认证、TLS 证书及远端转发可用性需通过实际连接检查。

UDP over TCP 不增加服务端 UDP 监听端口，客户端仍连接 `8443/TCP`。服务端解封装后需要允许 UDP 出站及返回流量，其域名通过既有 TCP DNS 解析。每个 UDP 数据包的目标单独检查，拒绝私有、共享、链路本地、组播及指定保留地址；域名固定到已检查的 IP，防止同一 UoT 会话改变目标绕过限制。客户端和服务端的 UDP 开关均须开启。

## 客户端连接约定

客户端需要配置：服务端地址、映射后的端口、AnyTLS 密码、TLS 服务端名称，并启用正常证书验证。用户 `name` 是服务端管理标识，不是额外的认证字段。

默认自签模式下，从可信的 Docker 管理通道取得公开身份和证书：

```shell
docker exec hmengine-flow-server cat /flow_server/certs/identity.json
docker cp hmengine-flow-server:/flow_server/certs/fullchain.pem ./server-cert.pem
```

客户端导入 `server-cert.pem` 并使用身份信息中的 `server_name`，或者使用支持的 `certificate_public_key_sha256` 固定服务端公钥。证书和指纹仅通过可信管理通道获取，默认启用证书验证。客户端 ALPN 可留空或使用 `http/1.1`，不能只要求 `h2`。

验证回落时可用如下形式（替换名称、IP 和映射后的端口）：

```shell
curl --cacert ./server-cert.pem \
    --resolve '证书中的名称:8443:服务器IP' \
    'https://证书中的名称:8443/bucket/object'
```

[Docker 客户端](../client-docker/README.md)与[桌面客户端](../client-gui/README.md)遵循上述连接约定。服务端使用标准 AnyTLS 协议。

## BBRv3 拥塞控制

`FLOW_TCP_CONGESTION` 默认 `system`，不为 TCP socket 设置拥塞算法，沿用容器所在网络命名空间的系统默认值。需要显式选择 bbr 时增加 `-e FLOW_TCP_CONGESTION=bbr`，程序会设置并回查算法；默认创建容器示例无需节点提供 bbr。

作用于 AnyTLS 监听及其接受的 TCP 连接、直接访问目标的 TCP 出站。HTTPS 回落共用该监听；DNS 连接使用系统默认，UDP 目标出站不设置 TCP 选项。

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
docker exec hmengine-flow-server cat /proc/sys/net/ipv4/tcp_available_congestion_control
docker exec hmengine-flow-server cat /proc/sys/net/ipv4/tcp_allowed_congestion_control
```

host 网络模式可在宿主机用 `ss -tin` 检查实际连接；bridge 模式可从宿主机进入容器的网络命名空间检查：

```shell
nsenter -t "$(docker inspect -f '{{.State.Pid}}' hmengine-flow-server)" -n ss -tin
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

构建完成后将输出至 output 目录。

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
- 代理通过 Docker 预定义构建参数传入，用于 APT、Go 工具链下载、Git 源码和 Go 模块获取，不写入项目文件或最终镜像 `ENV`。
- 基础镜像拉取由 Docker daemon / BuildKit 自身完成，需单独配置其代理。构建参数中的 `127.0.0.1` 指构建容器自身，使用本机代理时应提供构建网络可访问的代理地址。
- 不使用全局 TLS 跳过校验；企业代理需要额外 CA 信任时，应先规划 CA 注入方案。

## 编译参数

内核从固定 tag 获取源码，验证对应 Git 提交，依次检查并应用 `build/patches/tcp-congestion.patch`、`build/patches/anytls-s3-fallback.patch` 和 `build/patches/anytls-latency.patch`，再加入 `build/src/` 中的拥塞控制、回落、内部测速及 UDP 逐包检查源码。Go 官方工具链包验证固定 SHA-256。构建时启用 Go 模块校验，不使用 `latest` 获取内核或工具链。构建节点不需要具备 BBR 支持。

```shell
CGO_ENABLED=0 GOTOOLCHAIN=local \
go build -mod=readonly -p "${BUILD_JOBS:-2}" -trimpath -buildvcs=false \
    -ldflags "-s -w -buildid= -checklinkname=0 -X github.com/sagernet/sing-box/constant.Version=1.14.7" \
    -o /out/sing-box ./cmd/sing-box
```

项目版本由维护者指定，不自动递增。编译并行度仅影响构建；与容器运行参数无关。

## 最终镜像精简

- 编译和运行使用独立阶段，最终阶段只复制内核、组件信息及许可证材料。
- 运行阶段只安装 Bash、jq、OpenSSL、CA 证书及时区数据及其必要依赖。
- APT 使用 `--no-install-recommends`，在安装所在层清理 `.deb` 包、下载缓存和软件包索引。
- 运行环境初始化脚本通过 BuildKit 临时只读挂载使用，不写入镜像层。
- 源码、Git、Go 工具链、模块和编译缓存不复制到最终镜像。
- `.dockerignore` 限定构建输入，排除 `.git`、测试、镜像导出包等无关材料。

由使用者构建后检查实际体积：

```shell
docker image inspect hazx/hmengine-flow:server-1.1-r0 --format '{{.Size}}'
docker history hazx/hmengine-flow:server-1.1-r0
docker run --rm --entrypoint bash hazx/hmengine-flow:server-1.1-r0 -c \
    'du -sh /flow_server /var/lib/apt/lists /var/cache/apt/archives; command -v go git gcc || true'
```

## 文件逻辑验证

Linux / WSL 中安装 Python 3、Bash、jq、OpenSSL 后，可执行：

```shell
python3 tests/test_server.py
python3 tests/test_healthcheck.py
```

测试覆盖密码特殊字符、密码文件边界、认证冲突、多用户、证书匹配、随机证书生成与复用、IPv4/IPv6、TCP 配置、system 默认及显式 bbr、UDP 开关、本地健康检查及构建编排。测试使用内核和 Docker 替身，检查配置生成及脚本逻辑。

健康检查专项测试覆盖 proc 快照中的监听地址、端口、状态、socket 归属、进程身份及配置路径，并使用真实 TLS 监听复现空连接引起的 EOF，检查被动健康检查不建立连接。原生 `/proc` 集成用例需要内核提供 TCP socket 表；缺少此能力时明确跳过该用例。

如已有通过本项目构建流程制作的带补丁 sing-box，可额外执行真实内核配置检查，其中显式 bbr 用例要求节点能选择 bbr；原版内核不认识新增的 `s3_fallback`、`latency_probe` 和 `tcp_congestion_control` 配置：

```shell
python3 tests/test_server.py --core /path/to/sing-box
```

回落源码、补丁与真实 AnyTLS/TLS 的测试方式如下。先取得干净的锁定源码工作区，再运行临时测试；需要 Git、Go 工具链和 Go 模块网络访问或缓存：

```shell
git clone --depth 1 --branch v1.14.7 https://github.com/SagerNet/sing-box.git /tmp/sing-box-tests
GOMAXPROCS=2 python3 tests/check_fallback.py --source /tmp/sing-box-tests
```

脚本验证源码提交，复制到临时目录后应用补丁，用锁定的 Go 1.27.4 执行测试，不修改传入的工作区、不构建 Docker 镜像。测试覆盖浏览器及其他请求的 S3 XML 响应、随机请求标识、HEAD、连接生命周期、认证首包超时清理、强制 TLS，以及同一个本地 TLS 监听上的未授权 HTTPS 回落和合法 AnyTLS 转发，并检查自签证书信任行为。测速专项覆盖认证隔离、端点关闭、请求限额、超时及与 TCP/UoT 通信并行。

## 部署检查

UDP 逐包检查测试覆盖 IPv4/IPv6 私有及保留地址、IPv4 映射地址、混合 DNS 应答及会话后续目标变化。与 Docker 客户端的真实 UDP 往返、上游 HTTP CONNECT 及证书验证联调命令见[客户端测试](../client-docker/README.md#测试)。

拥塞控制测试覆盖 TCP / UDP socket 区分、system 模式、权限及算法不可用、回查不一致、原生 IPv4/IPv6 socket 和监听继承。内核缺少支持时默认跳过对应原生用例，可运行 `GOMAXPROCS=2 python3 tests/check_fallback.py --source /tmp/sing-box-tests --require-bbr`，要求 bbr 可选择并使缺少支持的验收失败。测试不据算法名称判断 BBR 版本，v3 实现由宿主机内核来源确认。

部署时检查正常客户端连接、错误密码及证书拒绝、目标域名解析、IPv4/IPv6、证书续期和停止重启。客户端侧 HTTP 代理连接的检查方法见对应客户端模块。

