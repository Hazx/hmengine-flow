# HMengine-Flow

HMengine-Flow 是一整套流量代理解决方案，包含 Docker 服务端、Docker 客户端和桌面客户端。客户端与服务端使用 AnyTLS 基于 TCP + TLS 通信，支持经 HTTP CONNECT 代理接入，并通过 TCP 隧道承载 UDP 请求。

本仓库提供代码、构建脚本、配置及使用说明，各模块独立组织和维护。

# 项目组成

模块 | 用途 | 模块说明
---|---|---
server-docker | Docker 形式的 AnyTLS 服务端 | [服务端 README](server-docker/README.md)
client-docker | Docker 形式的 AnyTLS 客户端 | [Docker 客户端 README](client-docker/README.md)
client-gui | 跨平台桌面客户端 | [桌面客户端 README](client-gui/README.md)

# 目录结构

server-docker: Docker 服务端
client-docker: Docker 客户端
client-gui: 桌面客户端

# 项目说明

服务端提供源码编译、镜像打包、环境变量配置、TLS 证书管理、S3 风格 HTTPS 回落和本地健康检查。

Docker 客户端同时提供 HTTP（默认 2079）和 SOCKS5（默认 2080）入口，支持证书导入、公钥固定、本地代理认证、上游 HTTP CONNECT 及 UDP over TCP。两端使用同一镜像仓库，分别通过 `server-1.0-r2` 和 `client-1.0-r1` tag 区分。

具体组件版本、运行参数、构建命令及验证说明见各模块 README。

Docker 两端默认为传输连接选择 `bbr`，配合提供 BBRv3 实现的 Linux 宿主机使用；可通过 `FLOW_TCP_CONGESTION=system` 沿用系统默认。算法选择、出口队列及宿主机配合要求见两端 README 的 BBRv3 说明。

桌面客户端使用 Electron + mihomo，提供多线路、托盘、系统代理、自动更新的规则分流、局域网共享及便携多开。默认在 `2079` 共用 HTTP/SOCKS5 端口；全部构建工作在 Docker 内完成，通过系统和 CPU 架构参数选择 Windows、Linux 或 macOS 的 ZIP 产物，构建工具链镜像保留复用。
