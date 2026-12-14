"""使用替身 Docker 验证构建入口；不制作镜像或 APK。"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


@unittest.skipUnless(os.name == 'posix', '构建入口测试在 Linux 执行')
class BuildEntry(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='hmflow-android-')
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name)
        self.project = self.home / '独立 Android 目录'
        self.project.mkdir()
        shutil.copy(ROOT / 'build.sh', self.project)
        shutil.copytree(ROOT / 'build', self.project / 'build')
        bin = self.home / 'bin'; bin.mkdir()
        for name, content in {
            'uname': '#!/bin/sh\nif [ "$1" = -s ];then echo Linux;else echo "${MOCK_MACHINE:-x86_64}";fi\n',
            'id': '#!/bin/sh\necho 0\n',
            'docker': '''#!/usr/bin/env python3
import json,os,pathlib,sys
args=sys.argv[1:];home=pathlib.Path(os.environ['MOCK_HOME'])
with (home/'calls').open('a') as out:out.write(json.dumps({'args':args,'proxy':os.environ.get('http_proxy')})+'\\n')
if args[0]=='info':print('linux' if 'OSType' in args[-1] else os.environ.get('MOCK_ENGINE','x86_64'))
elif args[:2]==['image','inspect']:
 images=json.loads((home/'base').read_text()) if (home/'base').exists() else []
 sys.exit(0 if args[-1] in images else 1)
elif args[0]=='build':
 if any('Dockerfile.base' in a for a in args):
  images=json.loads((home/'base').read_text()) if (home/'base').exists() else []
  (home/'base').write_text(json.dumps(images+[args[args.index('-t')+1]]))
elif args[0]=='run':
 if '/bin/true' in args:sys.exit(int(os.environ.get('MOCK_EMULATION_ERROR','0')))
'''
        }.items():
            p = bin / name; p.write_text(content); p.chmod(0o755)
        self.env = {**os.environ, 'PATH': str(bin) + ':' + os.environ['PATH'], 'MOCK_HOME': str(self.home)}

    def run_entry(self, *args):
        return subprocess.run(['bash', str(self.project / 'build.sh'), *args], env=self.env, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)

    def calls(self):
        return [json.loads(row) for row in (self.home / 'calls').read_text().splitlines()]

    def test_x86_cross_build_and_base_reuse(self):
        first = self.run_entry(); self.assertEqual(first.returncode, 0, first.stdout)
        self.assertIn('目标 ABI：arm64-v8a', first.stdout)
        second = self.run_entry(); self.assertEqual(second.returncode, 0, second.stdout)
        builds = [c['args'] for c in self.calls() if c['args'][0] == 'build']
        self.assertEqual(sum(any('Dockerfile.base' in a for a in c) for c in builds), 1)
        self.assertTrue(all('linux/amd64' in c for c in builds))
        self.assertFalse(any(c['args'][:2] == ['image', 'rm'] for c in self.calls()))

    def test_arm64_checks_emulation(self):
        self.env.update(MOCK_MACHINE='aarch64', MOCK_ENGINE='arm64')
        result = self.run_entry(); self.assertEqual(result.returncode, 0, result.stdout)
        self.assertTrue(any('/bin/true' in c['args'] for c in self.calls()))
        self.env['MOCK_EMULATION_ERROR'] = '1'
        before = len(self.calls()); result = self.run_entry(); self.assertNotEqual(result.returncode, 0)
        self.assertIn('binfmt/QEMU', result.stdout)
        self.assertFalse(any(c['args'][0] == 'build' for c in self.calls()[before:]))

    def test_actual_docker_platform_is_used(self):
        self.env['MOCK_MACHINE'] = 'aarch64'; self.env['MOCK_ENGINE'] = 'amd64'
        self.assertEqual(self.run_entry().returncode, 0)
        self.assertFalse(any('/bin/true' in c['args'] for c in self.calls()))

    def test_proxy_inheritance_and_explicit_empty(self):
        self.env.update(HTTP_PROXY='http://127.0.0.1:8080', http_proxy='')
        self.assertEqual(self.run_entry().returncode, 0)
        self.assertTrue(all(c['proxy'] == '' for c in self.calls()))

    def test_gradle_offline_only_changes_package_build_and_reuses_toolchain(self):
        self.assertEqual(self.run_entry().returncode, 0)
        result = self.run_entry('--gradle-offline')
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertEqual(len(self.base_builds()), 1)
        self.assertEqual(len(set(self.base_names())), 1)
        self.assertNotIn('GRADLE_OFFLINE', ' '.join(self.base_builds()[0]['args']))
        packages = [c['args'] for c in self.calls()
                    if c['args'][0] == 'build' and any(a.endswith('/build/Dockerfile') for a in c['args'])]
        self.assertEqual(len(packages), 2)
        self.assertIn('GRADLE_OFFLINE=false', packages[0])
        self.assertIn('GRADLE_OFFLINE=true', packages[1])

    def test_release_secrets_only_mount_during_signing(self):
        self.assertNotEqual(self.run_entry('--variant', 'release').returncode, 0)
        for name in ['KEYSTORE', 'STORE_PASS_FILE', 'KEY_PASS_FILE']:
            p = self.home / name; p.write_text('private-test-input')
            self.env['FLOW_SIGNING_' + name] = str(p)
        self.env['FLOW_SIGNING_ALIAS'] = 'release'
        result = self.run_entry('--variant', 'release'); self.assertEqual(result.returncode, 0, result.stdout)
        builds = [c['args'] for c in self.calls() if c['args'][0] == 'build']
        self.assertFalse(any('FLOW_SIGNING' in ' '.join(c) or 'private-test-input' in ' '.join(c) for c in builds))
        sign = self.calls()[-1]['args']; self.assertIn('none', sign)
        self.assertEqual(sum('readonly' in a for a in sign), 3)

    def test_rebuild_and_invalid_arguments(self):
        self.assertEqual(self.run_entry('--rebuild-base').returncode, 0)
        self.assertTrue(any('--no-cache' in c['args'] for c in self.calls()))
        for args in [('--variant', 'bad'), ('--arch', 'amd64'), ('--jobs', '0'), ('--variant',)]:
            self.assertNotEqual(self.run_entry(*args).returncode, 0)

    def test_project_version_does_not_rebuild_toolchain(self):
        self.assertEqual(self.run_entry().returncode, 0)
        file = self.project / 'build/versions.json'
        value = json.loads(file.read_text()); value['project'] = '9.0.0'; value['mihomo'] = 'test-version'
        file.write_text(json.dumps(value))
        self.assertEqual(self.run_entry().returncode, 0)
        names = [c['args'][-1] for c in self.calls() if c['args'][:2] == ['image', 'inspect']]
        self.assertEqual(names[0], names[1])

    def base_names(self):
        return [c['args'][-1] for c in self.calls() if c['args'][:2] == ['image', 'inspect']]

    def base_builds(self):
        return [c for c in self.calls() if c['args'][0] == 'build' and any('Dockerfile.base' in a for a in c['args'])]

    def test_application_and_diagnostics_reuse_base_across_variants(self):
        first = self.run_entry(); self.assertEqual(first.returncode, 0, first.stdout)
        for name in ['build/gradle.py', 'build/IDR-build-android-sh', 'README.md', 'app/src/main/Example.kt']:
            with self.subTest(file=name):
                file = self.project / name; file.parent.mkdir(parents=True, exist_ok=True)
                with file.open('a') as stream: stream.write('\n# application change\n')
                result = self.run_entry(); self.assertEqual(result.returncode, 0, result.stdout)
        for name in ['KEYSTORE', 'STORE_PASS_FILE', 'KEY_PASS_FILE']:
            path = self.home / name; path.write_text('fixture')
            self.env['FLOW_SIGNING_' + name] = str(path)
        self.env['FLOW_SIGNING_ALIAS'] = 'release'
        result = self.run_entry('--variant', 'release'); self.assertEqual(result.returncode, 0, result.stdout)
        self.assertEqual(len(set(self.base_names())), 1)
        self.assertEqual(len(self.base_builds()), 1)

    def test_tool_installation_and_proxy_changes_rebuild_base(self):
        self.assertEqual(self.run_entry().returncode, 0)
        baseline = self.base_names()[0]
        for name in ['Dockerfile.base', 'IDR-apt-sh', 'IDR-build-base-sh', 'sdk.py', 'proxy.py']:
            with self.subTest(file=name):
                file = self.project / 'build' / name; original = file.read_bytes()
                try:
                    file.write_bytes(original + b'\n# recipe change\n')
                    before = len(self.base_builds())
                    result = self.run_entry(); self.assertEqual(result.returncode, 0, result.stdout)
                    self.assertNotEqual(self.base_names()[-1], baseline)
                    self.assertEqual(len(self.base_builds()), before + 1)
                finally:
                    file.write_bytes(original)
        self.assertEqual(self.run_entry().returncode, 0)
        self.assertEqual(self.base_names()[-1], baseline)
        self.assertEqual(len(self.base_builds()), 6)

    def test_tool_versions_and_checksums_invalidate_base(self):
        self.assertEqual(self.run_entry().returncode, 0)
        baseline = self.base_names()[0]
        file = self.project / 'build/versions.json'; original = file.read_bytes()
        value = json.loads(original)
        for key in ['go', 'gradle', 'gradleSha256', 'commandLineTools', 'commandLineToolsSha1',
                    'platformTools', 'platformToolsSha1', 'compileSdk', 'buildTools', 'ndk', 'jdk', 'goSha256']:
            with self.subTest(key=key):
                changed = dict(value)
                if key == 'goSha256': changed[key] = {**value[key], 'amd64': '0' * 64}
                elif isinstance(value[key], int): changed[key] = value[key] + 1
                else: changed[key] = value[key] + '-test'
                file.write_text(json.dumps(changed))
                before = len(self.base_builds())
                result = self.run_entry(); self.assertEqual(result.returncode, 0, result.stdout)
                self.assertNotEqual(self.base_names()[-1], baseline)
                self.assertEqual(len(self.base_builds()), before + 1)
        file.write_bytes(original)
        self.assertEqual(self.run_entry().returncode, 0)
        self.assertEqual(self.base_names()[-1], baseline)

    def test_release_rejects_signing_inputs_in_build_context(self):
        for name in ['KEYSTORE', 'STORE_PASS_FILE', 'KEY_PASS_FILE']:
            p = self.project / name; p.write_text('private-test-input')
            self.env['FLOW_SIGNING_' + name] = str(p)
        self.env['FLOW_SIGNING_ALIAS'] = 'release'
        result = self.run_entry('--variant', 'release')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('构建上下文之外', result.stdout)
        self.assertFalse(any(c['args'][0] == 'build' for c in self.calls()))


if __name__ == '__main__':
    unittest.main()
