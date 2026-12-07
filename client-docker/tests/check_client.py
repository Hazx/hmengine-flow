#!/usr/bin/env python3
"""复制锁定源码，运行真实内核的客户端、服务端和 UDP over TCP 联调。

依赖 Git、Go、Bash、jq；仅编译临时测试程序，不构建 Docker 镜像。
"""
import argparse
import json
import os
from pathlib import Path
import shutil
import re
import subprocess
import tempfile
import zipfile

CLIENT = Path(__file__).resolve().parents[1]
SERVER = CLIENT.parent / "server-docker"
PIN = "b5576563db0e9cd475f2140d40c269e99dab0085"
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--source", required=True, type=Path, help="锁定提交的干净 sing-box Git 源码目录")
parser.add_argument("--run", default=".", help="Go 测试名称正则表达式")
parser.add_argument("--portable-udp", action="store_true", help="仅在测试中使用普通 UDP 读取，适用于不支持优化系统调用的 WSL 1")
parser.add_argument("--require-bbr", action="store_true", help="要求宿主机支持原生 BBR socket 测试，缺少支持时失败")
args = parser.parse_args()
source = args.source.resolve()
head = subprocess.check_output(["git", "-C", str(source), "rev-parse", "HEAD"], text=True).strip()
if head != PIN or subprocess.check_output(["git", "-C", str(source), "status", "--porcelain"], text=True).strip():
    raise SystemExit("源码必须为锁定提交且工作区干净。")
with tempfile.TemporaryDirectory(prefix="hmflow-client-tests-") as directory:
    target = Path(directory) / "source"
    shutil.copytree(source, target, ignore=shutil.ignore_patterns(".git"), symlinks=True)
    tcp_patch = SERVER / "build/patches/tcp-congestion.patch"
    if tcp_patch.read_bytes() != (CLIENT / "build/patches/tcp-congestion.patch").read_bytes():
        raise SystemExit("两端的 TCP 拥塞控制补丁必须一致。")
    for filename in (SERVER / "build/src/hmflowtcp").glob("*.go"):
        if filename.read_bytes() != (CLIENT / "build/src/hmflowtcp" / filename.name).read_bytes():
            raise SystemExit("两端的 TCP 拥塞控制源码必须一致。")
    subprocess.run(["git", "apply", "--check", str(tcp_patch)], cwd=target, check=True)
    subprocess.run(["git", "apply", str(tcp_patch)], cwd=target, check=True)
    shutil.copytree(SERVER / "build/src/hmflowtcp", target / "common/hmflowtcp")
    for filename, destination in (("tcp_congestion_test.go", "common/hmflowtcp/hmengine_test.go"),
                                  ("tcp_dialer_test.go", "common/dialer/hmengine_test.go"),
                                  ("tcp_listener_test.go", "common/listener/hmengine_test.go")):
        shutil.copyfile(SERVER / "tests/go" / filename, target / destination)
    patch = SERVER / "build/patches/anytls-s3-fallback.patch"
    subprocess.run(["git", "apply", "--check", str(patch)], cwd=target, check=True)
    subprocess.run(["git", "apply", str(patch)], cwd=target, check=True)
    shutil.copytree(SERVER / "build/src/hmflowfallback", target / "internal/hmflowfallback")
    for filename in ("hmengine_s3.go", "hmengine_udp.go"):
        shutil.copyfile(SERVER / "build/src" / filename, target / "protocol/anytls" / filename)
    for filename, name in (("anytls_integration_test.go", "hmengine_s3_test.go"), ("udp_guard_test.go", "hmengine_udp_test.go")):
        shutil.copyfile(SERVER / "tests/go" / filename, target / "protocol/anytls" / name)
    shutil.copyfile(SERVER / "tests/go/fallback_test.go", target / "internal/hmflowfallback/fallback_test.go")
    latency_patch = SERVER / "build/patches/anytls-latency.patch"
    subprocess.run(["git", "apply", "--check", str(latency_patch)], cwd=target, check=True)
    subprocess.run(["git", "apply", str(latency_patch)], cwd=target, check=True)
    shutil.copytree(SERVER / "build/src/hmflowlatency", target / "internal/hmflowlatency")
    shutil.copyfile(SERVER / "build/src/hmengine_latency.go", target / "protocol/anytls/hmengine_latency.go")
    shutil.copyfile(SERVER / "tests/go/latency_test.go", target / "internal/hmflowlatency/latency_test.go")
    shutil.copyfile(SERVER / "tests/go/latency_integration_test.go", target / "protocol/anytls/hmengine_latency_test.go")
    shutil.copyfile(CLIENT / "tests/go/client_test.go", target / "protocol/anytls/hmengine_client_test.go")
    helper = target / "internal/hmflowcheck"
    helper.mkdir()
    shutil.copyfile(CLIENT / "build/tools/flow-check.go", helper / "main.go")
    shutil.copyfile(CLIENT / "tests/go/check_test.go", helper / "main_test.go")
    shutil.copyfile(CLIENT / "tests/go/health_test.go", helper / "health_test.go")
    env = dict(os.environ, GOTOOLCHAIN="go1.27.4", CGO_ENABLED="0", HM_FLOW_PROJECT=str(CLIENT.parent))
    env.setdefault("GOMAXPROCS", "2")
    if args.require_bbr:
        env["HM_FLOW_REQUIRE_BBR"] = "1"
    if args.portable_udp:
        env["HM_FLOW_PORTABLE_UDP"] = "1"
        print("测试使用普通 UDP 读取模式，不验证 Linux 优化读取路径。", flush=True)
    module = json.loads(subprocess.check_output(["go", "mod", "download", "-json", "github.com/sagernet/sing"], cwd=target, env=env, text=True))
    expected = re.search(r"^sing_version=(\S+)$", (CLIENT / "build/IDR-buildvar-sh").read_text(), re.M).group(1)
    if module["Version"] != expected:
        raise SystemExit("sing HTTP 依赖版本与锁定值不一致。")
    # 校验要复制的源码与 Go 校验过的模块归档一致，不修改共享模块缓存。
    with zipfile.ZipFile(module["Zip"]) as archive:
        for filename in (Path(module["Dir"]) / "protocol/http").glob("*.go"):
            if filename.name.endswith("_test.go"):
                continue
            archived = f'{module["Path"]}@{module["Version"]}/protocol/http/{filename.name}'
            if filename.read_bytes() != archive.read(archived):
                raise SystemExit("HTTP 源码与模块归档不一致。")
    http_source = target / "common/hmflowhttp"
    shutil.copytree(Path(module["Dir"]) / "protocol/http", http_source, ignore=shutil.ignore_patterns("*_test.go"))
    http_patch = CLIENT / "build/patches/http-lifecycle.patch"
    subprocess.run(["git", "apply", "--check", str(http_patch)], cwd=target, check=True)
    subprocess.run(["git", "apply", str(http_patch)], cwd=target, check=True)
    shutil.copyfile(CLIENT / "tests/go/http_lifecycle_test.go", http_source / "hmengine_test.go")
    subprocess.run(["go", "test", "-p=2", "-mod=readonly", "-count=1", "-timeout=120s", "-v", "-run", args.run,
                    "./common/hmflowtcp", "./common/dialer", "./common/listener",
                    "./common/hmflowhttp", "./internal/hmflowcheck", "./internal/hmflowfallback", "./internal/hmflowlatency", "./protocol/anytls"],
                   cwd=target, env=env, check=True)
