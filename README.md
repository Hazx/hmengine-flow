# HMengine-Flow

HMengine-Flow 是一整套流量代理解决方案，包含 Docker 服务端、Docker 客户端和桌面客户端。客户端与服务端使用 AnyTLS 基于 TCP + TLS 通信，面向包含 HTTP CONNECT 代理的网络场景，不依赖 UDP 通信。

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

具体组件版本、运行参数、构建命令及验证说明见各模块 README。
