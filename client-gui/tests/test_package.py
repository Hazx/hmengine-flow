"""验证许可材料合并、PNG 图标转换、ZIP 权限、符号链接及 PE 图标资源。"""
import hashlib
import importlib.util
import pathlib
import re
import stat
import struct
import sys
import tempfile
import unittest
import zipfile

BUILD = pathlib.Path(__file__).resolve().parents[1] / 'build'


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, BUILD / file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


pack = load('package', 'package.py')
icons = load('icons', 'icons.py')
pe = load('pe_icon', 'pe-icon.py')


class Notices(unittest.TestCase):
    def fixture(self, root):
        source = root / 'licenses'
        entries = {
            'mihomo.LICENSE': b'GPL license text\nCopyright Core Authors\n',
            'Go.LICENSE': b'BSD license text\nCopyright Go Authors\n',
            'SOURCE.txt': b'https://example.org/core/commit\nModified core source follows.\n',
            'modules.txt': b'example.org/alpha|v1.0.0\nexample.org/beta|v2.0.0\n',
            'hmflow_tls.go': '// TLS 修改\npackage vmess\n'.encode('utf-8'),
            'hmflow_health.go': b'// Native AnyTLS heartbeat\npackage anytls\n',
            'hmflow_dns.go': '// DNS 修改\npackage dns\n'.encode('utf-8'),
            'patch-core.py': b'# Source transformation\nprint("patch")\n',
            'modules/alpha@v1/LICENSE': b'Shared license\nCopyright Alpha\n',
            'modules/beta@v2/NOTICE': b'Shared license\nCopyright Alpha\n',
            'modules/gamma@v1/LICENSE': b'Shared license\nCopyright Gamma\n',
            'modules/delta@v1/LICENSE': b'Shared license\r\nCopyright Alpha\r\n',
        }
        for name, data in entries.items():
            file = source / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(data)
        extra = {}
        for name, data in {'HMengine-Flow.LICENSE': b'Project GPL license\n',
                           'rules.LICENSE': b'Rules license\nCopyright Rule Authors\n'}.items():
            file = root / name
            file.write_bytes(data)
            extra[name] = file
            entries[name] = data
        return source, extra, entries

    def test_preserves_every_original_byte_and_deduplicates_exact_content(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            source, extra, entries = self.fixture(root)
            output = root / 'THIRD-PARTY-NOTICES.txt'
            pack.write_notices(source, output, extra)
            result = output.read_bytes()
            index = dict(re.findall(rb'^(.+)\t->\t(\d+)$', result, re.MULTILINE))
            self.assertEqual(set(index), {name.encode() for name in entries})
            self.assertEqual(index[b'modules/alpha@v1/LICENSE'], index[b'modules/beta@v2/NOTICE'])
            self.assertNotEqual(index[b'modules/alpha@v1/LICENSE'], index[b'modules/gamma@v1/LICENSE'])
            self.assertNotEqual(index[b'modules/alpha@v1/LICENSE'], index[b'modules/delta@v1/LICENSE'])
            self.assertEqual(result.count(b'===== BEGIN '), len(set(entries.values())))
            for name, original in entries.items():
                number = index[name.encode()]
                block = result.split(b'===== BEGIN ' + number + b' =====\n', 1)[1]
                header, content = block.split(b'\n\n', 1)
                self.assertIn(b'Bytes: ' + str(len(original)).encode(), header)
                self.assertIn(hashlib.sha256(original).hexdigest().encode(), header)
                self.assertEqual(content[:len(original)], original)
                self.assertTrue(content[len(original):].startswith(b'\n===== END ' + number + b' =====\n'))

    def test_output_is_independent_of_build_path_and_input_order(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            first, extra, _ = self.fixture(root / 'first')
            second, other_extra, _ = self.fixture(root / 'second')
            pack.write_notices(first, root / 'a.txt', extra)
            pack.write_notices(second, root / 'b.txt', dict(reversed(list(other_extra.items()))))
            self.assertEqual((root / 'a.txt').read_bytes(), (root / 'b.txt').read_bytes())
            self.assertNotIn(str(root).encode(), (root / 'a.txt').read_bytes())

    def test_release_zip_has_one_notice_file_and_keeps_electron_licenses(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            source, extra, _ = self.fixture(root / 'build')
            release = root / 'HMengine-Flow'
            release.mkdir()
            originals = {'LICENSE': b'Electron license\r\n',
                         'LICENSES.chromium.html': b'<html>Chromium notices</html>\n',
                         'HMengine-Flow.app/Contents/Resources/LICENSE': b'Mac Electron license\n'}
            for name, data in originals.items():
                file = release / name
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_bytes(data)
            pack.write_notices(source, release / 'THIRD-PARTY-NOTICES.txt', extra)
            pack.make_zip(release, root / 'release.zip')
            with zipfile.ZipFile(root / 'release.zip') as archive:
                self.assertIn('HMengine-Flow/THIRD-PARTY-NOTICES.txt', archive.namelist())
                self.assertFalse(any(name.startswith('HMengine-Flow/licenses/') for name in archive.namelist()))
                for name, data in originals.items():
                    self.assertEqual(archive.read('HMengine-Flow/' + name), data)

    def test_missing_material_and_duplicate_names_fail(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            source, extra, _ = self.fixture(root)
            with self.assertRaisesRegex(ValueError, '名称重复'):
                pack.write_notices(source, root / 'out.txt', {'Go.LICENSE': extra['rules.LICENSE']})
            for name in ('mihomo.LICENSE', 'Go.LICENSE', 'SOURCE.txt', 'modules.txt', 'hmflow_tls.go', 'hmflow_dns.go', 'patch-core.py'):
                with self.subTest(name=name):
                    file = source / name
                    data = file.read_bytes()
                    file.unlink()
                    with self.assertRaisesRegex(ValueError, '材料不完整'):
                        pack.write_notices(source, root / 'out.txt', extra)
                    file.write_bytes(data)

    @unittest.skipIf(sys.platform == 'win32', '需要 Unix 符号链接支持')
    def test_notice_symlinks_are_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            source, extra, _ = self.fixture(root)
            (source / 'linked.LICENSE').symlink_to(extra['rules.LICENSE'])
            with self.assertRaisesRegex(ValueError, '符号链接'):
                pack.write_notices(source, root / 'out.txt', extra)


class Packaging(unittest.TestCase):
    def test_archive_rejects_escape(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            archive = root / 'bad.zip'
            with zipfile.ZipFile(archive, 'w') as z:
                z.writestr('../outside', 'bad')
            with self.assertRaises(ValueError):
                pack.extract(archive, root / 'out')

    @unittest.skipIf(sys.platform == 'win32', '需要 Unix 可执行权限支持')
    def test_zip_keeps_executable_permissions(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            source = root / 'Flow'; source.mkdir()
            file = source / 'program'; file.write_text('binary'); file.chmod(0o755)
            pack.make_zip(source, root / 'out.zip')
            with zipfile.ZipFile(root / 'out.zip') as z:
                self.assertTrue(z.getinfo('Flow/program').external_attr >> 16 & 0o111)

    @unittest.skipIf(sys.platform == 'win32', '需要 Unix 符号链接支持')
    def test_mac_framework_links_roundtrip(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=pathlib.Path(tmp); source=root/'Flow'; source.mkdir()
            (source/'A').mkdir(); (source/'A'/'file').write_text('data'); (source/'Current').symlink_to('A')
            pack.make_zip(source,root/'out.zip'); pack.extract(root/'out.zip',root/'unpacked')
            self.assertTrue((root/'unpacked/Flow/Current').is_symlink())
            self.assertEqual((root/'unpacked/Flow/Current/file').read_text(),'data')

    def test_png_generates_multisize_icons_without_changing_source(self):
        from PIL import Image

        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            source = root / 'icon.png'
            Image.new('RGBA', (1024, 1024), (20, 40, 80, 128)).save(source)
            original = source.read_bytes()
            icons.generate(root)
            self.assertEqual(source.read_bytes(), original)
            with Image.open(root / 'icon.ico') as ico:
                self.assertEqual(ico.ico.sizes(), {(n, n) for n in (16, 24, 32, 48, 64, 128, 256)})
                for size in ico.ico.sizes():
                    frame = ico.ico.getimage(size).convert('RGBA')
                    self.assertEqual(frame.size, size)
                    self.assertEqual(frame.getpixel((0, 0))[3], 128)
                    self.assertLess(frame.getpixel((0, 0))[0], 30)
            with Image.open(root / 'icon.icns') as icns:
                for size in icns.info['sizes']:
                    icns.size = size
                    icns.load()
                    self.assertEqual(icns.convert('RGBA').getpixel((0, 0))[3], 128)
                self.assertIn((1024, 1024), {(w * scale, h * scale) for w, h, scale in icns.info['sizes']})

    def test_icon_source_must_be_square_png(self):
        from PIL import Image

        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            Image.new('RGB', (1024, 512)).save(root / 'icon.png')
            with self.assertRaises(ValueError):
                icons.generate(root)
            Image.new('RGB', (1024, 1024)).save(root / 'icon.png', format='JPEG')
            with self.assertRaises(ValueError):
                icons.generate(root)

    def test_existing_electron_pe_icon(self):
        if len(sys.argv) < 2 or not pathlib.Path(sys.argv[1]).is_file():
            self.skipTest('未指定 Electron PE 样本')
        executable=pathlib.Path(sys.argv[1]).read_bytes()
        ico=(BUILD.parent/'assets/icon.ico').read_bytes()
        output=pe.replace_icon(executable,ico)
        header=struct.unpack_from('<I',output,0x3c)[0]
        original_header=struct.unpack_from('<I',executable,0x3c)[0]
        self.assertEqual(struct.unpack_from('<H',output,header+6)[0],struct.unpack_from('<H',executable,original_header+6)[0]+1)
        self.assertIn(b'.hficon\0',output[:4096])


if __name__ == '__main__':
    unittest.main(argv=[sys.argv[0]])
