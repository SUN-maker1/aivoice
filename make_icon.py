"""生成应用图标 app.ico（圆角方块 + 品牌绿渐变 + 白色四角星）。只在重新设计图标时运行。"""
from pathlib import Path

from PIL import Image, ImageDraw

HERE = Path(__file__).resolve().parent
S = 1024
R = 230  # 圆角半径
CX = CY = S // 2


def lerp(a: int, b: int, t: float) -> int:
    return int(a + (b - a) * t)


def star(cx: int, cy: int, r: int, waist: float = 0.17):
    w = r * waist
    return [
        (cx, cy - r), (cx + w, cy - w), (cx + r, cy), (cx + w, cy + w),
        (cx, cy + r), (cx - w, cy + w), (cx - r, cy), (cx - w, cy - w),
    ]


def main() -> None:
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    # 渐变底
    grad = Image.new("RGBA", (S, S))
    gd = ImageDraw.Draw(grad)
    top, bottom = (25, 195, 156), (9, 110, 88)
    for y in range(S):
        t = y / (S - 1)
        gd.line([(0, y), (S, y)], fill=(*[lerp(top[i], bottom[i], t) for i in range(3)], 255))
    mask = Image.new("L", (S, S), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, S - 1, S - 1), radius=R, fill=255)
    img.paste(grad, (0, 0), mask)

    d = ImageDraw.Draw(img)
    # 主星 + 右上小星（品牌 ✦）
    d.polygon(star(CX - 30, CY + 20, 300), fill=(255, 255, 255, 255))
    d.polygon(star(CX + 190, CY - 200, 92), fill=(255, 255, 255, 235))

    out = HERE / "app.ico"
    img.save(out, format="ICO", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    img.resize((256, 256), Image.LANCZOS).save(HERE / "desktop" / ".backup" / "app-preview.png")
    print("written", out, out.stat().st_size, "bytes")


if __name__ == "__main__":
    main()
