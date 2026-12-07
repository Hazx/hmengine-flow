#!/bin/bash
set -euo pipefail

## HMengine-Flow 服务端：检查环境、源码编译、打包与导出。
## 所有 Docker 阶段均使用 ubuntu:resolute-20261123。
docker_path=hazx
docker_img=hmengine-flow
docker_tag=server-1.2-r0
make_threads=${1:-2}
pwd_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)

die() { echo "[ERROR] $*" >&2; exit 1; }
[[ $# -le 1 && $make_threads =~ ^[1-9][0-9]*$ ]] || die "用法：bash build.sh [编译并行度，默认 2]"
[[ $(uname -s) == Linux ]] || die "请在 Linux 打包节点执行。"
[[ $(id -u) == 0 ]] || die "请以 root 用户执行。"
for tool in docker gzip mktemp; do command -v "$tool" >/dev/null || die "缺少工具：$tool"; done
[[ $(docker info --format '{{.OSType}}') == linux ]] || die "需要 Linux Docker 引擎。"
case "$(docker info --format '{{.Architecture}}')" in
    x86_64|amd64) arch=amd64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) die "仅支持 amd64、arm64 架构。" ;;
esac

## 读取打包节点已导出的代理；小写变量优先（包括显式空值）。
## 使用 Docker 预定义代理参数，代理值不写入项目文件或最终 ENV。
export http_proxy="${http_proxy-${HTTP_PROXY-}}"
export https_proxy="${https_proxy-${HTTPS_PROXY-${http_proxy}}}"
export no_proxy="${no_proxy-${NO_PROXY-}}"
export HTTP_PROXY="$http_proxy" HTTPS_PROXY="$https_proxy" NO_PROXY="$no_proxy"
proxy_args=(--build-arg http_proxy --build-arg https_proxy --build-arg no_proxy
            --build-arg HTTP_PROXY --build-arg HTTPS_PROXY --build-arg NO_PROXY)
export DOCKER_BUILDKIT=1
image_ref="${docker_path}/${docker_img}:${docker_tag}"

echo "[1/3] 准备编译环境：目标 linux/${arch}，并行度 ${make_threads}"
echo "[2/3] 编译内核并打包运行镜像：${image_ref}"
docker build --progress=plain --platform "linux/${arch}" \
    "${proxy_args[@]}" --build-arg "BUILD_JOBS=${make_threads}" \
    --file "$pwd_dir/build/Dockerfile" --tag "$image_ref" "$pwd_dir"

echo "[3/3] 导出镜像文件..."
mkdir -p -- "$pwd_dir/output"
archive="$pwd_dir/output/${docker_img}-${docker_tag}-${arch}.tar.gz"
archive_tmp=$(mktemp "$pwd_dir/output/.image.XXXXXXXX.tar.gz")
trap 'rm -f -- "$archive_tmp"' EXIT
docker save "$image_ref" | gzip -c > "$archive_tmp"
mv -f -- "$archive_tmp" "$archive"
trap - EXIT
echo "Docker 镜像制作完成"
echo "镜像地址：${image_ref}"
echo "镜像文件：${archive}"
echo "成品镜像保留在本地；构建缓存可按需使用 docker builder prune 清理。"
