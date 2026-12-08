"""通过替身 Docker 验证构建入口，不执行镜像制作。"""
import json
import ast
import os
import pathlib
import shlex
import shutil
import subprocess
import tempfile
import unittest

SOURCE=pathlib.Path(__file__).resolve().parents[1]
DOCKER='''#!/usr/bin/env python3
import json,os,pathlib,sys
a=sys.argv[1:]
with open(os.environ['FLOW_TEST_LOG'],'a') as f: f.write(json.dumps(a)+'\\n')
cache=pathlib.Path(os.environ['FLOW_TEST_CACHE'])
try: tags=json.loads(cache.read_text())
except Exception: tags=[]
if a[0]=='info': print('linux' if 'OSType' in a[-1] else os.environ.get('FLOW_TEST_ARCH','amd64'))
elif a[:2]==['image','inspect']: sys.exit(0 if a[2] in tags else 1)
elif a[0]=='build':
    if any(x.endswith('Dockerfile.base') for x in a):
        tags.append(a[a.index('-t')+1]); cache.write_text(json.dumps(tags))
elif a[0]=='create': print('fake-container')
elif a[0]=='cp':
    d=pathlib.Path(a[-1]); (d/'flow.zip').write_bytes(b'zip'); (d/'flow.zip.sha256').write_text('checksum')
'''


def compiler_sources():
    """读取核心编译阶段的显式 COPY 输入，不使用打包阶段的完整 build 目录。"""
    dockerfile=(SOURCE/'build/Dockerfile').read_text().replace('\\\n',' ')
    stages=dockerfile.split('FROM ')
    compiler=next(stage for stage in stages if stage.splitlines()[0].endswith(' AS core-compiler'))
    sources=[]
    for line in compiler.splitlines():
        words=shlex.split(line,comments=True)
        if words and words[0]=='COPY':
            if words[-1]!='/workspace/build/' or any(word.startswith('--') for word in words[1:]):
                raise AssertionError('核心编译阶段 COPY 格式需要同步输入检查')
            sources.extend(words[1:-1])
    return sources


class CompilerInputs(unittest.TestCase):
    def test_patch_dependencies_are_in_compiler_stage(self):
        patch=ast.parse((SOURCE/'build/patch-core.py').read_text(encoding='utf-8'))
        required={'build/versions.json','build/IDR-build-client-sh','build/patch-core.py'}
        for node in ast.walk(patch):
            if (isinstance(node,ast.BinOp) and isinstance(node.op,ast.Div)
                and isinstance(node.left,ast.Attribute) and node.left.attr=='parent'
                and isinstance(node.right,ast.Constant) and isinstance(node.right.value,str)):
                required.add('build/'+node.right.value)
        copied=set(compiler_sources())
        self.assertFalse(required-copied,'核心编译阶段未复制补丁输入：'+', '.join(sorted(required-copied)))
        for name in copied:
            self.assertTrue((SOURCE/name).is_file(),'构建输入文件不存在：'+name)


@unittest.skipIf(os.name=='nt','请在 Linux 或 WSL 执行')
class BuildEntry(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root=pathlib.Path(self.temp.name)
        self.project=self.root/'带空格的项目'
        shutil.copytree(SOURCE,self.project,ignore=shutil.ignore_patterns('output','__pycache__'))
        bindir=self.root/'bin'; bindir.mkdir(); docker=bindir/'docker'; docker.write_text(DOCKER); docker.chmod(0o755)
        # 构建入口只测试授权边界内的编排逻辑，不依赖测试账号权限。
        identity=bindir/'id'; identity.write_text('#!/bin/sh\necho 0\n'); identity.chmod(0o755)
        self.log=self.root/'calls'; self.env={**os.environ,'PATH':str(bindir)+':'+os.environ['PATH'],'FLOW_TEST_LOG':str(self.log),'FLOW_TEST_CACHE':str(self.root/'cached')}
    def run_build(self,*args):
        return subprocess.run(['bash',str(self.project/'build.sh'),*args],env=self.env,capture_output=True,text=True)
    def calls(self): return [json.loads(x) for x in self.log.read_text().splitlines()]
    def test_base_reused_and_not_deleted(self):
        for arch in ['amd64','arm64']:
            result=self.run_build('--os','windows','--arch',arch)
            self.assertEqual(result.returncode,0,result.stderr)
        builds=[a for a in self.calls() if a[0]=='build']
        self.assertEqual(sum(any(x.endswith('Dockerfile.base') for x in a) for a in builds),1)
        self.assertFalse(any(a[0] in ('rmi','prune') or a[:2]==['image','rm'] for a in self.calls()))
        self.assertTrue((self.project/'output/flow.zip').exists())
    def test_force_rebuild_base(self):
        pathlib.Path(self.env['FLOW_TEST_CACHE']).touch()
        result=self.run_build('--os','macos','--arch','arm64','--rebuild-base')
        self.assertEqual(result.returncode,0,result.stderr)
        base=next(a for a in self.calls() if a[0]=='build' and any(x.endswith('Dockerfile.base') for x in a))
        self.assertIn('--no-cache',base)
    def test_all_six_targets(self):
        for system in ['windows','linux','macos']:
            for arch in ['amd64','arm64']:
                result=self.run_build('--os',system,'--arch',arch)
                self.assertEqual(result.returncode,0,result.stderr)
    def test_invalid_target_never_calls_docker(self):
        result=self.run_build('--os','windows','--arch','386')
        self.assertNotEqual(result.returncode,0); self.assertFalse(self.log.exists())
    def test_inherits_proxy_without_writing_credentials(self):
        self.env['http_proxy']='http://user:secret@proxy.invalid:8080'
        self.env['HTTP_PROXY']='http://unused.invalid'
        result=self.run_build('--os','linux','--arch','arm64')
        self.assertEqual(result.returncode,0,result.stderr)
        self.assertNotIn('secret',self.log.read_text()); self.assertNotIn('secret',result.stdout)
    def test_release_changes_reuse_but_toolchain_changes_rebuild(self):
        args=('--os','linux','--arch','amd64')
        self.assertEqual(self.run_build(*args).returncode,0)
        file=self.project/'build/versions.json'; value=json.loads(file.read_text()); value['project']='test-release'; value['mihomo']='test-core'; file.write_text(json.dumps(value,indent=2))
        self.assertEqual(self.run_build(*args).returncode,0)
        builds=lambda:[a for a in self.calls() if a[0]=='build' and any(x.endswith('Dockerfile.base') for x in a)]
        self.assertEqual(len(builds()),1)
        value['node']='test-toolchain'; file.write_text(json.dumps(value,indent=2))
        self.assertEqual(self.run_build(*args).returncode,0)
        self.assertEqual(len(builds()),2)


if __name__=='__main__': unittest.main()
