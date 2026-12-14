#!/bin/bash
set -euo pipefail
pwd_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
variant=debug make_threads=2 rebuild_base=false gradle_offline=false
die() { echo "[ERROR] $*" >&2; exit 1; }
usage() { echo '用法：bash build.sh [--variant debug|release] [--jobs 2] [--gradle-offline] [--rebuild-base]'; }
while (($#)); do
    case "$1" in
        --variant|--jobs)
            (($# >= 2)) || die "缺少 $1 参数值"
            case "$1" in --variant) variant=$2;; --jobs) make_threads=$2;; esac; shift 2;;
        --rebuild-base) rebuild_base=true; shift;;
        --gradle-offline) gradle_offline=true; shift;;
        -h|--help) usage; exit 0;;
        *) usage; die "未知参数：$1";;
    esac
done
[[ $variant =~ ^(debug|release)$ && $make_threads =~ ^[1-9][0-9]*$ ]] || { usage; exit 1; }
[[ $(uname -s) == Linux && $(id -u) == 0 ]] || die '请在 Linux 打包节点以 root 执行。'
for tool in docker sha256sum mktemp realpath sed grep sort; do command -v "$tool" >/dev/null || die "缺少工具：$tool"; done
case "$(uname -m)" in x86_64|amd64) machine_arch=amd64;; aarch64|arm64) machine_arch=arm64;; *) die '本机 CPU 架构仅支持 X86-64 或 ARM64。';; esac
[[ $(docker info --format '{{.OSType}}') == linux ]] || die '需要 Linux Docker 引擎。'
case "$(docker info --format '{{.Architecture}}')" in x86_64|amd64) engine_arch=amd64;; aarch64|arm64) engine_arch=arm64;; *) die 'Docker 执行节点架构仅支持 amd64 或 arm64。';; esac
echo "本机：$machine_arch；Docker 执行节点：$engine_arch；工具链：linux/amd64；目标 ABI：arm64-v8a。"
export http_proxy="${http_proxy-${HTTP_PROXY-}}" https_proxy="${https_proxy-${HTTPS_PROXY-${http_proxy-${HTTP_PROXY-}}}}" no_proxy="${no_proxy-${NO_PROXY-}}"
export HTTP_PROXY="$http_proxy" HTTPS_PROXY="$https_proxy" NO_PROXY="$no_proxy" DOCKER_BUILDKIT=1
proxy_args=(--build-arg http_proxy --build-arg https_proxy --build-arg no_proxy --build-arg HTTP_PROXY --build-arg HTTPS_PROXY --build-arg NO_PROXY)
if [[ $variant == release ]]; then
    [[ -f ${FLOW_SIGNING_KEYSTORE:-} && -f ${FLOW_SIGNING_STORE_PASS_FILE:-} && -f ${FLOW_SIGNING_KEY_PASS_FILE:-} && -n ${FLOW_SIGNING_ALIAS:-} ]] || die 'release 需要 FLOW_SIGNING_KEYSTORE、FLOW_SIGNING_ALIAS、FLOW_SIGNING_STORE_PASS_FILE、FLOW_SIGNING_KEY_PASS_FILE。'
    for name in KEYSTORE STORE_PASS_FILE KEY_PASS_FILE; do
        variable="FLOW_SIGNING_$name"; signing_path=$(realpath -- "${!variable}")
        signing_input=$(realpath -ms -- "${!variable}")
        [[ $signing_input != "$pwd_dir"/* ]] || die '签名文件必须放在 client-android 构建上下文之外。'
        [[ $signing_path != "$pwd_dir"/* ]] || die '签名文件必须放在 client-android 构建上下文之外。'
    done
fi
if [[ $engine_arch == arm64 ]]; then
    docker run --rm --platform linux/amd64 ubuntu:resolute-20261123 /bin/true >/dev/null 2>&1 || die 'Docker 节点无法执行 amd64 容器，请先配置 binfmt/QEMU 仿真。'
fi
recipe=$({
    cat "$pwd_dir/build/Dockerfile.base" "$pwd_dir/build/IDR-apt-sh" "$pwd_dir/build/IDR-build-base-sh" "$pwd_dir/build/proxy.py" "$pwd_dir/build/sdk.py"
    grep -oE '"(go|amd64|gradle|gradleSha256|commandLineTools|commandLineToolsSha1|platformTools|platformToolsSha1|compileSdk|buildTools|ndk|jdk)"[[:space:]]*:[[:space:]]*("[^"]*"|[0-9]+)' "$pwd_dir/build/versions.json" |
        sed -E 's/[[:space:]]*:[[:space:]]*/:/g' | LC_ALL=C sort
} | sha256sum); recipe=${recipe%% *}
base_image="hazx/hmengine-flow:android-build-base-amd64-${recipe:0:16}"
if [[ $rebuild_base == false ]] && docker image inspect "$base_image" >/dev/null 2>&1; then
    echo "[1/3] 复用工具链镜像：$base_image"
else
    echo "[1/3] 制作并保留工具链镜像：$base_image"
    base_args=(); [[ $rebuild_base == false ]] || base_args+=(--no-cache --pull)
    docker build --progress=plain --platform linux/amd64 "${proxy_args[@]}" "${base_args[@]}" -f "$pwd_dir/build/Dockerfile.base" -t "$base_image" "$pwd_dir"
fi
echo "[2/3] 交叉编译 Android ARM64，${variant}，并行度 ${make_threads}"
package_image="hazx/hmengine-flow:android-package-${variant}"
docker build --progress=plain --platform linux/amd64 "${proxy_args[@]}" --build-arg "BUILDER_IMAGE=$base_image" \
    --build-arg "BUILD_VARIANT=$variant" --build-arg "BUILD_JOBS=$make_threads" \
    --build-arg "GRADLE_OFFLINE=$gradle_offline" -f "$pwd_dir/build/Dockerfile" -t "$package_image" "$pwd_dir"
echo '[3/3] 在容器内签名、校验并导出 APK'
mkdir -p "$pwd_dir/output" "$pwd_dir/.cache/signing"
sign_args=()
if [[ $variant == release ]]; then
    for name in KEYSTORE STORE_PASS_FILE KEY_PASS_FILE; do
        variable="FLOW_SIGNING_$name"; path_value=${!variable}
        [[ $path_value == /* ]] || path_value="$PWD/$path_value"
        case "$name" in KEYSTORE) destination=release.jks;; STORE_PASS_FILE) destination=store.pass;; KEY_PASS_FILE) destination=key.pass;; esac
        sign_args+=(--mount "type=bind,source=$path_value,target=/signing/$destination,readonly")
    done
    sign_args+=(-e FLOW_SIGNING_ALIAS)
else
    sign_args+=(--mount "type=bind,source=$pwd_dir/.cache/signing,target=/signing")
fi
docker run --rm --platform linux/amd64 --network none "${sign_args[@]}" --mount "type=bind,source=$pwd_dir/output,target=/export" "$package_image" bash build/IDR-sign-sh "$variant"
echo "产物目录：$pwd_dir/output"
echo "工具链镜像已保留：$base_image"
