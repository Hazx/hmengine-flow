"""从独立的 PNG 图标源生成 Android 图标资源。"""
from pathlib import Path


def generate(root):
    from PIL import Image
    root = Path(root)
    with Image.open(root / 'assets/icon.png') as source:
        if source.format != 'PNG' or source.width != source.height:
            raise ValueError('图标须为正方形 PNG')
        image = source.convert('RGBA')
    res = root / 'app/src/main/res'
    for density, size in [('mdpi', 48), ('hdpi', 72), ('xhdpi', 96), ('xxhdpi', 144), ('xxxhdpi', 192)]:
        folder = res / ('mipmap-' + density)
        folder.mkdir(parents=True, exist_ok=True)
        image.resize((size, size), Image.Resampling.LANCZOS).save(folder / 'ic_launcher.png')
    drawable = res / 'drawable'
    drawable.mkdir(parents=True, exist_ok=True)
    # 108dp 画布中保留安全区域，避免自适应图标遮罩裁掉标识。
    canvas = Image.new('RGBA', (432, 432), 'white')
    icon = image.resize((264, 264), Image.Resampling.LANCZOS)
    canvas.alpha_composite(icon, (84, 84))
    canvas.save(drawable / 'icon_foreground.png')
    folder = res / 'mipmap-anydpi-v26'
    folder.mkdir(parents=True, exist_ok=True)
    (folder / 'ic_launcher.xml').write_text('<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android"><background android:drawable="@android:color/white"/><foreground android:drawable="@drawable/icon_foreground"/></adaptive-icon>\n', encoding='utf-8')


if __name__ == '__main__':
    generate(Path(__file__).resolve().parents[1])
