"""从 icon.png 生成多尺寸 ICO、ICNS，保留原始 PNG；依赖 Pillow。"""
import io
import pathlib


def generate(directory):
    from PIL import Image

    directory = pathlib.Path(directory)
    with Image.open(directory / 'icon.png') as source:
        if source.format != 'PNG' or source.width != source.height:
            raise ValueError('icon.png 必须为正方形 PNG 图片，建议使用 1024×1024 或更高分辨率')
        image = source.convert('RGBA')

    # 先统一到 macOS 最大图标尺寸，缩放时保留透明度并使用 Lanczos 重采样。
    image = image.resize((1024, 1024), Image.Resampling.LANCZOS)
    ico = io.BytesIO()
    image.save(ico, format='ICO', sizes=[(n, n) for n in (16, 24, 32, 48, 64, 128, 256)])
    icns = io.BytesIO()
    image.save(icns, format='ICNS')
    (directory / 'icon.ico').write_bytes(ico.getvalue())
    (directory / 'icon.icns').write_bytes(icns.getvalue())


if __name__ == '__main__':
    import sys
    generate(sys.argv[1])
