"""检查 APK 的 ABI、ELF64/AArch64、16KB LOAD 对齐和 JNI 导出。"""
import struct
import sys
import zipfile


CORE_LIBRARY = 'lib/arm64-v8a/libhmflow.so'
PAGE_SIZE = 16 * 1024


def check_elf(name, data):
    if (len(data) < 64 or data[:6] != b'\x7fELF\x02\x01'
            or struct.unpack_from('<H', data, 18)[0] != 183):
        raise ValueError(f'{name}：原生库不是 ARM64 ELF')
    offset = struct.unpack_from('<Q', data, 32)[0]
    size, count = struct.unpack_from('<HH', data, 54)
    if offset < 64 or size != 56 or offset + size * count > len(data):
        raise ValueError(f'{name}：ELF 程序头表无效')

    has_load = False
    for index in range(count):
        pos = offset + size * index
        if struct.unpack_from('<I', data, pos)[0] != 1:
            continue
        has_load = True
        file_offset, virtual = struct.unpack_from('<QQ', data, pos + 8)
        alignment = struct.unpack_from('<Q', data, pos + 48)[0]
        if alignment < PAGE_SIZE or file_offset % PAGE_SIZE != virtual % PAGE_SIZE:
            raise ValueError(f'{name}：ELF LOAD 段不满足 16KB 对齐')
    if not has_load:
        raise ValueError(f'{name}：原生库没有 LOAD 段')


def check(path):
    with zipfile.ZipFile(path) as archive:
        libraries = {}
        for entry in archive.infolist():
            name = entry.filename
            if not name.startswith('lib/') or not name.endswith('.so'):
                continue
            if not name.startswith('lib/arm64-v8a/') or name.count('/') != 2:
                raise ValueError(f'{name}：APK 只支持 arm64-v8a 原生库')
            if name in libraries:
                raise ValueError(f'{name}：APK 包含重复的原生库条目')
            libraries[name] = entry
        if CORE_LIBRARY not in libraries:
            raise ValueError(f'APK 缺少核心库 {CORE_LIBRARY}')

        for name, entry in libraries.items():
            data = archive.read(entry)
            check_elf(name, data)
            if name == CORE_LIBRARY:
                for suffix in ('start', 'stop', 'cancel', 'latency', 'fetch', 'reload'):
                    if ('Java_net_hmacg_hmengine_flow_NativeCore_' + suffix).encode() not in data:
                        raise ValueError(f'{name}：缺少 JNI 符号 {suffix}')
        if 'assets/THIRD-PARTY-NOTICES.txt' not in archive.namelist():
            raise ValueError('缺少许可证与源码来源材料')


if __name__ == '__main__':
    check(sys.argv[1])
    print('APK ARM64、16KB 及 JNI 检查通过')
