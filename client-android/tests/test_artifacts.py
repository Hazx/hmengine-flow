"""验证 APK ABI/页对齐拒绝、构建代理参数、规则快照和独立源图标。"""
import importlib.util
from pathlib import Path
import struct
import tempfile
import unittest
import zipfile
import contextlib
import io
import os
import sys
import json
import shlex
import shutil
import subprocess
import runpy
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]

BADGING = (
    "package: name='net.hmacg.hmengine.flow' versionCode='1' versionName='1.0.0' "
    "platformBuildVersionName='16' platformBuildVersionCode='36' compileSdkVersion='36' "
    "compileSdkVersionCodename='16'\n"
    "minSdkVersion:'35'\n"
    "targetSdkVersion:'36'\n"
)


def load(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / 'build' / (name + '.py'))
    module = importlib.util.module_from_spec(spec)
    with patch.object(sys, 'path', [str(ROOT / 'build')] + sys.path):
        spec.loader.exec_module(module)
    return module


class Artifacts(unittest.TestCase):
    def invoke_gradle(self, directory, variant='debug', status=1):
        previous = os.getcwd(); output = io.StringIO()
        try:
            os.chdir(directory)
            with patch('sys.argv', ['gradle.py', variant, '2', 'false']), patch('subprocess.run', return_value=SimpleNamespace(returncode=status)), \
                    patch.dict(os.environ, {'http_proxy': 'http://test-user:test-secret@127.0.0.1:8080'}), \
                    patch.object(sys, 'path', [str(ROOT / 'build')] + sys.path), contextlib.redirect_stdout(output):
                try:
                    runpy.run_path(str(ROOT / 'build/gradle.py'), run_name='__main__')
                except SystemExit as error:
                    return output.getvalue(), error.code
            return output.getvalue(), 0
        finally:
            os.chdir(previous)

    def test_failed_gradle_prints_complete_lint_report_without_proxy_secrets(self):
        with tempfile.TemporaryDirectory() as directory:
            report = Path(directory) / 'app/build/intermediates/lint_intermediate_text_report/debug/lintReportDebug/lint-results-debug.txt'
            report.parent.mkdir(parents=True)
            text = 'first error\nsecond error\n' + 'detail\n' * 100 + 'END OF REPORT\n'
            report.write_text(text, encoding='utf-8')
            output, status = self.invoke_gradle(directory)
            self.assertIn(text, output)
            self.assertIn('退出码 1', str(status))
            self.assertNotIn('test-secret', output + str(status))
            self.assertNotIn('test-user', output + str(status))

    def test_gradle_report_matches_variant_and_does_not_duplicate(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory) / 'app/build/reports'; folder.mkdir(parents=True)
            (folder / 'lint-results-debug.txt').write_text('stale debug report', encoding='utf-8')
            (folder / 'lint-results-release.txt').write_text('release report', encoding='utf-8')
            duplicate = Path(directory) / 'app/build/intermediates/lint_intermediate_text_report/release/lintReportRelease/lint-results-release.txt'
            duplicate.parent.mkdir(parents=True)
            duplicate.write_text('release report', encoding='utf-8')
            output, status = self.invoke_gradle(directory, 'release')
            self.assertNotIn('stale debug', output)
            self.assertEqual(output.count('release report'), 1)

    def test_success_and_non_lint_failure_keep_existing_exit_behavior(self):
        with tempfile.TemporaryDirectory() as directory:
            output, status = self.invoke_gradle(directory)
            self.assertEqual(output, '')
            self.assertIn('退出码 1', str(status))
            folder = Path(directory) / 'app/build/reports'; folder.mkdir(parents=True)
            (folder / 'lint-results-debug.txt').write_text('old lint error', encoding='utf-8')
            output, status = self.invoke_gradle(directory, status=0)
            self.assertEqual(output, ''); self.assertEqual(status, 0)

    def test_gradle_offline_adds_only_the_gradle_flag(self):
        gradle = load('gradle')
        with patch('subprocess.run', return_value=SimpleNamespace(returncode=0)) as run:
            gradle.run_gradle('release', '2', offline=True)
            gradle.run_gradle('release', '2', offline=False)
        offline, online = [call.args[0] for call in run.call_args_list]
        self.assertIn('--offline', offline)
        self.assertEqual([arg for arg in offline if arg != '--offline'], online)
        self.assertTrue(Path(online[online.index('--init-script') + 1]).is_file())
        self.assertEqual(online[-3:], ['testDebugUnitTest', 'lintRelease', 'assembleRelease'])

    @unittest.skipUnless(os.name == 'posix' and shutil.which('timeout'), '需要 GNU timeout')
    def test_gradle_timeout_reports_last_stage_without_proxy_secrets(self):
        gradle = load('gradle')
        with tempfile.TemporaryDirectory() as directory:
            binary = Path(directory) / 'gradle'
            binary.write_text(
                '#!/bin/sh\nprintf "配置项目 :app" > "$HMFLOW_GRADLE_STAGE_FILE"\nexec sleep 10\n',
                encoding='utf-8',
            )
            binary.chmod(0o755)
            stderr = io.StringIO()
            with patch.object(gradle, 'GRADLE_TIMEOUT', '0.2s'), contextlib.redirect_stderr(stderr), \
                    patch.dict(os.environ, {'PATH': directory + os.pathsep + os.environ['PATH'],
                                           'http_proxy': 'http://test-user:test-secret@127.0.0.1:8080'}):
                with self.assertRaises(SystemExit) as result:
                    gradle.run_gradle('release', '2', offline=False)
            self.assertEqual(result.exception.code, 124)
            self.assertIn('最后阶段：配置项目 :app', stderr.getvalue())
            self.assertNotIn('test-secret', stderr.getvalue())
            self.assertNotIn('test-user', stderr.getvalue())

    def test_rule_validation_rejects_html_empty_and_invalid_cidr(self):
        rules = load('rules')
        for name, data in [('cn-domain', b'<html>blocked</html>'), ('cn-ip', b'192.0.2.1/99'), ('cn-domain', b'# empty')]:
            with self.assertRaises(ValueError): rules.validate(name, data)
        self.assertEqual(rules.validate('cn-domain', b'+.example.com\n'), b'+.example.com\n')
        self.assertEqual(rules.validate('cn-ip', b'2001:db8::/32\n'), b'2001:db8::/32\n')

    def test_gradle_proxy_handles_credentials_and_no_proxy(self):
        gradle = load('gradle')
        args = gradle.arguments({'http_proxy': 'http://u%40x:p%3Aq@127.0.0.1:8080', 'no_proxy': '.example.com,localhost,10.0.0.0/8'})
        self.assertIn('-Dhttp.proxyUser=u@x', args); self.assertIn('-Dhttp.proxyPassword=p:q', args)
        self.assertIn('-Dhttp.nonProxyHosts=*.example.com|localhost', args)
        self.assertEqual(gradle.arguments({'HTTP_PROXY': 'http://example.com:88', 'http_proxy': ''}), [])
        with self.assertRaises(ValueError): gradle.arguments({'http_proxy': 'socks5://localhost:1080'})

    @unittest.skipUnless(os.name == 'posix', 'SDK 启动脚本测试在 Linux 执行')
    def test_sdk_uses_base_files_without_application_gradle_launcher(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); scripts = root / 'build'; scripts.mkdir()
            dockerfile = (ROOT / 'build/Dockerfile.base').read_text()
            copy = next(line.split()[1:-1] for line in dockerfile.splitlines() if line.startswith('COPY '))
            for source in copy:
                shutil.copy(ROOT / source, scripts)
            self.assertFalse((scripts / 'gradle.py').exists())
            manager = root / 'sdk/cmdline-tools/latest/bin/sdkmanager'
            manager.parent.mkdir(parents=True)
            manager.write_text('#!/usr/bin/env python3\nimport os,json,sys\nprint(json.dumps({"opts":os.environ["SDKMANAGER_OPTS"],"args":sys.argv[1:]}))\n')
            manager.chmod(0o755)
            env = {**os.environ, 'ANDROID_HOME': str(root / 'sdk'),
                   'http_proxy': 'http://u%40x:p%3Aq@127.0.0.1:8080', 'https_proxy': '',
                   'no_proxy': '.example.com,localhost'}
            result = subprocess.run([sys.executable, str(scripts / 'sdk.py'), '--licenses'],
                                    env=env, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            self.assertEqual(result.returncode, 0, result.stderr)
            captured = json.loads(result.stdout)
            self.assertEqual(captured['args'], ['--licenses'])
            self.assertEqual(shlex.split(captured['opts']), load('gradle').arguments(env))

    def test_gradle_task_cache_has_persistent_user_home(self):
        properties = dict(line.split('=', 1) for line in (ROOT / 'gradle.properties').read_text().splitlines()
                          if '=' in line and not line.lstrip().startswith('#'))
        self.assertEqual(properties.get('org.gradle.caching'), 'true')
        dockerfile = (ROOT / 'build/Dockerfile').read_text()
        self.assertIn('id=hmflow-android-gradle,target=/root/.gradle,sharing=locked', dockerfile)
        self.assertIn('id=hmflow-android-go-modules,target=/root/go/pkg/mod,sharing=locked', dockerfile)
        self.assertIn('id=hmflow-android-go-build,target=/root/.cache/go-build,sharing=locked', dockerfile)

    def elf(self, alignment=16384, machine=183, *, jni=True):
        data = bytearray(256); data[:6] = b'\x7fELF\x02\x01'
        struct.pack_into('<H', data, 18, machine); struct.pack_into('<Q', data, 32, 64)
        struct.pack_into('<HH', data, 54, 56, 1); struct.pack_into('<I', data, 64, 1)
        struct.pack_into('<Q', data, 112, alignment)
        if jni:
            for suffix in ('start', 'stop', 'cancel', 'latency', 'fetch', 'reload'):
                data.extend(('Java_net_hmacg_hmengine_flow_NativeCore_' + suffix + '\0').encode())
        return data

    def apk(self, directory, data, abi='arm64-v8a', *, extra=()):
        path = Path(directory) / 'sample.apk'
        with zipfile.ZipFile(path, 'w') as archive:
            if data is not None:
                archive.writestr('lib/' + abi + '/libhmflow.so', data)
            for name, library in extra:
                archive.writestr(name, library)
            archive.writestr('assets/THIRD-PARTY-NOTICES.txt', 'fixture')
        return path

    def test_apk_rejects_wrong_abi_machine_and_page_alignment(self):
        checker = load('check_apk')
        with tempfile.TemporaryDirectory() as directory:
            checker.check(self.apk(directory, self.elf()))
            for data, abi in [(self.elf(4096), 'arm64-v8a'), (self.elf(machine=62), 'arm64-v8a'), (self.elf(), 'x86_64')]:
                with self.assertRaises(ValueError): checker.check(self.apk(directory, data, abi))

    def test_apk_accepts_aligned_arm64_dependency_without_core_jni(self):
        checker = load('check_apk')
        dependency = ('lib/arm64-v8a/libandroidx.graphics.path.so', self.elf(jni=False))
        with tempfile.TemporaryDirectory() as directory:
            checker.check(self.apk(directory, self.elf(), extra=[dependency]))
            with self.assertRaisesRegex(ValueError, '缺少核心库.*libhmflow'):
                checker.check(self.apk(directory, None, extra=[dependency]))
            with self.assertRaisesRegex(ValueError, 'libhmflow.so.*缺少 JNI'):
                checker.check(self.apk(directory, self.elf(jni=False), extra=[dependency]))

    def test_apk_reports_incompatible_dependency_path(self):
        checker = load('check_apk')
        arm64 = 'lib/arm64-v8a/libdependency.so'
        cases = [
            ('lib/x86_64/libdependency.so', self.elf(machine=62, jni=False), '只支持 arm64-v8a'),
            (arm64, self.elf(machine=62, jni=False), '不是 ARM64 ELF'),
            (arm64, self.elf(alignment=4096, jni=False), '不满足 16KB 对齐'),
            (arm64, self.elf(jni=False)[:80], '程序头表无效'),
        ]
        with tempfile.TemporaryDirectory() as directory:
            for name, data, message in cases:
                with self.subTest(name=name, reason=message):
                    with self.assertRaisesRegex(ValueError, name + '.*' + message):
                        checker.check(self.apk(directory, self.elf(), extra=[(name, data)]))

    def test_apk_metadata_accepts_both_aapt2_min_sdk_labels(self):
        checker = load('check_apk_metadata')
        versions = json.loads((ROOT / 'build/versions.json').read_text(encoding='utf-8'))
        badging = BADGING.replace("versionCode='1'", f"versionCode='{versions['versionCode']}'")
        badging = badging.replace("versionName='1.0.0'", f"versionName='{versions['project']}'")
        for text in (badging, badging.replace('minSdkVersion:', 'sdkVersion:')):
            checker.check(text, versions)

    def test_apk_metadata_cli_reports_missing_and_mismatched_fields(self):
        versions = {'applicationId': 'net.hmacg.hmengine.flow', 'versionCode': 1,
                    'project': '1.0.0', 'minSdk': 35, 'targetSdk': 36}
        badging = BADGING.replace("versionName='1.0.0'", "versionName='1.0.1'")
        badging = badging.replace("targetSdkVersion:'36'\n", "")
        badging += "sdkVersion:'34'\n"
        with tempfile.TemporaryDirectory() as directory:
            versions_file = Path(directory) / 'versions.json'
            badging_file = Path(directory) / 'badging'
            versions_file.write_text(json.dumps(versions), encoding='utf-8')
            badging_file.write_text(badging, encoding='utf-8')
            result = subprocess.run(
                [sys.executable, str(ROOT / 'build/check_apk_metadata.py'), str(versions_file), str(badging_file)],
                capture_output=True, encoding='utf-8', env={**os.environ, 'PYTHONIOENCODING': 'utf-8'},
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("versionName 期望值 1.0.0，实际值 '1.0.1'", result.stderr)
            self.assertIn("minSdkVersion 期望值 35，实际值 '35'、'34'", result.stderr)
            self.assertIn("targetSdkVersion 期望值 36，实际字段缺失", result.stderr)

    def test_icon_generation_uses_local_asset(self):
        try:
            from PIL import Image
        except ImportError:
            self.skipTest('图标检查需要 Pillow')
        import shutil
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); (root / 'assets').mkdir()
            shutil.copy(ROOT / 'assets/icon.png', root / 'assets/icon.png')
            load('icons').generate(root)
            for density, size in [('mdpi', 48), ('xxxhdpi', 192)]:
                with Image.open(root / ('app/src/main/res/mipmap-' + density) / 'ic_launcher.png') as image:
                    self.assertEqual(image.size, (size, size))
            self.assertTrue((root / 'app/src/main/res/mipmap-anydpi-v26/ic_launcher.xml').exists())


if __name__ == '__main__':
    unittest.main()
