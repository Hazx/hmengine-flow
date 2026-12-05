# HMengine-Flow 桌面客户端

HMengine-Flow 桌面客户端使用 Electron 提供操作界面、使用 mihomo 处理代理通信。支持多线路管理、托盘操作、HTTP/SOCKS5 共用端口、规则分流、系统代理、开机启动和便携多开。客户端与服务端使用 TCP + TLS / AnyTLS，UDP 请求通过 UoT v2 在 TCP 隧道内传输。

[返回项目介绍](../README.md) · [服务端说明](../server-docker/README.md) · [Docker 客户端说明](../client-docker/README.md)

项目版本：`1.0-r0`。

# 组件版本

组件 | 版本或来源
---|---
Electron | 45.6.0
mihomo | 1.19.34，提交 `0455d0d28c4526937380505153e65a843d8612e8`
Go | 1.27.4
Node.js（构建工具） | 24.23.0
apple-codesign（构建工具） | 0.29.0
规则数据 | MetaCubeX/meta-rules-dat 的中国大陆域名与 IP 集合

Go、Node.js、Electron、mihomo 与签名工具版本在 `build/versions.json` 中锁定。mihomo 增加了按线路导入证书根、固定 SHA-256 SPKI、最低 TLS 1.3、内部测速响应校验和健康状态隔离，以及随 GUI 退出的进程监护；源文件和补丁脚本位于 `build/`。

# 支持平台

系统 | 兼容基线 | 架构
---|---|---
Windows | Windows 10 22H2 起| amd64
Windows | Windows 11 起 | arm64
macOS | macOS 14 起 | amd64、arm64
Linux | Ubuntu 24.04 起 | amd64、arm64
Linux | 其他发行版需具备兼容系统库与图形环境 | amd64、arm64

仅提供 64 位版本。Linux 系统代理适配 GNOME/Cinnamon 和 KDE Plasma 5/6，需要对应的 `gsettings` 或 `kreadconfig`/`kwriteconfig` 工具及桌面会话；其他桌面可在应用内手动设置代理。Linux 托盘需要桌面支持 StatusNotifier/AppIndicator。Electron 运行需要系统允许 Chromium 沙箱；受限发行版需由管理员配置沙箱权限，程序不通过关闭沙箱启动。

# 使用客户端

解压 ZIP 到可写目录，Windows 启动 `HMengine-Flow.exe`，Linux 启动 `hmengine-flow`，macOS 打开 `HMengine-Flow.app`。macOS 应将解压后的整个文件夹移动到固定位置，配置保存在 `.app` 旁边的 `data/` 中。

macOS 应用包含临时签名，不包含 Developer ID 签名和 Apple 公证。下载后的首次运行可能需要在系统“隐私与安全性”中允许打开。ZIP 解压需保留可执行权限和符号链接。

## 线路配置

1. 在“线路”页面添加名称、服务端 IP/域名、端口、AnyTLS 密码和 TLS 服务端名称。
2. 自签证书选择“导入服务器证书”，从可信管理通道导入 PEM 证书；公网受信任证书可选择“系统受信任证书”。
3. 也可选择固定公钥，填写 Base64 编码的叶证书公钥 SHA-256 SPKI。公钥模式只检查公钥，不检查证书链、名称和有效期；不提供接受任意证书的选项。
4. 如需通过 HTTP 正向代理接入，在“设置 → 本机设置”中启用上游 HTTP 代理，填写地址、端口及可选的 Basic 认证信息，点击“保存设置”。所有线路共用此配置，默认关闭，端口默认 `8080`。
5. 选择线路后，在设置页面点击“重启核心”启动，手动为应用设置代理，或开启系统代理。

服务端默认端口为 `8443`，ALPN 固定 `http/1.1`。上游 HTTP 代理开启后，所有线路通过同一个代理连接服务端；关闭后直接连接服务端。保存设置会同步更新运行中的核心，失败时恢复原配置。受限网络中的 DNS 使用 TCP；业务域名查询通过当前线路。仅可经 HTTP 代理联网时，优先填写上游代理 IP，使服务端名称的引导查询也通过上游代理；填写上游代理域名时，该域名仍需要可用的 TCP 引导 DNS。

首次读取旧版线路配置时，自动将原选中线路的上游代理迁移为统一设置；没有选中线路时采用第一条，无线路时保持关闭。原配置完整备份到 `data/config.schema-1.<标识>.backup.json`。若各线路的上游配置不同，程序会提示检查；备份包含密码，应与配置文件一同妥善保管。

“测试延迟”通过指定线路的 AnyTLS 隧道访问服务端专用端点 `http://latency.hmengine-flow.invalid/ping`，只测本机到 HMengine-Flow 服务端的 HTTP 往返耗时，不访问第三方测速网站。外层仍使用 TLS；新建连接时包含必要的连接和认证耗时，复用连接时不会重复建立底层连接。启用上游 HTTP 代理时包含该段实际路径，不是 ICMP ping 或带宽测试。

测速使用独立子流，不切换当前线路、不重启核心、不修改系统代理或节点业务健康状态；测速失败不会停止正常使用的线路。服务端须包含隧道内测速功能并启用 `FLOW_LATENCY_ENABLED`（默认开启），端点不可用时显示错误，不回退到第三方地址。无需在服务端开放额外端口或为保留域名配置 DNS/hosts。

切换线路影响后续新连接，已有连接可继续使用原线路。

## 核心控制

“本机设置”底部提供“保存设置”和“重启核心”。核心运行时，“重启核心”会停止当前核心后重新启动；核心已关闭时直接启动。操作使用已保存的线路与参数，未保存的表单内容需先点击“保存设置”。

重启会中断现有连接，成功后保持所选线路和系统代理模式；重启期间按钮暂时禁用。启动或代理恢复失败时显示具体错误并同步窗口状态，已保存的线路及参数保留。系统代理恢复失败会单独说明。

窗口标题在核心停止时显示 `HMengine-Flow （核心已停止）`，运行时显示 `HMengine-Flow`。

## 监听与局域网共享

默认仅监听 `127.0.0.1:2079`，同一端口同时支持 HTTP 和 SOCKS5。可在设置中修改端口。

日志级别默认 `warn`，可在设置中选择 `info`、`warn` 或 `error`。

开启“允许其他设备连入”后，接受私有 IPv4、回环、链路本地及 IPv6 ULA/链路本地地址的设备连接。局域网设备填写本机局域网 IP 和共用端口；可设置访问用户名与密码，本机回环访问免认证。防火墙需允许对应端口，程序不自动修改防火墙。

普通 SOCKS5 UDP 请求仍需应用能够访问本地 UDP 中继，客户端与服务端之间使用 TCP 隧道；不自动接管应用的原始 UDP socket。

## 系统代理与分流

模式 | 行为
---|---
关闭 | 不接管系统代理；手动指向本机端口的应用仍可使用客户端
规则模式 | 本机/局域网、自定义域名、自定义 IP、中国大陆域名、中国大陆 IP 按顺序直连，其他目标使用当前线路
全局模式 | 保留已开启的局域网及自定义绕过，其他目标使用当前线路

各类绕过规则均可开关。自定义域名每行一条，`example.com` 包含子域名，`=example.com` 仅精确匹配；IP 支持单个地址和 IPv4/IPv6 CIDR。全局模式不使用中国大陆直连集合。

规则首次使用 ZIP 内附带的快照。自动更新默认开启、间隔 24 小时，可修改间隔、关闭或手动立即更新。更新通过已启动的当前线路下载；域名和 IP 集合全部获取、校验并重载成功后生效，失败保留旧规则。自定义规则独立保存，不随下载更新覆盖。规则归类依据数据源，不能保证等同于目标的实际物理位置。

系统代理仅影响遵循操作系统代理设置的应用，不接管系统路由。开启前保存原设置，退出时在设置仍属于本实例的情况下恢复；如果其他程序已修改设置，保留其修改。macOS 修改系统代理时可能显示系统授权窗口。

程序异常退出后，可重新启动原程序目录恢复仍属于该实例的系统代理设置。

## 托盘、开机启动与多开

托盘菜单提供打开主窗口、切换线路、系统代理模式、开机启动、允许其他设备连入及退出。关闭窗口后驻留托盘。

开机启动指当前用户登录后启动，入口指向当前程序路径。主窗口和托盘共用同一开关。移动程序目录后应在新位置重新配置启动项；各实例分别管理自己的启动项。

复制整个程序目录即可建立独立实例。各实例需设置不同端口，并分别保存线路、规则和偏好。同一目录重复启动会打开已有窗口。系统代理是当前用户的共享设置，同一时间仅允许一个实例接管。

```text
HMengine-Flow-1.0-r0-<系统>-<架构>/
├── 程序及 Electron 运行文件
├── README.md
├── THIRD-PARTY-NOTICES.txt  # 许可、版权、组件清单及源码修改材料
└── data/                 # 首次运行创建
    ├── config.json       # 线路、密码、规则及偏好
    ├── rules/            # 本实例的规则缓存
    ├── logs/             # client.log 和 client.log.1，每份最多 25MB
    ├── runtime/          # 核心配置、系统代理恢复信息
    ├── electron/
    └── session/
```

复制目录应先退出程序。配置包含线路和上游代理密码，请妥善保管目录；密码不会写入启动命令参数。开机启动入口写入操作系统要求的位置，本机 IPC 与实例控制锁使用系统临时目录，它们不保存线路配置。

发行包中的许可、版权、Go 模块清单、源码来源及附带的核心修改代码统一合并到 `THIRD-PARTY-NOTICES.txt`。完全相同的内容只保留一份，通过索引对应原文件名；Electron 运行时自带的许可文件保持原样。

## 日志文件

运行日志默认写入 `data/logs/client.log`。每份文件上限为 25MB（`25×1024×1024` 字节）；写满或下一条日志将使其超限时，先删除已有的 `client.log.1`，再将 `client.log` 重命名为 `client.log.1`，新建空的 `client.log` 继续写入。最多保留两份文件，总容量约 50MB。

轮换按 UTF-8 字节计数并保留完整日志行，写入与轮换串行处理。启动时会整理历史超大文件，保留末尾完整行；正常退出前等待核心输出及待写日志结束。界面仍显示最近 500 条日志。

日志页右上角的“日志目录”使用系统文件管理器打开当前实例的 `data/logs/`。“清空日志”清除界面历史和 `client.log` 内容，并删除 `client.log.1`；保留日志目录及空的 `client.log`，核心继续运行并记录新日志。

清空操作与写入共用队列，清空入队后产生的新日志会保留。操作仅处理当前实例的两个日志文件，不删除其他文件；打开目录或清空失败时显示错误。

# 编译与打包

在 Linux 打包节点以 root 执行，需要 Linux Docker 引擎、Bash、`sha256sum` 和基础文件工具。构建机支持 amd64/arm64，目标架构通过交叉编译选择，不要求与构建机相同。

```shell
bash build.sh --os windows --arch amd64
bash build.sh --os windows --arch arm64
bash build.sh --os linux --arch amd64
bash build.sh --os linux --arch arm64
bash build.sh --os macos --arch amd64
bash build.sh --os macos --arch arm64
```

每次仅构建指定的一种系统/架构。可通过 `--jobs 4` 指定 Go 编译并行度，默认 2。

构建过程在 `ubuntu:resolute-20261123` 内完成，APT 使用清华镜像源，Go 使用 `https://proxy.golang.org,direct` 和模块校验。Go 工具链核对锁定 SHA-256；Node.js 和 Electron 下载核对对应正式版本的官方 SHA-256 清单。无需在宿主机安装 Go、Node.js、Apple SDK 或目标系统编译环境。

## 构建基础镜像复用

首次执行时制作独立的工具链镜像；镜像标签包含构建机架构和工具链配方摘要。后续构建先检查本地镜像，存在就直接复用，界面和业务代码修改不触发工具链重装。构建结束保留工具链镜像和打包镜像，只删除导出用临时容器。

核心编译与界面打包分阶段缓存，修改界面不会使核心编译层失效；Go 模块、编译缓存及 Electron 运行时下载由 BuildKit 缓存复用。更新项目、Electron 或 mihomo 版本不重装工具链，Go、Node.js 或签名工具版本变化时使用新的工具链镜像。

强制重建工具链：

```shell
bash build.sh --os windows --arch amd64 --rebuild-base
```

查看及手动删除构建镜像：

```shell
docker image ls hazx/hmengine-flow
docker image rm '具体的构建镜像名:标签'
```

`build.sh` 读取大小写的 `http_proxy`、`https_proxy`、`no_proxy`，小写优先，包括显式空值；构建代理不写入客户端运行配置。基础镜像拉取由 Docker daemon/BuildKit 的代理设置控制。

产物写入 `output/`，例如：

```text
HMengine-Flow-1.0-r0-windows-amd64.zip
HMengine-Flow-1.0-r0-windows-amd64.zip.sha256
```

运行目录只包含应用、核心、规则快照及许可证，不包含编译器、APT 下载包、源码缓存或构建代理配置。

## 更换图标

`assets/icon.png` 为图标源文件，使用正方形 PNG，建议分辨率至少为 `1024×1024`。程序窗口和托盘使用 PNG，Windows EXE 资源使用多尺寸 `icon.ico`，macOS 应用使用 `icon.icns`。

更换 PNG 后，`build.sh` 会在 Docker 内自动重新生成 ICO、ICNS，无需在打包节点安装图像处理工具。图标转换依赖 Pillow，由构建基础镜像通过 APT 安装；PSD 等设计源文件不进入发行 ZIP。

如需单独更新源码目录中的 ICO、ICNS，可复用包含 Pillow 的构建基础镜像：

```shell
docker run --rm -v "$PWD:/workspace" -w /workspace '构建基础镜像名:标签' python3 build/icons.py assets
```

# 测试

```shell
node --test tests/*.test.cjs
python3 tests/test_build.py
python3 tests/test_package.py  # 图标测试需要 Pillow
python3 tests/check_core.py --source /path/to/mihomo-source --go /path/to/go
```

测试覆盖配置生成、统一上游代理与旧配置备份迁移、设置保存失败回滚、核心重启与失败清理、规则优先级与更新回滚、多实例系统代理控制权、便携目录、双文件日志轮换与退出排空、日志目录入口与并发清空、构建镜像复用、PNG 图标转换、许可材料合并去重、ZIP 权限/符号链接、服务端测速地址和错误处理，以及真实 TLS 握手中的证书和公钥验证。构建入口测试使用替身 Docker，不制作镜像；核心测试在临时副本中应用补丁，传入源码应对应 `versions.json` 的锁定版本。测速 Go 测试直接编译实际 `adapter.go`，验证专用响应标记及节点健康状态隔离，不导入与该测试无关的出站协议解析器。

发布验收应在各目标系统检查窗口/托盘、登录自启、系统代理应用与恢复、混合端口、线路切换、上游 HTTP CONNECT、证书拒绝和 UDP over TCP；macOS 还应检查签名与首次打开流程。
