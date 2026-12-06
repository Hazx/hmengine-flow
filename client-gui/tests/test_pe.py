"""验证中文 PE 属性、版本同步及图标/清单资源保留；不执行 PE 文件。"""
import ctypes
import importlib.util
import pathlib
import struct
import sys
import tempfile
import unittest

BUILD = pathlib.Path(__file__).resolve().parents[1] / 'build'
spec = importlib.util.spec_from_file_location('hmflow_pe', BUILD / 'pe-icon.py')
pe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pe)


def align(value, boundary=4):
    return (value + boundary - 1) // boundary * boundary


def fixture(machine, grow=False):
    """构造仅供资源读取测试的 PE32+，无可运行的程序。"""
    resources = {
        3: {7: {1033: (b'old-icon', 0)}},
        10: {9: {0: (b'\x00retained-data\xff', 65001)}},
        14: {7: {1033: (b'old-icon-group', 0)}},
        16: {1: {1033: (b'upstream-English', 1200), 1049: (b'upstream-other', 1200)},
             2: {0: (b'upstream-extra-id', 0)}},
        24: {1: {0: (b'<assembly><trustInfo>keep-manifest</trustInfo></assembly>', 65001)}},
    }
    blob = bytearray(16 + 8 * len(resources))
    struct.pack_into('<H', blob, 14, len(resources))

    def reserve(size):
        blob.extend(b'\0' * (-len(blob) % 4))
        offset = len(blob)
        blob.extend(b'\0' * size)
        return offset

    for i, (kind, identifiers) in enumerate(sorted(resources.items())):
        ids = reserve(16 + 8 * len(identifiers))
        struct.pack_into('<II', blob, 16 + i * 8, kind, ids | 0x80000000)
        struct.pack_into('<H', blob, ids + 14, len(identifiers))
        for j, (identifier, languages) in enumerate(sorted(identifiers.items())):
            langs = reserve(16 + 8 * len(languages))
            struct.pack_into('<II', blob, ids + 16 + j * 8, identifier, langs | 0x80000000)
            struct.pack_into('<H', blob, langs + 14, len(languages))
            for k, (language, (value, codepage)) in enumerate(sorted(languages.items())):
                entry = reserve(16)
                start = reserve(len(value))
                blob[start:start + len(value)] = value
                struct.pack_into('<II', blob, langs + 16 + k * 8, language, entry)
                struct.pack_into('<IIII', blob, entry, 0x2000 + start, len(value), codepage, 0)

    count = 3 if grow else 2
    rsrc_size = align(len(blob), 512)
    data = bytearray(1024 + rsrc_size + (512 if grow else 0))
    data[:2] = b'MZ'
    struct.pack_into('<I', data, 0x3c, 0x80)
    data[0x80:0x84] = b'PE\0\0'
    struct.pack_into('<HHIIIHH', data, 0x84, machine, count, 0, 0, 0, 240, 0x22)
    opt = 0x98
    struct.pack_into('<H', data, opt, 0x20b)
    struct.pack_into('<Q', data, opt + 24, 0x140000000)
    struct.pack_into('<II', data, opt + 32, 0x1000, 512)
    struct.pack_into('<HH', data, opt + 40, 6, 0)
    struct.pack_into('<HH', data, opt + 48, 6, 0)
    struct.pack_into('<II', data, opt + 56, 0x4000 if grow else 0x3000, 512)
    struct.pack_into('<H', data, opt + 68, 2)
    struct.pack_into('<I', data, opt + 108, 16)
    struct.pack_into('<II', data, opt + 112 + 16, 0x2000, len(blob))
    sections = [(b'.text', 1, 0x1000, 512, 512, 0x60000020),
                (b'.rsrc', len(blob), 0x2000, rsrc_size, 1024, 0x40000040)]
    if grow:
        sections.append((b'.keep', 13, 0x3000, 512, 1024 + rsrc_size, 0x40000040))
        data[1024 + rsrc_size:1024 + rsrc_size + 13] = b'KEEP-CONTENTS'
    for i, (name, size, rva, raw_size, raw, flags) in enumerate(sections):
        start = opt + 240 + i * 40
        data[start:start + 8] = name.ljust(8, b'\0')
        struct.pack_into('<IIII', data, start + 8, size, rva, raw_size, raw)
        struct.pack_into('<I', data, start + 36, flags)
    data[1024:1024 + len(blob)] = blob
    return bytes(data)


def read_resources(data):
    header = struct.unpack_from('<I', data, 0x3c)[0]
    count, optional = struct.unpack_from('<H', data, header + 6)[0], struct.unpack_from('<H', data, header + 20)[0]
    opt = header + 24
    directories = opt + (112 if struct.unpack_from('<H', data, opt)[0] == 0x20b else 96)
    sections = [struct.unpack_from('<IIII', data, opt + optional + i * 40 + 8) for i in range(count)]

    def offset(rva):
        for size, address, raw_size, raw in sections:
            if address <= rva < address + max(size, raw_size):
                return raw + rva - address
        raise AssertionError('RVA outside sections')

    base = offset(struct.unpack_from('<I', data, directories + 16)[0])

    def tree(at):
        named, numbered = struct.unpack_from('<HH', data, base + at + 12)
        node = {}
        for i in range(named + numbered):
            key, target = struct.unpack_from('<II', data, base + at + 16 + i * 8)
            if key & 0x80000000:
                start = base + (key & 0x7fffffff)
                size = struct.unpack_from('<H', data, start)[0]
                key = data[start + 2:start + 2 + size * 2].decode('utf-16le')
            if target & 0x80000000:
                node[key] = tree(target & 0x7fffffff)
            else:
                rva, size, page, _ = struct.unpack_from('<IIII', data, base + target)
                node[key] = (data[offset(rva):offset(rva) + size], page)
        return node
    return tree(0)


def version_block(data, start=0):
    size, length, kind = struct.unpack_from('<HHH', data, start)
    end, cursor = start + size, start + 6
    while data[cursor:cursor + 2] != b'\0\0':
        cursor += 2
    key = data[start + 6:cursor].decode('utf-16le')
    value_start = align(cursor + 2)
    value_end = value_start + length * (2 if kind else 1)
    if value_end > end or end > len(data):
        raise AssertionError('invalid VERSIONINFO block bounds')
    children = {}
    cursor = align(value_end)
    while cursor + 6 <= end:
        child, used = version_block(data, cursor)
        if child['key'] in children:
            raise AssertionError('duplicate version key')
        children[child['key']] = child
        cursor = align(cursor + used)
    return {'key': key, 'value': data[value_start:value_end], 'children': children}, size


def expected(version):
    return {'CompanyName': '', 'FileDescription': '', 'FileVersion': version,
            'InternalName': 'HMengine-Flow', 'LegalCopyright': 'Hazx', 'OriginalFilename': '',
            'ProductName': 'HMengine-Flow', 'ProductVersion': version}


class PEResources(unittest.TestCase):
    def test_version_shape_strings_translation_and_numeric_values(self):
        for version, ms, ls in [('1.0.8', 0x10000, 0x80000), ('12.34.56', 0xC0022, 0x380000), ('0.0.0', 0, 0)]:
            root, size = version_block(pe.version_resource(version))
            self.assertEqual(root['key'], 'VS_VERSION_INFO')
            self.assertEqual(size, len(pe.version_resource(version)))
            fixed = struct.unpack('<13I', root['value'])
            self.assertEqual(fixed[:6], (0xFEEF04BD, 0x10000, ms, ls, ms, ls))
            tables = root['children']['StringFileInfo']['children']
            self.assertEqual(set(tables), {'080404B0'})
            strings = {k: v['value'].decode('utf-16le').rstrip('\0') for k, v in tables['080404B0']['children'].items()}
            self.assertEqual(strings, expected(version))
            self.assertEqual(root['children']['VarFileInfo']['children']['Translation']['value'], struct.pack('<HH', 0x0804, 1200))

    def test_invalid_versions_are_rejected(self):
        for version in ['', None, 1, '1.0', '1.0-r8', '1.0.8.0', '01.0.8', '-1.0.8', '65536.0.0', '1.2.65536', '1.0.8\n']:
            with self.subTest(version=version), self.assertRaises(ValueError):
                pe.version_resource(version)

    def test_replace_both_architectures_and_header_growth_preserves_other_resources(self):
        ico = (BUILD.parent / 'assets/icon.ico').read_bytes()
        for machine in (0x8664, 0xAA64):
            for grow in (False, True):
                with self.subTest(machine=machine, grow=grow):
                    original = fixture(machine, grow)
                    result = pe.replace_icon(original, ico, '1.0.8')
                    before, after = read_resources(original), read_resources(result)
                    for kind in (10, 24):
                        self.assertEqual(after[kind], before[kind])
                    self.assertEqual(set(after[16]), {1})
                    self.assertEqual(set(after[16][1]), {0x0804})
                    self.assertEqual(after[16][1][0x0804], (pe.version_resource('1.0.8'), 1200))
                    total = struct.unpack_from('<H', ico, 4)[0]
                    self.assertEqual(len(after[3]), total)
                    for i in range(total):
                        size, start = struct.unpack_from('<II', ico, 6 + i * 16 + 8)
                        self.assertEqual(after[3][i + 1][1033][0], ico[start:start + size])
                    self.assertEqual(struct.unpack_from('<HHH', after[14][1][1033][0]), (0, 1, total))
                    header = struct.unpack_from('<I', result, 0x3c)[0]
                    self.assertEqual(struct.unpack_from('<H', result, header + 4)[0], machine)
                    self.assertEqual(struct.unpack_from('<H', result, header + 6)[0], (3 if grow else 2) + 1)
                    if grow:
                        self.assertIn(b'KEEP-CONTENTS', result)
                    self.assertEqual(pe.replace_icon(original, ico, '1.0.8'), result)

    def test_icon_only_call_preserves_original_version_resources(self):
        original = fixture(0x8664)
        result = pe.replace_icon(original, (BUILD.parent / 'assets/icon.ico').read_bytes())
        self.assertEqual(read_resources(original)[16], read_resources(result)[16])

    @unittest.skipUnless(sys.platform == 'win32', '需要 Windows 版本资源 API')
    def test_windows_reads_confirmed_fields_for_both_architectures(self):
        from ctypes import wintypes as W
        api = ctypes.WinDLL('version', use_last_error=True)
        api.GetFileVersionInfoSizeW.argtypes = [W.LPCWSTR, ctypes.POINTER(W.DWORD)]
        api.GetFileVersionInfoSizeW.restype = W.DWORD
        api.GetFileVersionInfoW.argtypes = [W.LPCWSTR, W.DWORD, W.DWORD, W.LPVOID]
        api.GetFileVersionInfoW.restype = W.BOOL
        api.VerQueryValueW.argtypes = [W.LPCVOID, W.LPCWSTR, ctypes.POINTER(W.LPVOID), ctypes.POINTER(W.UINT)]
        api.VerQueryValueW.restype = W.BOOL
        with tempfile.TemporaryDirectory() as tmp:
            for machine in (0x8664, 0xAA64):
                file = pathlib.Path(tmp) / f'fixture-{machine}.exe'
                file.write_bytes(pe.replace_icon(fixture(machine, True), (BUILD.parent / 'assets/icon.ico').read_bytes(), '1.0.8'))
                size = api.GetFileVersionInfoSizeW(str(file), None)
                self.assertGreater(size, 0, ctypes.get_last_error())
                buffer = ctypes.create_string_buffer(size)
                self.assertTrue(api.GetFileVersionInfoW(str(file), 0, size, buffer))

                def query(key):
                    ptr, count = W.LPVOID(), W.UINT()
                    self.assertTrue(api.VerQueryValueW(buffer, key, ctypes.byref(ptr), ctypes.byref(count)), key)
                    return ptr, count.value

                ptr, count = query('\\')
                self.assertGreaterEqual(count, 52)
                self.assertEqual(struct.unpack('<6I', ctypes.string_at(ptr, 24)), (0xFEEF04BD, 0x10000, 0x10000, 0x80000, 0x10000, 0x80000))
                ptr, count = query('\\VarFileInfo\\Translation')
                self.assertEqual(ctypes.string_at(ptr, count), struct.pack('<HH', 0x0804, 1200))
                for key, value in expected('1.0.8').items():
                    ptr, count = query('\\StringFileInfo\\080404B0\\' + key)
                    self.assertEqual(ctypes.wstring_at(ptr, count).rstrip('\0'), value)


if __name__ == '__main__':
    unittest.main(verbosity=2)
