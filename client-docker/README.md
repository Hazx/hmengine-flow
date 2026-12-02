# HMengine-Flow Docker 客户端

本目录用于 Docker 形式的 HMengine-Flow 客户端，通过 TCP + TLS / AnyTLS 连接服务端。

[返回项目介绍](../README.md) · [服务端说明](../server-docker/README.md)

# 模块说明

Docker 客户端与服务端共用 `hazx/hmengine-flow` 镜像仓库，通过 `client-<版本号>` tag 区分客户端版本。

## 连接约定

- 配置服务端地址、端口、AnyTLS 密码和 TLS 服务端名称，正常验证证书。
- 连接方式包括直连和 HTTP CONNECT 代理，代理认证形式为无认证或 Basic 认证。
- 处理受限网络中的服务端地址解析，不依赖直连 UDP DNS。
- 与服务端的认证和填充策略协商保持兼容。
- 服务端默认使用随机自签证书，需通过可信管理通道导入证书或公钥指纹，并使用对应的 TLS 服务端名称；默认不跳过证书验证。
- ALPN 留空或使用 `http/1.1`，与服务端 HTTPS 回落的协议保持一致。

# 镜像环境

编译和最终运行均使用 `ubuntu:resolute-20261123` 基础镜像及 root 权限。APT 使用清华大学镜像源，构建阶段读取打包节点导出的代理环境变量。
