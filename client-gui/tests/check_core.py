#!/usr/bin/env python3
"""在锁定源码副本中应用补丁并运行 TLS 验证测试。"""
import argparse
import json
import pathlib
import shutil
import subprocess
import tempfile

parser=argparse.ArgumentParser()
parser.add_argument('--source',type=pathlib.Path,required=True,help='mihomo 锁定版本的干净源码目录')
parser.add_argument('--go',default='go')
args=parser.parse_args()
module=pathlib.Path(__file__).resolve().parents[1]
versions=json.loads((module/'build/versions.json').read_text())
if not (args.source/'adapter/outbound/anytls.go').exists(): parser.error('缺少 mihomo 源码')
if (args.source/'.git').exists():
    commit=subprocess.check_output(['git','-C',str(args.source),'rev-parse','HEAD'],text=True).strip()
    if commit!=versions['mihomoCommit']: parser.error('源码提交与 versions.json 不一致')
with tempfile.TemporaryDirectory(prefix='hmflow-core-test-') as temp:
    work=pathlib.Path(temp)/'mihomo'; shutil.copytree(args.source,work,ignore=shutil.ignore_patterns('.git'))
    subprocess.run(['python3',str(module/'build/patch-core.py'),str(work)],check=True)
    shutil.copyfile(module/'tests/hmflow_tls_test.go',work/'transport/vmess/hmflow_tls_test.go')
    subprocess.run([args.go,'test','-p','2','-count=1','-run','TestHMFlow','./transport/vmess'],cwd=work,check=True)
