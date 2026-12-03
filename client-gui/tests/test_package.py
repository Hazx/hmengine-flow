"""验证 PNG 图标转换、ZIP 权限、符号链接、路径边界和 PE 图标资源。"""
import importlib.util
import pathlib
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
