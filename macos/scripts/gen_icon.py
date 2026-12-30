#!/usr/bin/env python3
"""生成图改匠 App 图标（1024×1024 PNG）：蓝色渐变圆角底 + 白色「改」字 + 右下角小画框。
用法：.venv/bin/python macos/scripts/gen_icon.py
"""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont, ImageFilter

ROOT = Path(__file__).resolve().parent.parent.parent
OUT = Path(__file__).resolve().parent / "AppIcon_1024.png"
S = 1024


def gradient(size, c1, c2):
    img = Image.new("RGB", (size, size), c1)
    d = ImageDraw.Draw(img)
    for y in range(size):
        t = y / (size - 1)
        r = int(c1[0] + (c2[0] - c1[0]) * t)
        g = int(c1[1] + (c2[1] - c1[1]) * t)
        b = int(c1[2] + (c2[2] - c1[2]) * t)
        d.line([(0, y), (size, y)], fill=(r, g, b))
    return img


def font(size, bold=True):
    cands = [
        "/System/Library/Fonts/PingFang.ttc",
        "/System/Library/Fonts/STHeiti Medium.ttc",
        "/System/Library/Fonts/Hiragino Sans GB.ttc",
    ]
    for p in cands:
        if not Path(p).exists():
            continue
        for idx in (range(0, 20) if p.endswith("PingFang.ttc") else [1, 0]):
            try:
                f = ImageFont.truetype(p, size, index=idx)
                name = f.getname()[0] if hasattr(f, "getname") else ""
                if bold and ("Semibold" in name or "Medium" in name or p.endswith("Medium.ttc")):
                    return f
                if not bold:
                    return f
            except Exception:
                continue
    return ImageFont.load_default()


def main():
    base = gradient(S, (58, 140, 255), (24, 78, 214)).convert("RGBA")
    mask = Image.new("L", (S, S), 0)
    ImageDraw.Draw(mask).rounded_rectangle([40, 40, S - 40, S - 40], radius=190, fill=255)
    icon = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    icon.paste(base, (0, 0), mask)

    # 顶部高光
    hi = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    ImageDraw.Draw(hi).ellipse([-220, -520, S + 220, 420], fill=(255, 255, 255, 34))
    hi.putalpha(Image.composite(hi.getchannel("A"), Image.new("L", (S, S), 0), mask))
    icon = Image.alpha_composite(icon, hi)

    d = ImageDraw.Draw(icon)
    # 白色「改」
    f = font(600)
    text = "改"
    bbox = d.textbbox((0, 0), text, font=f)
    tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
    tx = (S - tw) / 2 - bbox[0]
    ty = (S - th) / 2 - bbox[1] - 26
    sh = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    ImageDraw.Draw(sh).text((tx, ty + 14), text, font=f, fill=(10, 30, 90, 110))
    sh = sh.filter(ImageFilter.GaussianBlur(14))
    icon = Image.alpha_composite(icon, sh)
    d = ImageDraw.Draw(icon)
    d.text((tx, ty), text, font=f, fill=(255, 255, 255, 250))

    # 右下角小画框（图片元素）
    bx0, by0, bx1, by1 = 640, 640, 880, 880
    d.rounded_rectangle([bx0, by0, bx1, by1], radius=36, fill=(255, 255, 255, 240))
    d.rounded_rectangle([bx0 + 22, by0 + 22, bx1 - 22, by1 - 22], radius=20, fill=(36, 100, 232, 255))
    d.ellipse([bx0 + 56, by0 + 58, bx0 + 104, by0 + 106], fill=(255, 214, 102, 255))
    d.polygon([(bx0 + 34, by1 - 40), (bx0 + 118, by0 + 120), (bx0 + 176, by1 - 64), (bx0 + 220, by0 + 150), (bx1 - 36, by1 - 40)],
              fill=(255, 255, 255, 245))
    d.rounded_rectangle([bx0 + 22, by0 + 22, bx1 - 22, by1 - 22], radius=20, outline=(255, 255, 255, 255), width=10)

    # 外描边
    d.rounded_rectangle([40, 40, S - 40, S - 40], radius=190, outline=(255, 255, 255, 70), width=10)

    OUT.parent.mkdir(parents=True, exist_ok=True)
    icon.save(OUT)
    print("icon ->", OUT, icon.size)


if __name__ == "__main__":
    main()
