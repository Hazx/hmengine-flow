"""从 icon.svg 生成 PNG、ICO 和 ICNS，不依赖桌面图形环境。"""
import binascii
import pathlib
import struct
import zlib
import xml.etree.ElementTree as ET


def png(size, color=(255, 255, 255, 255)):
    def chunk(kind, data):
        return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', binascii.crc32(kind + data) & 0xffffffff)
    pixels = (b'\0' + bytes(color) * size) * size
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(pixels)) + chunk(b'IEND', b'')


def generate(directory):
    directory = pathlib.Path(directory)
    source = ET.parse(directory / 'icon.svg').getroot()
    rectangles = list(source)
    if len(rectangles) != 1 or rectangles[0].attrib.get('fill') not in ('white', '#fff', '#ffffff'):
        raise ValueError('更换自定义图标时请同时提供 icon.png、icon.ico、icon.icns')
    sizes = [16, 32, 48, 256]
    images = [png(n) for n in sizes]
    (directory / 'icon.png').write_bytes(images[-1])
    offset = 6 + 16 * len(sizes)
    entries = []
    for n, data in zip(sizes, images):
        entries.append(struct.pack('<BBBBHHII', n % 256, n % 256, 0, 0, 1, 32, len(data), offset))
        offset += len(data)
    (directory / 'icon.ico').write_bytes(struct.pack('<HHH', 0, 1, len(sizes)) + b''.join(entries) + b''.join(images))
    chunks = b''.join(kind + struct.pack('>I', len(data) + 8) + data for kind, data in [(b'ic07', png(128)), (b'ic08', png(256)), (b'ic09', png(512)), (b'ic10', png(1024))])
    (directory / 'icon.icns').write_bytes(b'icns' + struct.pack('>I', len(chunks) + 8) + chunks)


if __name__ == '__main__':
    import sys
    generate(sys.argv[1])
