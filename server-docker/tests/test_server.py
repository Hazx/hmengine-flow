#!/usr/bin/env python3
"""在 Linux/WSL 中验证启动配置和构建编排；使用假的 Docker/内核，不构建镜像。

依赖：Python 3、Bash、jq、OpenSSL。可选参数 --core 指向带本项目补丁的
sing-box 二进制，将同时使用真实内核执行配置检查（不启动代理服务）。
"""
import argparse
import gzip
import json
import os
from pathlib import Path
import shutil
import socket
import ssl
import subprocess
import tempfile
import unittest

SERVER = Path(__file__).resolve().parents[1]
PARSER = argparse.ArgumentParser(description=__doc__)
PARSER.add_argument("--core", type=Path)
ARGS, REST = PARSER.parse_known_args()


class ServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        for tool in ("bash", "jq", "openssl"):
            if not shutil.which(tool):
                raise unittest.SkipTest(f"缺少验证工具：{tool}")
        cls.area = tempfile.TemporaryDirectory(prefix="flow-tests-")
        cls.root = Path(cls.area.name)
        cls.flow = cls.root / "flow_server"
        cls.run_dir = cls.flow / "run"
        (cls.flow / "bin").mkdir(parents=True)
        (cls.flow / "etc").mkdir()
        (cls.flow / "certs").mkdir()
        cls.cert = cls.flow / "certs/fullchain.pem"
        cls.key = cls.flow / "certs/privkey.pem"
        subprocess.run([
            "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
            "-days", "1", "-subj", "/CN=flow.example.test", "-keyout", str(cls.key),
            "-out", str(cls.cert),
        ], check=True, capture_output=True)
        shutil.copyfile(SERVER / "build/etc/server.jq", cls.flow / "etc/server.jq")
        shutil.copyfile(SERVER / "build/IDR-cert-sh", cls.flow / "bin/cert.sh")
        original = (SERVER / "build/IDR-server-sh").read_text()
        cls.entry = cls.flow / "bin/server.sh"
        cls.entry.write_text(original.replace("/flow_server", str(cls.flow)))
        cls.fake_core = cls.flow / "bin/sing-box"
        if ARGS.core:
            cls.fake_core.symlink_to(ARGS.core.resolve())
        else:
            cls.fake_core.write_text('''#!/bin/bash
set -eu
case "$1" in
    check)
      if [[ -n ${MOCK_CONGESTION_ERROR:-} ]] && jq -e 'any(.. | objects; .tcp_congestion_control? == "bbr")' "$3" >/dev/null; then
        echo "HMFLOW_TCP_CONGESTION:$MOCK_CONGESTION_ERROR: sensitive-test-text" >&2
        exit 1
      fi
      jq -e '.inbounds[0].type == "anytls" and .inbounds[0].tls.enabled == true' "$3" >/dev/null ;;
    run) [[ ! ${FLOW_PASSWORD+x} && ! ${FLOW_PASSWORD_FILE+x} ]]; [[ $(<"$(dirname "$0")/../run/server.pid") == "$$" ]] ;;
    version) echo 'test-only core' ;;
    *) exit 1 ;;
esac
''')
            cls.fake_core.chmod(0o755)

    @classmethod
    def tearDownClass(cls):
        if hasattr(cls, "area"):
            cls.area.cleanup()

    def env(self, **overrides):
        result = {k: v for k, v in os.environ.items() if not k.startswith("FLOW_")}
        result.update(FLOW_TLS_MODE="file", FLOW_TLS_CERT=str(self.cert),
                      FLOW_TLS_KEY=str(self.key), TZ="UTC")
        result.update(overrides)
        return result

    def start(self, env, mode="check", ok=True):
        result = subprocess.run(["bash", str(self.entry), mode], env=env,
                                text=True, capture_output=True)
        if ok:
            self.assertEqual(result.returncode, 0, result.stderr)
            return json.loads((self.run_dir / "config.json").read_text())
        self.assertNotEqual(result.returncode, 0)
        return result

    def test_shell_syntax(self):
        for script in [SERVER / "build.sh", *SERVER.glob("build/IDR-*-sh")]:
            subprocess.run(["bash", "-n", str(script)], check=True)

    def test_secret_escaping_and_tcp_routes(self):
        password = 'quotes" slash\\ dollar$ backtick`\n中文'
        cfg = self.start(self.env(FLOW_PASSWORD=password))
        self.assertEqual(cfg["inbounds"][0]["users"][0]["password"], password)
        self.assertEqual(cfg["dns"]["servers"][0]["type"], "tcp")
        rules = cfg["route"]["rules"]
        self.assertEqual(rules[0]["action"], "resolve")
        self.assertTrue(rules[1]["ip_is_private"])
        self.assertNotIn("padding_scheme", cfg["inbounds"][0])
        self.assertTrue(cfg["inbounds"][0]["s3_fallback"]["enabled"])
        self.assertNotIn("tcp_congestion_control", cfg["inbounds"][0])
        self.assertNotIn("tcp_congestion_control", cfg["outbounds"][0])
        self.assertEqual(cfg["inbounds"][0]["tls"]["alpn"], ["http/1.1"])
        self.assertEqual((self.run_dir / "config.json").stat().st_mode & 0o777, 0o600)

    def test_udp_switch(self):
        cfg = self.start(self.env(FLOW_PASSWORD="test", FLOW_UDP_ENABLED="false"))
        self.assertEqual(cfg["route"]["rules"][0], {"network": "udp", "action": "reject"})
        self.start(self.env(FLOW_PASSWORD="test", FLOW_UDP_ENABLED="invalid"), ok=False)

    def test_private_latency_switch(self):
        cfg = self.start(self.env(FLOW_PASSWORD="test"))
        self.assertTrue(cfg["inbounds"][0]["latency_probe"])
        cfg = self.start(self.env(FLOW_PASSWORD="test", FLOW_LATENCY_ENABLED="false"))
        self.assertFalse(cfg["inbounds"][0]["latency_probe"])
        cfg = self.start(self.env(FLOW_PASSWORD="test", FLOW_FALLBACK_ENABLED="false"))
        self.assertTrue(cfg["inbounds"][0]["latency_probe"])
        self.assertNotIn("s3_fallback", cfg["inbounds"][0])
        self.start(self.env(FLOW_PASSWORD="test", FLOW_LATENCY_ENABLED="invalid"), ok=False)

    def test_system_congestion_mode(self):
        for extra in ({}, {"FLOW_TCP_CONGESTION": "system"}):
            cfg = self.start(self.env(FLOW_PASSWORD="test", MOCK_CONGESTION_ERROR="unsupported", **extra))
            self.assertNotIn("tcp_congestion_control", cfg["inbounds"][0])
            self.assertNotIn("tcp_congestion_control", cfg["outbounds"][0])
        for invalid in ("bbr3", "", "cubic"):
            self.start(self.env(FLOW_PASSWORD="test", FLOW_TCP_CONGESTION=invalid), ok=False)

    def test_explicit_bbr_congestion_mode(self):
        cfg = self.start(self.env(FLOW_PASSWORD="test", FLOW_TCP_CONGESTION="bbr"))
        self.assertEqual(cfg["inbounds"][0]["tcp_congestion_control"], "bbr")
        self.assertEqual(cfg["outbounds"][0]["tcp_congestion_control"], "bbr")

    @unittest.skipIf(ARGS.core, "错误标记检查使用内核替身")
    def test_congestion_failure_is_sanitized(self):
        for failure in ("permission", "unavailable", "unsupported", "mismatch"):
            result = self.start(self.env(FLOW_PASSWORD="test", FLOW_TCP_CONGESTION="bbr", MOCK_CONGESTION_ERROR=failure), ok=False)
            self.assertIn("bbr", result.stderr)
            self.assertIn("FLOW_TCP_CONGESTION=system", result.stderr)
            self.assertNotIn("sensitive-test-text", result.stderr)

    def test_self_signed_identity_is_reused(self):
        directory = self.root / "generated-certs"
        cert, key = directory / "fullchain.pem", directory / "privkey.pem"
        env = self.env(FLOW_PASSWORD="test", FLOW_TLS_MODE="self_signed",
                       FLOW_TLS_CERT=str(cert), FLOW_TLS_KEY=str(key))
        self.start(env)
        identity = json.loads((directory / "identity.json").read_text())
        self.assertRegex(identity["server_name"], r"^s3-[0-9a-f]{16}\.internal$")
        self.assertRegex(identity["host_id"], r"^[0-9a-f]{64}$")
        self.assertEqual(len(identity["certificate_public_key_sha256"]), 44)
        self.assertEqual(key.stat().st_mode & 0o777, 0o600)
        first = (cert.read_bytes(), key.read_bytes(), (directory / "identity.json").read_bytes())
        self.start(env)
        self.assertEqual(first, (cert.read_bytes(), key.read_bytes(), (directory / "identity.json").read_bytes()))
        wrong_name = dict(env, FLOW_TLS_SERVER_NAME="wrong.example.test")
        self.start(wrong_name, ok=False)

    def test_self_signed_instances_differ(self):
        identities = []
        for index in range(2):
            directory = self.root / f"instance-{index}"
            self.start(self.env(FLOW_PASSWORD="test", FLOW_TLS_MODE="self_signed",
                FLOW_TLS_CERT=str(directory / "fullchain.pem"), FLOW_TLS_KEY=str(directory / "privkey.pem")))
            identities.append(json.loads((directory / "identity.json").read_text()))
        for field in ("server_name", "host_id", "certificate_public_key_sha256"):
            self.assertNotEqual(identities[0][field], identities[1][field])

    def test_self_signed_validity_and_country(self):
        directory = self.root / "custom-certificate-options"
        cert, key = directory / "fullchain.pem", directory / "privkey.pem"
        env = self.env(FLOW_PASSWORD="test", FLOW_TLS_MODE="self_signed",
                       FLOW_TLS_CERT=str(cert), FLOW_TLS_KEY=str(key),
                       FLOW_TLS_VALID_DAYS="730", FLOW_TLS_COUNTRY="cn")
        self.start(env)
        subject = subprocess.check_output([
            "openssl", "x509", "-in", str(cert), "-noout", "-subject", "-nameopt", "RFC2253"
        ], text=True)
        self.assertIn("C=CN", subject)
        dates = subprocess.check_output([
            "openssl", "x509", "-in", str(cert), "-noout", "-dates"
        ], text=True).splitlines()
        values = dict(line.split("=", 1) for line in dates)
        seconds = ssl.cert_time_to_seconds(values["notAfter"]) - ssl.cert_time_to_seconds(values["notBefore"])
        self.assertEqual(seconds, 730 * 86400)
        original = (cert.read_bytes(), key.read_bytes())
        self.start(dict(env, FLOW_TLS_VALID_DAYS="365", FLOW_TLS_COUNTRY="US"))
        self.assertEqual(original, (cert.read_bytes(), key.read_bytes()))

    def test_invalid_self_signed_options(self):
        for key, value in (("FLOW_TLS_VALID_DAYS", "0"), ("FLOW_TLS_VALID_DAYS", "-1"),
                           ("FLOW_TLS_VALID_DAYS", "36501"), ("FLOW_TLS_VALID_DAYS", "abc"),
                           ("FLOW_TLS_COUNTRY", ""), ("FLOW_TLS_COUNTRY", "CHN"),
                           ("FLOW_TLS_COUNTRY", "CN/O=Injected")):
            self.start(self.env(FLOW_PASSWORD="test", FLOW_TLS_MODE="self_signed", **{key: value}), ok=False)
        self.start(self.env(FLOW_PASSWORD="test", FLOW_TLS_MODE="file",
                            FLOW_TLS_VALID_DAYS="invalid", FLOW_TLS_COUNTRY="invalid"))

    def test_external_certificates_and_optional_fallback(self):
        self.assertFalse((self.cert.parent / "identity.json").exists())
        cfg = self.start(self.env(FLOW_PASSWORD="test", FLOW_FALLBACK_ENABLED="false"))
        self.assertNotIn("s3_fallback", cfg["inbounds"][0])
        self.assertTrue((self.run_dir / "identity.json").is_file())
        self.assertFalse((self.cert.parent / "identity.json").exists())

    def test_password_file_crlf(self):
        secret = self.root / "secret.txt"
        secret.write_bytes(b'a"b\\c$\r\n')
        cfg = self.start(self.env(FLOW_PASSWORD_FILE=str(secret)))
        self.assertEqual(cfg["inbounds"][0]["users"][0]["password"], 'a"b\\c$')

    def test_invalid_secret_file_and_multiple_documents(self):
        secret = self.root / "bad-secret.txt"
        for content in (b"\n", b"ab\x00cd\n"):
            secret.write_bytes(content)
            self.start(self.env(FLOW_PASSWORD_FILE=str(secret)), ok=False)
        users = self.root / "multiple-users.json"
        users.write_text('[{"name":"one","password":"p"}]\n[{"name":"two","password":"q"}]')
        self.start(self.env(FLOW_USERS_FILE=str(users)), ok=False)

    def test_conflicting_or_missing_auth(self):
        for extra in ({}, {"FLOW_PASSWORD": ""},
                      {"FLOW_PASSWORD": "test", "FLOW_PASSWORD_FILE": ""}):
            self.start(self.env(**extra), ok=False)

    def test_invalid_parameters(self):
        for key, value in (("FLOW_PORT", "65536"), ("FLOW_PORT", "0080"),
                           ("FLOW_DNS_SERVER", "dns.example.test"),
                           ("FLOW_DNS_SERVER", "1.1.1.999"),
                           ("FLOW_DNS_SERVER", "01.1.1.1"),
                           ("FLOW_DNS_SERVER", "::::"),
                           ("FLOW_DNS_SERVER", "1:2:3:4:5:6:7:8:9"),
                           ("FLOW_LISTEN", "localhost"),
                           ("FLOW_TLS_MODE", "invalid"),
                           ("FLOW_FALLBACK_ENABLED", "yes"),
                           ("FLOW_CONNECT_TIMEOUT", "0s"),
                           ("FLOW_LOG_LEVEL", "verbose"), ("TZ", "../etc/passwd")):
            self.start(self.env(FLOW_PASSWORD="test", **{key: value}), ok=False)

    def test_ipv6_configuration(self):
        cfg = self.start(self.env(FLOW_PASSWORD="test", FLOW_LISTEN="::",
                                 FLOW_DNS_SERVER="2001:4860:4860::8888"))
        self.assertEqual(cfg["inbounds"][0]["listen"], "::")
        self.assertEqual(cfg["dns"]["servers"][0]["server"], "2001:4860:4860::8888")

    def test_users_and_padding(self):
        users = self.root / "users.json"
        users.write_text(json.dumps([{"name": "one", "password": "first"},
                                     {"name": "two", "password": "second"}]))
        cfg = self.start(self.env(FLOW_USERS_FILE=str(users),
            FLOW_PADDING_FILE=str(SERVER / "build/etc/padding.example.json")))
        self.assertEqual(len(cfg["inbounds"][0]["users"]), 2)
        self.assertEqual(cfg["inbounds"][0]["padding_scheme"][0], "stop=8")
        for invalid in ([{"name": "a", "password": "same"}, {"name": "b", "password": "same"}],
                        [], [{"name": "a", "password": ""}], [{"name": "a", "password": "p", "extra": 1}]):
            users.write_text(json.dumps(invalid))
            self.start(self.env(FLOW_USERS_FILE=str(users)), ok=False)

    def test_mismatched_certificate(self):
        wrong = self.root / "wrong.key"
        subprocess.run(["openssl", "genpkey", "-algorithm", "RSA", "-out", str(wrong),
                        "-pkeyopt", "rsa_keygen_bits:2048"], check=True, capture_output=True)
        self.start(self.env(FLOW_PASSWORD="test", FLOW_TLS_KEY=str(wrong)), ok=False)

    @unittest.skipIf(ARGS.core, "真实内核验证仅执行 check，不启动服务")
    def test_no_password_in_service_environment(self):
        self.start(self.env(FLOW_PASSWORD="secret-value"), mode="run")

    def test_only_ubuntu_bases_and_minimal_runtime(self):
        dockerfile = (SERVER / "build/Dockerfile").read_text()
        bases = [line.split()[1] for line in dockerfile.splitlines() if line.startswith("FROM ")]
        self.assertEqual(bases, ["ubuntu:resolute-20261123"] * 2)
        runtime = dockerfile.split("AS runtime", 1)[1]
        self.assertNotIn("COPY build/IDR-imginit", runtime)
        self.assertIn("USER root", runtime)
        for installer in ("IDR-imginit-sh", "IDR-build-base-sh"):
            text = (SERVER / "build" / installer).read_text()
            self.assertIn("--no-install-recommends", text)
            self.assertIn("/var/lib/apt/lists/*", text)
            self.assertIn("/var/cache/apt/archives/*", text)

    def test_healthcheck_rejects_untracked_listener(self):
        self.run_dir.mkdir(exist_ok=True)
        script = self.root / "healthcheck.sh"
        script.write_text((SERVER / "build/IDR-healthcheck-sh").read_text().replace(
            "/flow_server", str(self.flow)))
        listener = socket.socket()
        try:
            listener.bind(("127.0.0.1", 0))
            listener.listen(1)
            port = listener.getsockname()[1]
            (self.run_dir / "config.json").write_text(json.dumps({
                "inbounds": [{"listen": "0.0.0.0", "listen_port": port}]}))
            result = subprocess.run(["bash", str(script)], capture_output=True)
            self.assertNotEqual(result.returncode, 0)
        finally:
            listener.close()
        result = subprocess.run(["bash", str(script)], capture_output=True)
        self.assertNotEqual(result.returncode, 0)

    def test_build_orchestration_without_docker(self):
        if os.geteuid() != 0:
            self.skipTest("构建入口按项目约定要求 root")
        project = self.root / "build-project"
        project.mkdir(exist_ok=True)
        shutil.copyfile(SERVER / "build.sh", project / "build.sh")
        tools = self.root / "mock-tools"
        tools.mkdir(exist_ok=True)
        log = self.root / "docker.log"
        docker = tools / "docker"
        docker.write_text('''#!/bin/bash
set -eu
echo "$*" >> "$MOCK_LOG"
case "$1" in
    info) case "$3" in *OSType*) echo linux ;; *) echo aarch64 ;; esac ;;
    build) [[ $http_proxy == 'http://proxy.example.test:8080' && $HTTP_PROXY == "$http_proxy" ]] ;;
    save) [[ ${MOCK_SAVE_FAIL:-0} == 0 ]] || exit 9; printf 'mock-image' ;;
    *) exit 99 ;;
esac
''')
        docker.chmod(0o755)
        env = self.env(PATH=f"{tools}:{os.environ['PATH']}", MOCK_LOG=str(log),
                       HTTP_PROXY="http://proxy.example.test:8080")
        env.pop("http_proxy", None)
        result = subprocess.run(["bash", str(project / "build.sh"), "4"],
                                env=env, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        archive = project / "output/hmengine-flow-server-1.2-r0-arm64.tar.gz"
        self.assertEqual(gzip.decompress(archive.read_bytes()), b"mock-image")
        calls = log.read_text()
        self.assertIn("--platform linux/arm64", calls)
        self.assertIn("BUILD_JOBS=4", calls)
        self.assertNotIn("proxy.example.test", calls)
        before = archive.read_bytes()
        env["MOCK_SAVE_FAIL"] = "1"
        failed = subprocess.run(["bash", str(project / "build.sh")], env=env, capture_output=True)
        self.assertNotEqual(failed.returncode, 0)
        self.assertEqual(archive.read_bytes(), before)
        self.assertEqual(list((project / "output").glob(".image.*")), [])


if __name__ == "__main__":
    unittest.main(argv=[__file__, *REST], verbosity=2)
