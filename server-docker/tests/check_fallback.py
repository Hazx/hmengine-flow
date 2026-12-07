#!/usr/bin/env python3
"""临时复制锁定的 sing-box Git 源码，应用本项目补丁并运行 Go 测试。

仅编译测试程序，不构建 Docker 镜像，不修改传入的源码工作区。
需要 Git、Go（可获取锁定工具链）及 Go 模块网络访问，或已有缓存。
"""
import argparse
from pathlib import Path
import os
import shutil
import subprocess
import tempfile

SERVER = Path(__file__).resolve().parents[1]
PIN = "b5576563db0e9cd475f2140d40c269e99dab0085"
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--source", required=True, type=Path, help="锁定版本的干净 Git 源码目录")
parser.add_argument("--require-bbr", action="store_true", help="缺少原生 BBR socket 支持时测试失败")
args = parser.parse_args()
source = args.source.resolve()
head = subprocess.check_output(["git", "-C", str(source), "rev-parse", "HEAD"], text=True).strip()
if head != PIN or subprocess.check_output(["git", "-C", str(source), "status", "--porcelain"], text=True).strip():
    raise SystemExit("源码必须为指定提交且工作区干净。")
with tempfile.TemporaryDirectory(prefix="hmflow-fallback-tests-") as work:
    target = Path(work) / "source"
    shutil.copytree(source, target, ignore=shutil.ignore_patterns(".git"), symlinks=True)
    tcp_patch = SERVER / "build/patches/tcp-congestion.patch"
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
    helper = target / "internal/hmflowfallback"
    shutil.copytree(SERVER / "build/src/hmflowfallback", helper)
    shutil.copyfile(SERVER / "build/src/hmengine_s3.go", target / "protocol/anytls/hmengine_s3.go")
    shutil.copyfile(SERVER / "build/src/hmengine_udp.go", target / "protocol/anytls/hmengine_udp.go")
    latency_patch = SERVER / "build/patches/anytls-latency.patch"
    subprocess.run(["git", "apply", "--check", str(latency_patch)], cwd=target, check=True)
    subprocess.run(["git", "apply", str(latency_patch)], cwd=target, check=True)
    shutil.copytree(SERVER / "build/src/hmflowlatency", target / "internal/hmflowlatency")
    shutil.copyfile(SERVER / "build/src/hmengine_latency.go", target / "protocol/anytls/hmengine_latency.go")
    shutil.copyfile(SERVER / "tests/go/latency_test.go", target / "internal/hmflowlatency/latency_test.go")
    shutil.copyfile(SERVER / "tests/go/latency_integration_test.go", target / "protocol/anytls/hmengine_latency_test.go")
    shutil.copyfile(SERVER / "tests/go/fallback_test.go", helper / "fallback_test.go")
    shutil.copyfile(SERVER / "tests/go/anytls_integration_test.go", target / "protocol/anytls/hmengine_s3_test.go")
    shutil.copyfile(SERVER / "tests/go/udp_guard_test.go", target / "protocol/anytls/hmengine_udp_test.go")
    env = dict(os.environ)
    env["GOTOOLCHAIN"] = "go1.27.4"
    # CGO-disabled target is also checked; race mode is optional via user's Go tooling.
    env["CGO_ENABLED"] = "0"
    if args.require_bbr:
        env["HM_FLOW_REQUIRE_BBR"] = "1"
    subprocess.run(["go", "test", "-p=2", "-mod=readonly", "-count=1", "-timeout=60s",
                    "./common/hmflowtcp", "./common/dialer", "./common/listener",
                    "./internal/hmflowfallback", "./internal/hmflowlatency", "./protocol/anytls"], cwd=target, env=env, check=True)
