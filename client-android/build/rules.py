"""打包当前规则快照；运行期更新使用相同数据源。"""
import json
from pathlib import Path
import urllib.request
import ipaddress
import re


def validate(name, data):
    if not data or len(data) > 16 * 1024 * 1024:
        raise ValueError('规则文件为空或过大')
    rows = [line.strip() for line in data.decode('utf-8').splitlines() if line.strip() and not line.strip().startswith(('#', '//'))]
    if not rows:
        raise ValueError('规则没有有效条目')
    for row in rows:
        if name == 'cn-ip':
            ipaddress.ip_network(row, strict=False)
        elif len(row) > 300 or not re.fullmatch(r'(?:\+\.|\*\.)?[a-zA-Z0-9_.*-]+\.?', row):
            raise ValueError('域名规则格式无效')
    return data

if __name__ == '__main__':
    root = Path(__file__).resolve().parents[1]
    sources = json.loads((root / 'build/versions.json').read_text())['rules']
    target = root / 'app/src/main/assets/rules'
    target.mkdir(parents=True, exist_ok=True)
    for name, url in sources.items():
        print(f'下载规则：{name}', flush=True)
        with urllib.request.urlopen(url, timeout=90) as response:
            data = response.read(16 * 1024 * 1024 + 1)
        (target / (name + '.list')).write_bytes(validate(name, data))
