"""在锁定源码的临时副本中验证补丁及导入 fd 的所有权，不创建系统 TUN。"""
import argparse
from pathlib import Path
import shutil
import subprocess
import tempfile
import os

parser = argparse.ArgumentParser()
parser.add_argument('--source', required=True)
parser.add_argument('--go', default='go')
parser.add_argument('--jni-header', help='可选：Android JNI jni.h，额外编译并测试实际 Go/C 桥接')
args = parser.parse_args()
root = Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory(prefix='hmflow-android-core-') as directory:
    source = Path(directory) / 'source'
    shutil.copytree(args.source, source, ignore=shutil.ignore_patterns('.git'))
    subprocess.run(['python3', str(root / 'build/patch-core.py'), str(source)], check=True)
    shutil.copy(root / 'tests/hmflow_health_test.go', source / 'transport/anytls/hmflow_health_test.go')
    subprocess.run([args.go, 'test', '-run', '^TestHMFlowHealthCode$', './transport/anytls'], cwd=source, check=True)
    shutil.copy(root / 'tests/hmflow_config_health_test.go', source / 'hub/executor/hmflow_config_health_test.go')
    shutil.copy(root / 'tests/hmflow_split_dns_test.go', source / 'hub/executor/hmflow_split_dns_test.go')
    shutil.copy(root / 'tests/hmflow_ipv4_test.go', source / 'adapter/outbound/hmflow_ipv4_test.go')
    subprocess.run([args.go, 'test', '-run', '^TestHMFlowIPv4', './adapter/outbound'], cwd=source, check=True)
    subprocess.run([args.go, 'test', '-run', '^TestHMFlow(ParsedAnyTLSHealth|SplitDNS)$', './hub/executor'], cwd=source, check=True)
    folder = source / 'listener/sing_tun'
    code = (folder / 'hmflow_fd_android.go').read_text().replace('//go:build android', '//go:build !android').replace('hmflowTunNew(', 'hmflowImportedTunNew(')
    (folder / 'hmflow_fd_validation.go').write_text(code)
    (folder / 'hmflow_fd_validation_test.go').write_text('''package sing_tun
import (
    "os"
    "testing"
    tun "github.com/metacubex/sing-tun"
)
func TestHMFlowImportedFD(t *testing.T) {
    input, output, err := os.Pipe();if err!=nil {t.Fatal(err)}
    defer input.Close();defer output.Close()
    device, err := hmflowImportedTunNew(tun.Options{FileDescriptor:int(input.Fd())})
    if err!=nil {t.Fatal(err)}
    if err=device.Close();err!=nil {t.Fatal(err)}
    if _,err=output.Write([]byte{42});err!=nil {t.Fatal(err)}
    value:=make([]byte,1)
    if _,err=input.Read(value);err!=nil||value[0]!=42 {t.Fatalf("original fd was closed: %v",err)}
    invalid:=int(output.Fd());output.Close()
    if device,err=hmflowImportedTunNew(tun.Options{FileDescriptor:invalid});err==nil||device!=nil {t.Fatal("invalid fd accepted")}
}
''')
    subprocess.run([args.go, 'test', '-run', '^TestHMFlowImportedFD$', './listener/sing_tun'], cwd=source, check=True)
    if args.jni_header:
        headers = Path(directory) / 'headers'; headers.mkdir()
        shutil.copy(args.jni_header, headers / 'jni.h')
        shutil.copytree(root / 'core', source / 'hmflow_android')
        shutil.copy(root / 'tests/hmflow_android_json_test.go', source / 'hmflow_android/config_test.go')
        shutil.copy(root / 'tests/hmflow_tun_start_test.go', source / 'hmflow_android/tun_start_test.go')
        env = dict(os.environ)
        env['CGO_CFLAGS'] = '-I' + str(headers)
        subprocess.run([args.go, 'test', '-tags', 'with_gvisor', './hmflow_android'], cwd=source, env=env, check=True)
