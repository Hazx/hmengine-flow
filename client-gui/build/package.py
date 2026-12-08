#!/usr/bin/env python3
"""使用官方 Electron 运行时组装便携目录并生成 ZIP。"""
import hashlib
import importlib.util
import json
import os
import pathlib
import plistlib
import shutil
import stat
import subprocess
import sys
import time
import urllib.request
import zipfile

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parent


def fetch(url, target):
    request = urllib.request.Request(url, headers={'User-Agent': 'HMengine-Flow-build'})
    last = None
    for attempt in range(3):
        try:
            with urllib.request.urlopen(request, timeout=120) as response, open(target, 'wb') as output:
                shutil.copyfileobj(response, output)
            return
        except Exception as error:
            last = error
            time.sleep(attempt + 1)
    raise RuntimeError(f'下载失败：{url}') from last


def extract(archive, directory):
    directory = pathlib.Path(directory).resolve()
    def inside(file):
        try:
            file.resolve().relative_to(directory)
            return True
        except ValueError:
            return False
    with zipfile.ZipFile(archive) as source:
        for item in source.infolist():
            target = directory / item.filename
            if pathlib.PurePosixPath(item.filename).is_absolute() or not inside(target):
                raise ValueError('归档路径超出输出目录')
            mode = item.external_attr >> 16
            if item.is_dir():
                target.mkdir(parents=True, exist_ok=True)
            elif stat.S_ISLNK(mode):
                target.parent.mkdir(parents=True, exist_ok=True)
                link = source.read(item).decode()
                if not inside(target.parent / link):
                    raise ValueError('归档符号链接超出输出目录')
                target.symlink_to(link)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(source.read(item))
                target.chmod(mode & 0o777 or 0o644)


def make_zip(directory, output):
    directory = pathlib.Path(directory)
    with zipfile.ZipFile(output, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for file in sorted(directory.rglob('*')):
            name = file.relative_to(directory.parent).as_posix()
            info = zipfile.ZipInfo(name + ('/' if file.is_dir() and not file.is_symlink() else ''))
            info.create_system = 3
            info.external_attr = file.lstat().st_mode << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            if file.is_symlink():
                archive.writestr(info, os.readlink(file).encode())
            elif file.is_dir():
                archive.writestr(info, b'')
            else:
                archive.writestr(info, file.read_bytes())


def write_notices(source, output, extra):
    """合并许可及修改材料；按原始字节去重，保留文件到内容块的索引。"""
    source, output = pathlib.Path(source), pathlib.Path(output)
    required = ('mihomo.LICENSE', 'Go.LICENSE', 'SOURCE.txt', 'modules.txt', 'hmflow_tls.go', 'hmflow_dns.go', 'hmflow_health.go', 'patch-core.py')
    if not source.is_dir() or any(not (source / name).is_file() for name in required):
        raise ValueError('核心许可与源码材料不完整')
    entries = {}
    for file in sorted(source.rglob('*')):
        if file.is_symlink():
            raise ValueError('许可材料不能包含符号链接')
        if file.is_file():
            entries[file.relative_to(source).as_posix()] = file.read_bytes()
    for name, file in extra.items():
        if name in entries:
            raise ValueError(f'许可材料名称重复：{name}')
        entries[name] = pathlib.Path(file).read_bytes()

    groups = {}
    for name, data in sorted(entries.items()):
        groups.setdefault(data, []).append(name)
    output.parent.mkdir(parents=True, exist_ok=True)
    with output.open('wb') as target:
        target.write(b'HMengine-Flow: third-party notices and source materials\n'
                     b'Identical byte content appears once; the index retains every original file name.\n'
                     b'Original Electron license files remain with the Electron runtime.\n\nIndex\n-----\n')
        for number, names in enumerate(groups.values(), 1):
            for name in names:
                target.write(f'{name}\t->\t{number:04d}\n'.encode('utf-8'))
        target.write(b'\nContent blocks\n--------------\n')
        for number, (data, names) in enumerate(groups.items(), 1):
            header = (f'\n===== BEGIN {number:04d} =====\nFiles:\n' +
                      ''.join(f'  {name}\n' for name in names) +
                      f'Bytes: {len(data)}\nSHA-256: {hashlib.sha256(data).hexdigest()}\n\n')
            target.write(header.encode('utf-8'))
            target.write(data)
            target.write(f'\n===== END {number:04d} =====\n'.encode('ascii'))


def package(target, arch):
    if target not in ('windows', 'linux', 'macos') or arch not in ('amd64', 'arm64'):
        raise ValueError('构建目标无效')
    versions = json.loads((HERE / 'versions.json').read_text())
    platform = {'windows':'win32', 'linux':'linux', 'macos':'darwin'}[target]
    electron_arch = {'amd64':'x64', 'arm64':'arm64'}[arch]
    work = pathlib.Path('/build/package')
    work.mkdir(parents=True, exist_ok=True)
    name = f'HMengine-Flow-{versions["project"]}-{target}-{arch}'
    directory = work / name
    directory.mkdir()
    archive_name = f'electron-v{versions["electron"]}-{platform}-{electron_arch}.zip'
    release = f'https://github.com/electron/electron/releases/download/v{versions["electron"]}'
    fetch(f'{release}/SHASUMS256.txt', work / 'SHASUMS256.txt')
    checksums = {parts[-1].lstrip('*'):parts[0] for line in (work / 'SHASUMS256.txt').read_text().splitlines() if len(parts := line.split()) == 2}
    downloads = pathlib.Path('/build/downloads')
    downloads.mkdir(parents=True, exist_ok=True)
    electron_zip = downloads / archive_name
    if not electron_zip.exists() or hashlib.sha256(electron_zip.read_bytes()).hexdigest() != checksums.get(archive_name):
        pending = downloads / (archive_name + '.download')
        fetch(f'{release}/{archive_name}', pending)
        if hashlib.sha256(pending.read_bytes()).hexdigest() != checksums.get(archive_name):
            raise ValueError('Electron SHA-256 校验失败')
        pending.replace(electron_zip)
    extract(electron_zip, directory)
    assets = ROOT / 'assets'
    from icons import generate
    generate(assets)
    if target == 'macos':
        app = directory / 'HMengine-Flow.app'
        (directory / 'Electron.app').rename(app)
        plist = app / 'Contents/Info.plist'
        info = plistlib.loads(plist.read_bytes())
        info.update(CFBundleDisplayName='HMengine-Flow', CFBundleName='HMengine-Flow', CFBundleIdentifier='net.hazx.hmengine-flow',
                    CFBundleExecutable='HMengine-Flow', CFBundleVersion='1.2.0', CFBundleShortVersionString='1.2.0',
                    CFBundleIconFile='hmflow.icns', LSMinimumSystemVersion='14.0')
        plist.write_bytes(plistlib.dumps(info))
        (app / 'Contents/MacOS/Electron').rename(app / 'Contents/MacOS/HMengine-Flow')
        resources = app / 'Contents/Resources'
        shutil.copy2(assets / 'icon.icns', resources / 'hmflow.icns')
    else:
        resources = directory / 'resources'
        original = directory / ('electron.exe' if target == 'windows' else 'electron')
        executable = directory / ('HMengine-Flow.exe' if target == 'windows' else 'hmengine-flow')
        original.rename(executable)
        if target == 'windows':
            spec = importlib.util.spec_from_file_location('pe_icon', HERE / 'pe-icon.py')
            pe = importlib.util.module_from_spec(spec); spec.loader.exec_module(pe)
            executable.write_bytes(pe.replace_icon(executable.read_bytes(), (assets / 'icon.ico').read_bytes(), versions['project']))
    (resources / 'default_app.asar').unlink(missing_ok=True)
    application = resources / 'app'
    application.mkdir()
    shutil.copy2(ROOT / 'package.json', application / 'package.json')
    shutil.copytree(ROOT / 'src', application / 'src')
    (application / 'assets').mkdir()
    for suffix in ('png', 'ico', 'icns'):
        shutil.copy2(assets / f'icon.{suffix}', application / 'assets' / f'icon.{suffix}')
    shutil.copytree('/build/core', resources / 'core')
    shutil.copy2(ROOT / 'README.md', directory / 'README.md')
    snapshot = resources / 'rules'
    snapshot.mkdir()
    metadata = {}
    for key, url in versions['rules'].items():
        dest = snapshot / (key + '.list')
        fetch(url, dest)
        # 构建和运行共用同一套规则校验器。
        subprocess.run(['node', '-e', 'const fs=require("node:fs"); require("./src/rules.cjs").validateRules(process.argv[1],fs.readFileSync(process.argv[2],"utf8"));', key, str(dest)], cwd=ROOT, check=True)
        metadata[key] = {'url':url, 'sha256':hashlib.sha256(dest.read_bytes()).hexdigest()}
    rules_license = work / 'rules.LICENSE'
    fetch('https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/master/LICENSE', rules_license)
    write_notices('/build/licenses', directory / 'THIRD-PARTY-NOTICES.txt', {
        'HMengine-Flow.LICENSE': ROOT / 'LICENSE', 'rules.LICENSE': rules_license,
    })
    (resources / 'components.json').write_text(json.dumps({**versions, 'target':f'{target}/{arch}', 'ruleSnapshot':metadata}, indent=2))
    if target == 'macos':
        subprocess.run(['rcodesign', 'sign', '--entitlements-xml-path', f'main:{HERE / "mac-entitlements.plist"}', str(app)], check=True)
    output = pathlib.Path('/out') / (name + '.zip')
    make_zip(directory, output)
    output.with_suffix('.zip.sha256').write_text(hashlib.sha256(output.read_bytes()).hexdigest() + '  ' + output.name + '\n')


if __name__ == '__main__':
    package(sys.argv[1], sys.argv[2])
