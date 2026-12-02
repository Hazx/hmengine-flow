# HMengine-Flow Docker 服务端

本目录提供 HMengine-Flow 的 Docker 服务端，使用 sing-box 实现 AnyTLS 接入，通过 TCP + TLS 接收客户端连接。

[返回项目介绍](../README.md)

以下构建与验证命令均在本目录（`server-docker/`）执行。

服务端提供源码编译、镜像打包和环境变量配置，默认生成随机自签证书，并在同一个 HTTPS 端口提供 S3 风格的认证失败回落。

对应镜像及版本：

- 服务端：`hazx/hmengine-flow:server-1.0-r0`

# 组件版本

- 项目版本：`1.0-r0`
- sing-box：`1.14.7`，源码提交 `36c518d82febfc36a2ce65ab5557ab14948e9afa`，附加 HMengine-Flow S3 回落补丁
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
install -d -m 700 /path/to/certs
umask 077
printf '%s' '你的密码' > /path/to/password

docker run -d \
    --name hmengine-flow-server \
    --restart unless-stopped \
    -p 8443:8443/tcp \
    -v /path/to/hmengine-flow/certs:/flow_server/certs \
    -v /path/to/hmengine-flow/password:/run/secrets/flow-password:ro \
    -e FLOW_PASSWORD_FILE=/run/secrets/flow-password \
    -e TZ=Asia/Shanghai \
    hazx/hmengine-flow:server-1.0-r0
```

如使用已有证书，在相同示例中增加 `-e FLOW_TLS_MODE=file`，并将证书目录改为只读挂载。该模式要求目录中已有有效证书链和对应私钥，不会自动生成证书。



## 环境变量

以下变量由 HMengine-Flow 启动脚本解析。所有配置在容器启动时读取；修改环境变量须重新创建容器，修改用户或填充文件后须重启容器。

环境变量 | 功能说明 | 参数值 | 默认值 | 仅可通过环境变量配置
---|---|---|---|---
FLOW_PASSWORD | 单用户密码（与下方两种认证来源三选一） | 非空字符串 | 无 | √
FLOW_PASSWORD_FILE | 密码文件路径（推荐） | 容器内可读文件路径 | 无 | √
FLOW_USERS_FILE | 多用户 JSON 文件路径 | 容器内可读文件路径 | 无 | √
FLOW_USER_NAME | 单用户管理标识（不是客户端认证用户名） | 非空字符串 | `default` | √
FLOW_LISTEN | 容器内监听 IP | IPv4 / IPv6 地址 | `0.0.0.0` | √
FLOW_PORT | 容器内监听端口 | `1`~`65535` | `8443` | √
FLOW_TLS_MODE | 证书生成/加载模式 | `self_signed` / `file` | `self_signed` | √
FLOW_TLS_VALID_DAYS | 自签证书有效期，单位为天 | `1`~`36500` 的整数 | `365` | √
FLOW_TLS_COUNTRY | 自签证书国家字段（C） | 两位国家代码，如 `CN` / `US`；`random` 表示随机 | `random` | √
FLOW_TLS_SERVER_NAME | 生成证书的名称；已有证书时验证名称是否匹配 | DNS 名称或 IP | 新证书使用随机名称；已有证书从 SAN/CN 提取 | √
FLOW_TLS_CERT | PEM 格式证书链路径 | 文件路径 | `/flow_server/certs/fullchain.pem` | √
FLOW_TLS_KEY | PEM 格式未加密私钥路径 | 文件路径 | `/flow_server/certs/privkey.pem` | √
FLOW_TLS_MIN_VERSION | 最低 TLS 版本 | `1.2` / `1.3` | `1.3` | √
FLOW_FALLBACK_ENABLED | 认证失败的 S3 风格 HTTPS 回落 | `true` / `false` | `true` | √
FLOW_DNS_SERVER | 支持 TCP 查询的 DNS 服务器 IP | IP 地址，不接受域名 | `1.1.1.1` | √
FLOW_DNS_PORT | TCP DNS 端口 | `1`~`65535` | `53` | √
FLOW_LOG_LEVEL | 内核日志级别 | `info` / `warn` / `error` | `warn` | √
FLOW_CONNECT_TIMEOUT | 连接目标服务超时 | 正整数加 `ms` / `s` / `m` / `h` | `10s` | √
FLOW_PADDING_FILE | 自定义填充策略 JSON 文件 | 文件路径 | 空，使用内核默认策略 | √
TZ | 日志时区 | 系统时区名称 | `Asia/Shanghai` | √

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

TLS 握手完成后，合法 AnyTLS 认证继续代理；认证失败的 HTTP 请求会通过同端口 HTTPS 返回类 S3 的错误页面。

## 服务端默认参数

参数名 | 参数值
---|---
代理协议 | AnyTLS
客户端到服务端传输 | TCP + TLS
出站 | 直接连接目标服务
DNS 传输 | TCP，不使用系统 UDP DNS 作为域名引导
目标域名解析 | 在服务端通过指定 DNS 解析
目标 IPv4 / IPv6 | 优先 IPv4
UDP 目标转发 | 拒绝
目标地址限制 | 域名解析后检查，拒绝内核判定的私有地址，以及额外列出的保留、共享和组播地址段
默认监听 | `0.0.0.0:8443`
容器运行用户 | `root`
默认证书 | 首次生成的随机自签证书，后续复用
TLS ALPN | `http/1.1`；本版回落不宣称支持 HTTP/2
认证失败回落 | 同端口 HTTPS，S3 风格 403 XML
日志输出 | stdout / stderr，不在镜像内累计日志文件
健康检查 | 每 30 秒探测本地 TCP 监听状态

如需访问服务端内网目标，须另行规划相应地址放行规则，本版不提供任意配置覆盖入口。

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

内核从固定 tag 获取源码，验证对应 Git 提交，先检查并应用 `build/patches/anytls-s3-fallback.patch`，再加入 `build/src/` 中的回落源码。Go 官方工具链包验证固定 SHA-256。构建时启用 Go 模块校验，不使用 `latest` 获取内核或工具链。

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
docker image inspect hazx/hmengine-flow:server-1.0-r0 --format '{{.Size}}'
docker history hazx/hmengine-flow:server-1.0-r0
docker run --rm --entrypoint bash hazx/hmengine-flow:server-1.0-r0 -c \
    'du -sh /flow_server /var/lib/apt/lists /var/cache/apt/archives; command -v go git gcc || true'
```

## 文件逻辑验证

Linux / WSL 中安装 Python 3、Bash、jq、OpenSSL 后，可执行：

```shell
python3 tests/test_server.py
```

测试覆盖密码特殊字符、密码文件边界、认证冲突、多用户、证书匹配、随机证书生成与复用、IPv4/IPv6、TCP 配置、本地健康检查及构建编排。测试使用内核和 Docker 替身，检查配置生成及脚本逻辑。

如已有通过本项目构建流程制作的带补丁 sing-box，可额外执行真实内核配置检查；原版内核不认识新增的 `s3_fallback` 配置：

```shell
python3 tests/test_server.py --core /path/to/sing-box
```

回落源码、补丁与真实 AnyTLS/TLS 的测试方式如下。先取得干净的锁定源码工作区，再运行临时测试；需要 Git、Go 工具链和 Go 模块网络访问或缓存：

```shell
git clone --depth 1 --branch v1.14.7 https://github.com/SagerNet/sing-box.git /tmp/sing-box-tests
GOMAXPROCS=2 python3 tests/check_fallback.py --source /tmp/sing-box-tests
```

脚本验证源码提交，复制到临时目录后应用补丁，用锁定的 Go 1.27.4 执行测试，不修改传入的工作区、不构建 Docker 镜像。测试覆盖 S3 响应、随机请求标识、HEAD、连接生命周期、认证首包超时清理、强制 TLS，以及同一个本地 TLS 监听上的未授权 HTTPS 回落和合法 AnyTLS 转发，并检查自签证书信任行为。

## 部署检查

部署时检查正常客户端连接、错误密码及证书拒绝、目标域名解析、IPv4/IPv6、证书续期和停止重启。客户端侧 HTTP 代理连接的检查方法见对应客户端模块。

