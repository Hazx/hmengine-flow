# HMengine-Flow 安卓客户端

HMengine-Flow 安卓客户端使用 Kotlin + Jetpack Compose 提供原生界面，使用 mihomo 处理 AnyTLS 通信，通过 Android 系统代理接管应用流量，无需 root。支持多线路、服务器证书导入、当前线路延迟测试、分应用代理、规则分流及上游 HTTP 正向代理。

[返回项目介绍](../README.md) · [服务端说明](../server-docker/README.md)

项目版本：`1.0.9`。应用 ID：`net.hmacg.hmengine.flow`。

# 支持平台

项目 | 配置
---|---
最低系统 | Android 15，API 35
编译与目标 SDK | API 36
CPU 架构 | 仅 `arm64-v8a`，64 位
安装格式 | APK
原生内存页 | 4KB / 16KB

# 组件版本

组件 | 版本或来源
---|---
mihomo | 1.19.34，提交 `0455d0d28c4526937380505153e65a843d8612e8`
Go | 1.27.4
JDK | OpenJDK 21
Android Gradle Plugin | 8.10.1
Gradle | 8.11.1
Kotlin / Compose 编译插件 | 2.1.21
Compose BOM | 2025.05.01
Android SDK Build Tools | 36.0.0
Android SDK Platform Tools | 37.0.3
Android NDK | 30.0.16248370
规则数据 | MetaCubeX/meta-rules-dat 中国大陆域名与 IP 集合

版本和下载校验值位于 `build/versions.json`。核心包含 AnyTLS 证书信任、SPKI 固定、TLS 1.3、DNS 传输策略、认证心跳、服务端专用测速及系统代理接入修改；补丁和新增代码分别位于 `build/`、`core/`。各端目录独立，本目录可单独复制并构建，不需要其他模块的源码或公共组件目录。

# 使用说明

## 线路与连接

在线路页面添加名称、服务端地址、端口、服务密码及证书信任参数。服务端口范围为 `1～65535`，默认 `8443`。

Android 每个用户或工作资料同一时间只能使用一个代理。应用修改后是否进入代理由当前用户资料内的应用名单决定；共享 UID 的应用还受系统 UID 行为影响。

## 快捷设置开关

下拉打开 Android 快捷设置，进入编辑模式并添加“HMFL”。点击可连接上次选定的线路或断开当前连接，长按打开 HMengine-Flow。没有线路时，从 App 添加线路。需要系统授权时，开关会打开 App 完成授权。

## 服务器证书

信任方式 | 行为
---|---
服务器证书 | 粘贴 PEM 文本或通过系统文件选择器导入，验证证书、名称与有效期
系统信任 | 使用核心支持的系统受信任证书链
固定公钥指纹 | 固定叶证书 SHA-256 SPKI，仅验证公钥，不校验证书链、名称及有效期

证书文件最大 128KB，必须为 PEM 证书，不接受私钥。导入后保存证书内容，原文件移动或删除不影响线路，不需要授予整个存储空间的访问权限。

线路、密码与设置保存在应用私有存储，使用 Android Keystore 管理的 AES-GCM 密钥加密，配置不参与系统备份或设备迁移。卸载应用会删除本地配置。

## 当前线路延迟

连接成功后，当前线路卡片显示“测试延迟”。只测试当前线路，不进行批量测试。

测速通过 AnyTLS 隧道访问服务端保留端点 `http://latency.hmengine-flow.invalid/ping`，先预热再执行正式请求，仅显示正式请求发送至收到响应头的耗时。两阶段共用 8 秒超时并校验响应标记，不访问第三方测速网站，不重启代理或更新节点健康历史。失败显示错误，不回退使用第三方地址或预热值。

日志级别设为 `info` 后，成功的测速会记录预热、正式子流建立、请求写入、等待响应头的耗时，以及正式子流的 AnyTLS 会话是否复用、外层连接使用 IPv4 还是 IPv6。测速日志不包含服务端地址或认证信息。

服务端需要启用 `FLOW_LATENCY_ENABLED`，无需开放额外端口。客户端与服务端使用 TCP + TLS / AnyTLS，代理 UDP 通过 UoT v2 传输。

## 分应用代理

模式 | 进入代理的应用 | 使用系统网络的应用
---|---|---
全部应用 | 全部适用应用 | 无额外排除
仅代理所选应用 | 勾选应用 | 未勾选应用
绕过所选应用 | 未勾选应用 | 勾选应用

列表支持图标、名称、包名、搜索和显示系统应用。点击“保存分应用设置”后生效，连接期间保存会重建代理。白名单必须至少包含一个已安装应用；已卸载应用不会被误解释为全部应用。

分应用设置决定哪些应用进入代理；进入后仍按分流规则判断直连或代理。未进入代理的应用可以直接使用系统网络，不表示禁止这些应用联网。

## 分流规则

规则模式依次匹配局域网、自定义域名、自定义 IP、中国大陆域名、中国大陆 IP，匹配的目标直连，其余使用当前线路。各类绕过均可开关；全局模式保留已启用的局域网及自定义绕过。

自定义域名每行一条，普通域名包含子域名，前缀 `=` 仅精确匹配；IP 支持单个 IPv4/IPv6 地址和 CIDR。

APK 附带规则快照。自动更新默认开启，间隔默认 24 小时，可调整为 1～720 小时，也可手动“立即更新”。仅在代理已连接时通过当前线路更新，不为更新自动建立代理。域名及 IP 集合全部下载、校验并加载成功后提交；失败或进程中断恢复原集合。

代理接入包含 IPv4、IPv6 及普通 DNS 查询。系统私人 DNS、应用内 DoH 等加密 DNS 不作为普通 53 端口查询接管；域名信息不可见时，域名规则的匹配能力受对应解析方式影响。

## 本机设置

设置中的“引导 DNS”用于连接前解析线路或上游代理的域名，默认 `223.5.5.5`。填写 IP 地址的端点无需域名解析。引导 DNS 支持“优先UDP+备用TCP”“优先TCP+备用UDP”“仅UDP”“仅TCP”，默认第一项。

每条线路可填写“远端 DNS”，留空使用 `223.5.5.5`。客户端接管的普通 DNS 查询通过当前 AnyTLS 线路发送，由远端服务连接该 DNS 的 53 端口。优先使用经 UoT 承载的 UDP，失败时通过同一线路改用 TCP。远端 DNS 需从服务端可达，并符合服务端的目标地址限制。

线路默认关闭“允许 IPv6 解析和连接”。关闭时，业务 DNS 返回 IPv4 地址，经线路转发的 IPv6 TCP 和 UDP 请求会被拒绝，远端 DNS 须填 IPv4 地址。开启后可解析及代理 IPv6，服务端容器需要有可用的 IPv6 出站。线路地址的引导解析独立于该开关。

可统一配置上游 HTTP CONNECT 代理，支持无认证和 Basic 认证，所有线路共用。仅能通过上游联网时，优先填写上游代理 IP，避免上游名称依赖本机引导 DNS。

日志级别支持 `info`、`warn`、`error`，默认 `warn`。“设置 → 查看日志”可查看连接诊断、测速及规则更新事件。日志保存在应用私有目录，最多 20 MB，超限时淘汰最早的记录。退出后再次打开应用，保留的日志会标为“上一次运行的日志”，首次点击“连接”时清空旧日志并开始记录。长按文字可选择并复制，点击“清除日志”可手动清空。

# 编译与打包

在 Linux 打包节点以 root 执行。宿主机需要 Docker、Bash、coreutils 和 sed；JDK、Android SDK/NDK、Gradle、Go、图标处理和签名工具均在 Docker 内运行，不需要安装 Android Studio。

构建会使用 Android SDK/NDK，并通过命令行接受其许可，运行前请阅读 [Android SDK 许可](https://developer.android.com/studio/terms)。

```shell
bash build.sh --variant debug
```

入口检测本机及 Docker 节点 CPU 架构。X86-64 节点使用 amd64 容器交叉编译 ARM64；ARM64 Docker 节点先检查 amd64 容器仿真能力，缺失时提示配置 binfmt/QEMU，不自动修改宿主机。远程 Docker 节点使用其实际执行架构；构建上下文通过 Docker 上传，签名和输出的 bind mount 路径需在 Docker 节点同路径可见。

所有镜像阶段基于 `ubuntu:resolute-20261123`，root 制作与执行，APT 使用清华源。使用 `--jobs 2` 调整并行度。

## 构建环境复用

工具链镜像首次生成后保留，每次构建先检查本地是否存在相同配方的镜像。JDK、Go、Gradle、SDK/NDK 及固定版本的 `platform-tools` 安装在工具链镜像中，后续复用时跳过安装。Go 工具链安装包从[南京大学开源镜像站](https://mirror.nju.edu.cn/golang/)下载，并按锁定的 Go 官方 SHA-256 校验。Gradle 安装包从华为云开源镜像站下载，同样按锁定的官方 SHA-256 校验。[华为云 Gradle 镜像目录](https://mirrors.huaweicloud.com/gradle/)

Platform Tools 归档版本及校验值来自 [Android SDK 官方仓库元数据](https://dl.google.com/android/repository/repository2-1.xml)，下载后校验归档和安装版本。

工具版本、下载校验值、工具安装脚本、SDK 代理适配或基础镜像配方改变时生成新的工具链镜像；项目版本、核心版本、应用界面、README 或 Gradle 日志脚本的修改不会触发工具链重建。Debug 与 Release 共用同一套工具链。使用 `--rebuild-base` 强制重建，旧镜像保留，可通过 Docker 手动删除。

BuildKit 分别保留 Go 模块、Go 编译及 Gradle 用户目录缓存，并启用 Gradle 构建缓存，复用适用的依赖和任务结果。首次构建、更换构建节点、清理 Docker 缓存或依赖变化时仍需下载；核心源码、规则快照及仓库元数据检查也可能联网。

入口继承大小写 `http_proxy`、`https_proxy`、`no_proxy`，小写优先，包括显式空值；构建代理覆盖下载、Go 和 Gradle，不写入 APK 配置。基础镜像拉取仍由 Docker daemon/BuildKit 的代理控制。

Gradle 插件和应用依赖优先从阿里云 Google、Central 和 Gradle Plugin 镜像解析，保留对应官方仓库。Go 模块优先从七牛云下载，使用 `GOPROXY=https://goproxy.cn,https://proxy.golang.org,direct`，保留 `GOSUMDB=sum.golang.org` 和模块校验。镜像收到模块缺失响应时，Go 会按顺序查询后备地址。

如需让国内镜像直连，可在已有构建代理排除列表中追加 `maven.aliyun.com,goproxy.cn`。工具链安装包另用 `mirror.nju.edu.cn,mirrors.huaweicloud.com`。

打包日志分别显示源码检出、补丁、Go 模块下载与校验、原生编译、规则下载和 Gradle 阶段。Git 拉取、Go 模块下载和规则快照下载的总超时分别为 5、15、5 分钟。若下载超时，可按报错中的阶段检查构建节点的网络和代理配置，再使用原命令重试。

Gradle 额外显示项目设置读取、项目配置和任务准备阶段，单次运行上限为 30 分钟。超时会报告最后进入的阶段。已有依赖缓存时，可只让 Gradle 离线运行：

```shell
bash build.sh --variant release --gradle-offline
```

此选项仍需正常提供 Release 签名材料。Gradle 所需依赖缺失时会报错，去掉 `--gradle-offline` 可恢复联网解析。源码拉取、Go 模块及规则下载仍走原构建流程。

## 正式 APK 签名

APK 签名用于软件安装和覆盖升级，与线路中的服务器 TLS 证书分别管理。签名文件放在本模块目录之外，仅在离线临时签名容器中只读挂载，不写入镜像层或构建缓存。

环境变量 | 功能说明 | 参数值 | 默认值
---|---|---|---
FLOW_SIGNING_KEYSTORE | 正式签名密钥库 | Docker 节点可见的文件路径 | 无
FLOW_SIGNING_ALIAS | 密钥别名 | 密钥库内的别名 | 无
FLOW_SIGNING_STORE_PASS_FILE | 密钥库密码文件 | 单行密码文件路径 | 无
FLOW_SIGNING_KEY_PASS_FILE | 私钥密码文件 | 单行密码文件路径 | 无

```shell
export FLOW_SIGNING_KEYSTORE=/srv/hmengine-flow-signing/release.jks
export FLOW_SIGNING_ALIAS=release
export FLOW_SIGNING_STORE_PASS_FILE=/srv/hmengine-flow-signing/store.pass
export FLOW_SIGNING_KEY_PASS_FILE=/srv/hmengine-flow-signing/key.pass
bash build.sh --variant release
```

签名容器完成 16KB ZIP 对齐、签名校验、所有原生库的 ARM64 ABI、ELF 与 16KB LOAD 段对齐检查、核心库的 JNI 导出检查及应用 ID/版本/SDK 检查。产物位于 `output/`：

```text
HMengine-Flow-1.0.9-android-arm64.apk
HMengine-Flow-1.0.9-android-arm64.apk.sha256
```

Debug 文件名增加 `-debug`，测试签名密钥保存在 `.cache/signing/debug.jks` 并复用。Debug 与 Release 使用相同应用 ID、不同签名，切换签名不能直接覆盖安装。正式更新使用同一签名密钥并递增版本代码。

## 图标与许可材料

图标源为本目录 `assets/icon.png`，沿用桌面客户端图标，独立保存。构建在 Docker 内自动生成各密度 PNG 和自适应图标，不读取其他模块目录。

发行 APK 的 `assets/THIRD-PARTY-NOTICES.txt` 汇总项目及核心许可证、Go 依赖来源、模块清单和附带的核心修改代码。另随附 AndroidX、Kotlin 和 Coroutines 使用的 Apache 2.0 许可。源码、构建文件和版本锁定均位于本目录。

# 测试

```shell
python3 tests/test_build.py
python3 tests/test_artifacts.py  # 图标检查需要 Pillow
python3 tests/check_core.py --source /path/to/mihomo-source --go /path/to/go
```

入口测试使用替身 Docker，覆盖 CPU 检测、交叉目标、仿真失败、工具链缓存失效边界、代理继承及签名隔离，不执行镜像制作。APK 检查使用构造样本测试多原生库打包、核心库存在及 JNI 校验，并拒绝架构错误或未按 16KB 对齐的原生库。核心专项在临时源码副本中应用补丁，使用普通管道验证导入 fd 的复制及释放，不创建系统 TUN；传入源码应对应锁定版本，可通过 `--jni-header /path/to/jni.h` 额外编译 Go/C 桥接并验证旧任务的取消隔离。构建容器执行 Kotlin 单元测试及 Android Lint，覆盖线路校验、DNS、分流优先级和规则更新事务恢复。

发布验收应在 Android 15 及后续目标系统检查安装、代理授权及撤销、后台/通知栏操作、网络切换、分应用名单、IPv4/IPv6、DNS、证书拒绝、HTTP 上游、UDP over TCP、测速及 4KB/16KB 设备兼容性。
