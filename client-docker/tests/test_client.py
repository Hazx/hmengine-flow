#!/usr/bin/env python3
"""在 Linux/WSL 检查客户端参数、配置和构建编排，不构建镜像。

依赖 Python 3、Bash、jq、OpenSSL；--core 可指定带项目补丁的锁定内核进行配置检查。
"""
import argparse
import gzip
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

CLIENT = Path(__file__).resolve().parents[1]
PARSER = argparse.ArgumentParser(description=__doc__)
PARSER.add_argument("--core", type=Path)
ARGS, REST = PARSER.parse_known_args()


class ClientTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        for tool in ("bash", "jq", "openssl"):
            if not shutil.which(tool):
                raise unittest.SkipTest(f"缺少工具：{tool}")
        cls.area = tempfile.TemporaryDirectory(prefix="flow-client-tests-")
        cls.root = Path(cls.area.name)
        cls.flow = cls.root / "flow_client"
        for folder in ("bin", "etc", "certs"):
            (cls.flow / folder).mkdir(parents=True)
        cls.cert = cls.flow / "certs/server.pem"
        subprocess.run(["openssl", "req", "-x509", "-newkey", "ec",
                        "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1",
                        "-subj", "/CN=flow.test", "-addext", "subjectAltName=DNS:flow.test",
                        "-keyout", str(cls.root / "key.pem"), "-out", str(cls.cert)],
                       check=True, capture_output=True)
        shutil.copyfile(CLIENT / "build/etc/client.jq", cls.flow / "etc/client.jq")
        cls.entry = cls.flow / "bin/client.sh"
        cls.entry.write_text((CLIENT / "build/IDR-client-sh").read_text().replace("/flow_client", str(cls.flow)))
        core = cls.flow / "bin/sing-box"
        if ARGS.core:
            core.symlink_to(ARGS.core.resolve())
        else:
            core.write_text('''#!/bin/bash
set -eu
case "$1" in
  check)
    if [[ -n ${MOCK_CONGESTION_ERROR:-} ]] && jq -e 'any(.. | objects; .tcp_congestion_control? == "bbr")' "$3" >/dev/null; then
      echo "HMFLOW_TCP_CONGESTION:$MOCK_CONGESTION_ERROR: sensitive-test-text" >&2
      exit 1
    fi
    jq -e '.inbounds | length == 2' "$3" >/dev/null ;;
  run)
    [[ ! ${FLOW_PASSWORD+x} && ! ${FLOW_LOCAL_PASSWORD+x} && ! ${FLOW_UPSTREAM_HTTP_PASSWORD+x} && ! ${FLOW_PASSWORD_FILE+x} && ! ${FLOW_LOCAL_PASSWORD_FILE+x} && ! ${FLOW_UPSTREAM_HTTP_PASSWORD_FILE+x} ]]
    [[ $(<"$(dirname "$0")/../run/client.pid") == "$$" ]] ;;
  version) echo test-only-core ;;
  *) exit 1 ;;
esac
''')
            core.chmod(0o755)

    @classmethod
    def tearDownClass(cls):
        if hasattr(cls, "area"):
            cls.area.cleanup()

    def env(self, **overrides):
        env = {k: v for k, v in os.environ.items() if not k.startswith("FLOW_")}
        env.update(FLOW_SERVER="203.0.113.10", FLOW_TLS_SERVER_NAME="flow.test",
                   FLOW_TLS_CERT_FILE=str(self.cert), TZ="UTC")
        env.update(overrides)
        return env

    def start(self, env, ok=True, mode="check"):
        result = subprocess.run(["bash", str(self.entry), mode], env=env, text=True, capture_output=True)
        if not ok:
            self.assertNotEqual(result.returncode, 0, result.stdout)
            return result
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads((self.flow / "run/config.json").read_text())

    def test_defaults_and_private_config(self):
        cfg = self.start(self.env(FLOW_PASSWORD="secret"))
        self.assertEqual([i["listen_port"] for i in cfg["inbounds"]], [2079, 2080])
        self.assertEqual([i["type"] for i in cfg["inbounds"]], ["http", "socks"])
        self.assertEqual(cfg["route"]["final"], "anytls-out")
        self.assertEqual(cfg["route"]["rules"], [])
        self.assertEqual(cfg["dns"]["servers"][0]["type"], "tcp")
        self.assertEqual(cfg["dns"]["servers"][0]["server"], "223.5.5.5")
        self.assertEqual(cfg["log"]["level"], "warn")
        self.assertNotIn("tcp_congestion_control", cfg["outbounds"][0])
        self.assertTrue(all("tcp_congestion_control" not in inbound for inbound in cfg["inbounds"]))
        self.assertNotIn("insecure", cfg["outbounds"][0]["tls"])
        self.assertEqual((self.flow / "run").stat().st_mode & 0o777, 0o700)
        self.assertEqual((self.flow / "run/config.json").stat().st_mode & 0o777, 0o600)
        self.assertEqual(list((self.flow / "run").glob(".init.*")), [])

    def test_password_escaping_and_files(self):
        secret = '引号"\\$`\npass'
        cfg = self.start(self.env(FLOW_PASSWORD=secret))
        self.assertEqual(cfg["outbounds"][0]["password"], secret)
        path = self.root / "password"
        path.write_bytes(secret.encode() + b"\r\n")
        cfg = self.start(self.env(FLOW_PASSWORD_FILE=str(path)))
        self.assertEqual(cfg["outbounds"][0]["password"], secret)
        for data in (b"\n", b"has\x00nul"):
            path.write_bytes(data)
            self.start(self.env(FLOW_PASSWORD_FILE=str(path)), ok=False)

    def test_conflicting_secrets(self):
        for extra in ({}, {"FLOW_PASSWORD": ""}, {"FLOW_PASSWORD": "s", "FLOW_PASSWORD_FILE": ""},
                      {"FLOW_PASSWORD": "s", "FLOW_LOCAL_USERNAME": "user"},
                      {"FLOW_PASSWORD": "s", "FLOW_LOCAL_PASSWORD": "pass"},
                      {"FLOW_PASSWORD": "s", "FLOW_LOCAL_USERNAME": "user", "FLOW_LOCAL_PASSWORD": "pass", "FLOW_LOCAL_PASSWORD_FILE": ""}):
            self.start(self.env(**extra), ok=False)

    def test_local_credentials_and_udp_switch(self):
        secret = self.root / "local-password"
        secret.write_text("local-pass\n")
        cfg = self.start(self.env(FLOW_PASSWORD="remote", FLOW_LOCAL_USERNAME="local",
                                  FLOW_LOCAL_PASSWORD_FILE=str(secret), FLOW_UDP_ENABLED="false"))
        for inbound in cfg["inbounds"]:
            self.assertEqual(inbound["users"], [{"username": "local", "password": "local-pass"}])
        self.assertEqual(cfg["route"]["rules"], [{"network": "udp", "action": "reject"}])
        self.start(self.env(FLOW_PASSWORD="s", FLOW_LOCAL_USERNAME="u", FLOW_LOCAL_PASSWORD="中"*86), ok=False)

    def test_tls_modes(self):
        cfg = self.start(self.env(FLOW_PASSWORD="s", FLOW_TLS_TRUST="system", FLOW_TLS_CERT_FILE=""))
        self.assertNotIn("certificate_path", cfg["outbounds"][0]["tls"])
        pin = "A"*43 + "="
        cfg = self.start(self.env(FLOW_PASSWORD="s", FLOW_TLS_TRUST="pin", FLOW_TLS_CERT_FILE="",
                                  FLOW_TLS_PUBLIC_KEY_SHA256=pin))
        self.assertEqual(cfg["outbounds"][0]["tls"]["certificate_public_key_sha256"], [pin])
        for extra in ({"FLOW_TLS_TRUST": "system"}, {"FLOW_TLS_CERT_FILE": ""},
                      {"FLOW_TLS_TRUST": "pin", "FLOW_TLS_CERT_FILE": "", "FLOW_TLS_PUBLIC_KEY_SHA256": "bad"},
                      {"FLOW_TLS_PUBLIC_KEY_SHA256": pin}, {"FLOW_TLS_TRUST": "insecure"}):
            self.start(self.env(FLOW_PASSWORD="s", **extra), ok=False)

    def test_upstream_connect_and_auth(self):
        for auth in ({}, {"FLOW_UPSTREAM_HTTP_USERNAME": "basic", "FLOW_UPSTREAM_HTTP_PASSWORD": "q\"\\$"}):
            cfg = self.start(self.env(FLOW_PASSWORD="s", FLOW_SERVER="server.test",
                FLOW_UPSTREAM_HTTP_SERVER="proxy.test", FLOW_UPSTREAM_HTTP_PORT="3128", **auth))
            self.assertEqual(cfg["outbounds"][0]["detour"], "upstream-http")
            self.assertNotIn("domain_resolver", cfg["outbounds"][0])
            self.assertEqual(cfg["outbounds"][1]["type"], "http")
            self.assertNotIn("tcp_congestion_control", cfg["outbounds"][0])
            self.assertNotIn("tcp_congestion_control", cfg["outbounds"][1])
        for extra in ({"FLOW_UPSTREAM_HTTP_SERVER": "proxy.test"},
                      {"FLOW_UPSTREAM_HTTP_PORT": "3128"},
                      {"FLOW_UPSTREAM_HTTP_SERVER": "proxy.test", "FLOW_UPSTREAM_HTTP_PORT": "3128", "FLOW_UPSTREAM_HTTP_USERNAME": "u"},
                      {"FLOW_UPSTREAM_HTTP_SERVER": "proxy.test", "FLOW_UPSTREAM_HTTP_PORT": "3128", "FLOW_UPSTREAM_HTTP_PASSWORD": "p"}):
            self.start(self.env(FLOW_PASSWORD="s", **extra), ok=False)

    def test_invalid_parameters(self):
        for key, value in (("FLOW_SERVER", ""), ("FLOW_SERVER", "https://server.test"),
                           ("FLOW_SERVER", "300.1.1.1"), ("FLOW_SERVER_PORT", "0080"),
                           ("FLOW_HTTP_PORT", "65536"), ("FLOW_SOCKS_PORT", "2079"),
                           ("FLOW_LISTEN", "localhost"), ("FLOW_DNS_SERVER", "dns.test"),
                           ("FLOW_UDP_ENABLED", "yes"), ("FLOW_LOG_LEVEL", "debug"),
                           ("FLOW_TCP_CONGESTION", "bbr3"), ("FLOW_TCP_CONGESTION", ""),
                           ("FLOW_TLS_MIN_VERSION", "1.1"), ("FLOW_CONNECT_TIMEOUT", "0s"),
                           ("TZ", "../etc/passwd"), ("FLOW_LOCAL_USERNAME", "has:colon")):
            self.start(self.env(FLOW_PASSWORD="s", **{key: value}), ok=False)

    def test_system_congestion_mode(self):
        for extra in ({}, {"FLOW_TCP_CONGESTION": "system"}):
            for proxy in ({}, {"FLOW_UPSTREAM_HTTP_SERVER": "127.0.0.1", "FLOW_UPSTREAM_HTTP_PORT": "3128"}):
                cfg = self.start(self.env(FLOW_PASSWORD="s", MOCK_CONGESTION_ERROR="unsupported", **extra, **proxy))
                self.assertTrue(all("tcp_congestion_control" not in outbound for outbound in cfg["outbounds"]))

    def test_explicit_bbr_congestion_mode(self):
        cfg = self.start(self.env(FLOW_PASSWORD="s", FLOW_TCP_CONGESTION="bbr"))
        self.assertEqual(cfg["outbounds"][0]["tcp_congestion_control"], "bbr")
        cfg = self.start(self.env(FLOW_PASSWORD="s", FLOW_TCP_CONGESTION="bbr",
            FLOW_UPSTREAM_HTTP_SERVER="127.0.0.1", FLOW_UPSTREAM_HTTP_PORT="3128"))
        self.assertNotIn("tcp_congestion_control", cfg["outbounds"][0])
        self.assertEqual(cfg["outbounds"][1]["tcp_congestion_control"], "bbr")
        self.assertTrue(all("tcp_congestion_control" not in inbound for inbound in cfg["inbounds"]))

    @unittest.skipIf(ARGS.core, "错误标记检查使用内核替身")
    def test_congestion_failure_is_sanitized(self):
        for failure in ("permission", "unavailable", "unsupported", "mismatch"):
            result = self.start(self.env(FLOW_PASSWORD="s", FLOW_TCP_CONGESTION="bbr", MOCK_CONGESTION_ERROR=failure), ok=False)
            self.assertIn("bbr", result.stderr)
            self.assertIn("FLOW_TCP_CONGESTION=system", result.stderr)
            self.assertNotIn("sensitive-test-text", result.stderr)

    def test_ipv6_and_custom_ports(self):
        cfg = self.start(self.env(FLOW_PASSWORD="s", FLOW_SERVER="2001:db8::1", FLOW_LISTEN="::",
                                  FLOW_HTTP_PORT="3079", FLOW_SOCKS_PORT="3080"))
        self.assertEqual(cfg["outbounds"][0]["server"], "2001:db8::1")
        self.assertEqual(cfg["inbounds"][1]["listen_port"], 3080)

    @unittest.skipIf(ARGS.core, "真实内核检查不启动服务")
    def test_service_environment_has_no_passwords(self):
        self.start(self.env(FLOW_PASSWORD="s", FLOW_LOCAL_USERNAME="u", FLOW_LOCAL_PASSWORD="p",
            FLOW_UPSTREAM_HTTP_SERVER="127.0.0.1", FLOW_UPSTREAM_HTTP_PORT="3128",
            FLOW_UPSTREAM_HTTP_USERNAME="proxy", FLOW_UPSTREAM_HTTP_PASSWORD="secret"), mode="run")
        self.assertEqual((self.flow / "run/client.pid").stat().st_mode & 0o777, 0o600)

    def test_shell_and_runtime_contents(self):
        for script in [CLIENT / "build.sh", *CLIENT.glob("build/IDR-*-sh")]:
            subprocess.run(["bash", "-n", str(script)], check=True)
        dockerfile = (CLIENT / "build/Dockerfile").read_text()
        self.assertEqual([line.split()[1] for line in dockerfile.splitlines() if line.startswith("FROM ")],
                         ["ubuntu:resolute-20261123"]*2)
        installer = (CLIENT / "build/IDR-imginit-sh").read_text()
        self.assertIn("--no-install-recommends", installer)
        self.assertIn("/var/cache/apt/archives/*", installer)
        self.assertNotIn("openssl", installer)

    def test_build_orchestration(self):
        if os.geteuid() != 0:
            self.skipTest("构建入口要求 root")
        project = self.root / "build-project"
        project.mkdir()
        shutil.copyfile(CLIENT / "build.sh", project / "build.sh")
        tools = self.root / "mock-tools"
        tools.mkdir()
        log = self.root / "docker.log"
        docker = tools / "docker"
        docker.write_text('''#!/bin/bash
set -eu
echo "$*" >> "$MOCK_LOG"
case "$1" in
 info) case "$3" in *OSType*) echo linux ;; *) echo aarch64 ;; esac ;;
 build) [[ $http_proxy == 'http://proxy.test:2079' && $HTTP_PROXY == "$http_proxy" ]] ;;
 save) [[ ${MOCK_SAVE_FAIL:-0} == 0 ]] || exit 9; printf mock-image ;;
 *) exit 99 ;;
esac
''')
        docker.chmod(0o755)
        env = self.env(PATH=f"{tools}:{os.environ['PATH']}", MOCK_LOG=str(log), HTTP_PROXY="http://proxy.test:2079")
        env.pop("http_proxy", None)
        result = subprocess.run(["bash", str(project / "build.sh"), "4"], env=env, capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        archive = project / "output/hmengine-flow-client-1.2-r0-arm64.tar.gz"
        self.assertEqual(gzip.decompress(archive.read_bytes()), b"mock-image")
        self.assertIn("BUILD_JOBS=4", log.read_text())
        self.assertNotIn("proxy.test", log.read_text())
        before = archive.read_bytes()
        env["MOCK_SAVE_FAIL"] = "1"
        result = subprocess.run(["bash", str(project / "build.sh")], env=env, capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(archive.read_bytes(), before)
        self.assertEqual(list((project / "output").glob(".image.*")), [])


if __name__ == "__main__":
    unittest.main(argv=[__file__, *REST], verbosity=2)
