"""合并许可证、锁定模块清单、来源和核心修改代码。"""
import json
from pathlib import Path
import subprocess
import sys

source, destination = map(Path, sys.argv[1:])
root = Path(__file__).resolve().parents[1]
versions = json.loads((root / 'build/versions.json').read_text())
destination.parent.mkdir(parents=True, exist_ok=True)
modules = subprocess.check_output(['go', 'list', '-tags', 'with_gvisor', '-deps', '-f', '{{with .Module}}{{.Path}}|{{.Version}}|{{.Dir}}{{end}}', './hmflow_android'], cwd=source, text=True)
entries = {'Android-Kotlin-Coroutines.APACHE-2.0': (root / 'build/licenses/APACHE-2.0.txt').read_bytes(), 'mihomo.LICENSE': (source / 'LICENSE').read_bytes(), 'HMengine-Flow.LICENSE': (root / 'LICENSE').read_bytes()}
for row in set(modules.splitlines()):
    if not row:
        continue
    name, version, directory = row.split('|')
    if version and directory:
        for file in Path(directory).iterdir():
            if file.is_file() and file.name.upper().startswith(('LICENSE', 'LICENCE', 'NOTICE', 'COPYING')):
                entries[name + '@' + version + '/' + file.name] = file.read_bytes()
for file in list((root / 'core').glob('*')) + [root / 'build' / name for name in ['patch-core.py', 'hmflow_tls.go', 'hmflow_dns.go', 'hmflow_health.go', 'hmflow_latency.go', 'hmflow_ipv4.go']]:
    entries[str(file.relative_to(root))] = file.read_bytes()
with destination.open('wb') as output:
    output.write(('HMengine-Flow ' + versions['project'] + '\nModified mihomo: https://github.com/MetaCubeX/mihomo/tree/' + versions['mihomoCommit'] + '\nSource: client-android/core and client-android/build\nAndroid runtime: AndroidX (The Android Open Source Project), Kotlin and kotlinx.coroutines (JetBrains and contributors), Apache License 2.0.\nChanges: AnyTLS TLS trust, DNS fallback, authenticated server-only latency, heartbeat, VpnService socket protection and imported TUN app routing.\n\n' + modules + '\n').encode())
    seen = set()
    for name, data in sorted(entries.items()):
        if data in seen:
            continue
        seen.add(data); output.write(('\n===== ' + name + ' =====\n').encode() + data + b'\n')
