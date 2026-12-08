#!/usr/bin/env python3
"""在锁定源码副本中应用补丁并运行 TLS、认证心跳、内部测速及 DNS 传输验证。"""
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
    shutil.copyfile(module/'tests/hmflow_latency_test.go',work/'adapter/hmflow_latency_test.go')
    shutil.copyfile(module/'tests/hmflow_dns_test.go',work/'dns/hmflow_dns_test.go')
    shutil.copyfile(module/'tests/hmflow_dns_client_test.go',work/'dns/hmflow_dns_client_test.go')
    shutil.copyfile(module/'tests/hmflow_health_test.go',work/'transport/anytls/hmflow_health_test.go')
    subprocess.run([args.go,'test','-p','2','-count=1','-run','TestHMFlow','./transport/anytls','./adapter/outbound','./hub/route'],cwd=work,check=True)
    subprocess.run([args.go,'test','-p','2','-count=1','-run','TestHMFlow','./transport/vmess'],cwd=work,check=True)
    # 直接测试实际 adapter.go，避免解析器导入与测速无关的全部出站协议。
    subprocess.run([args.go,'test','-p','2','-count=1','-run','TestHMFlow','adapter/adapter.go','adapter/hmflow_latency_test.go'],cwd=work,check=True)
    subprocess.run([args.go,'test','-p','2','-count=1','-run','TestHMFlow','dns/client.go','dns/hmflow_dns.go','dns/hmflow_dns_test.go','dns/hmflow_dns_client_test.go'],cwd=work,check=True)
