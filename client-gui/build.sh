#!/bin/bash
set -euo pipefail
## 独立工具链镜像保留在本地，按工具链配方和构建机架构复用。
pwd_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
target_os= target_arch= make_threads=2 rebuild_base=false
die() { echo "[ERROR] $*" >&2; exit 1; }
usage() { echo '用法：bash build.sh --os windows|linux|macos --arch amd64|arm64 [--jobs 2] [--rebuild-base]'; }
while (($#)); do
    case "$1" in
        --os|--arch|--jobs)
            (($# >= 2)) || die "缺少 $1 参数值"
            case "$1" in --os) target_os=$2;; --arch) target_arch=$2;; --jobs) make_threads=$2;; esac
            shift 2 ;;
        --rebuild-base) rebuild_base=true; shift ;;
        -h|--help) usage; exit 0 ;;
        *) usage; die "未知参数：$1" ;;
    esac
done
[[ $target_os =~ ^(windows|linux|macos)$ && $target_arch =~ ^(amd64|arm64)$ && $make_threads =~ ^[1-9][0-9]*$ ]] || { usage; exit 1; }
[[ $(uname -s) == Linux && $(id -u) == 0 ]] || die '请在 Linux Docker 打包节点以 root 执行。'
for tool in docker sha256sum mktemp sed; do command -v "$tool" >/dev/null || die "缺少工具：$tool"; done
[[ $(docker info --format '{{.OSType}}') == linux ]] || die '需要 Linux Docker 引擎。'
case "$(docker info --format '{{.Architecture}}')" in
    amd64|x86_64) host_arch=amd64;; arm64|aarch64) host_arch=arm64;; *) die '构建机仅支持 amd64/arm64。';;
esac
export http_proxy="${http_proxy-${HTTP_PROXY-}}"
export https_proxy="${https_proxy-${HTTPS_PROXY-${http_proxy}}}"
export no_proxy="${no_proxy-${NO_PROXY-}}"
export HTTP_PROXY="$http_proxy" HTTPS_PROXY="$https_proxy" NO_PROXY="$no_proxy" DOCKER_BUILDKIT=1
proxy_args=(--build-arg http_proxy --build-arg https_proxy --build-arg no_proxy --build-arg HTTP_PROXY --build-arg HTTPS_PROXY --build-arg NO_PROXY)
recipe=$({
    cat "$pwd_dir/build/Dockerfile.base" "$pwd_dir/build/IDR-apt-sh" "$pwd_dir/build/IDR-build-base-sh"
    ## 项目版本、Electron、mihomo 和规则数据不改变工具链镜像。
    sed -nE '/"(go|node|appleCodesign|amd64|arm64)"[[:space:]]*:/p' "$pwd_dir/build/versions.json"
} | sha256sum)
recipe=${recipe%% *}
base_image="hazx/hmengine-flow:gui-build-base-${host_arch}-${recipe:0:16}"
if [[ $rebuild_base == false ]] && docker image inspect "$base_image" >/dev/null 2>&1; then
    echo "[1/3] 复用工具链镜像：$base_image"
else
    echo "[1/3] 制作并保留工具链镜像：$base_image"
    base_args=(); [[ $rebuild_base == false ]] || base_args+=(--no-cache --pull)
    docker build --progress=plain --platform "linux/$host_arch" "${proxy_args[@]}" "${base_args[@]}" \
        -f "$pwd_dir/build/Dockerfile.base" -t "$base_image" "$pwd_dir"
fi
package_image="hazx/hmengine-flow:gui-package-${target_os}-${target_arch}"
echo "[2/3] 构建 ${target_os}/${target_arch}，并行度 ${make_threads}"
docker build --progress=plain --platform "linux/$host_arch" "${proxy_args[@]}" \
    --build-arg "BUILDER_IMAGE=$base_image" --build-arg "TARGET_OS=$target_os" \
    --build-arg "TARGET_ARCH=$target_arch" --build-arg "BUILD_JOBS=$make_threads" \
    -f "$pwd_dir/build/Dockerfile" -t "$package_image" "$pwd_dir"
echo '[3/3] 导出 ZIP 及 SHA-256 清单'
mkdir -p "$pwd_dir/output"
export_dir=$(mktemp -d "$pwd_dir/output/.export.XXXXXXXX")
container_id=
cleanup() { [[ -z $container_id ]] || docker rm "$container_id" >/dev/null 2>&1 || true; rmdir "$export_dir" 2>/dev/null || true; }
trap cleanup EXIT
container_id=$(docker create "$package_image" /bin/true)
docker cp "$container_id:/out/." "$export_dir/"
for file in "$export_dir/"*; do mv -f -- "$file" "$pwd_dir/output/"; done
echo "产物目录：$pwd_dir/output"
echo "工具链镜像已保留：$base_image"
echo '可使用 docker image rm <镜像名> 手动删除工具链镜像。'
