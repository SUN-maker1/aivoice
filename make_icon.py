"""生成 SCODE 应用图标 app.ico（蓝紫渐变圆角方块 + 手绘 S 描边）。

造型与界面里的 Logo.vue / Mascot.vue 同一套：主色 #4d6bfe → #8b5cf6。
只在重新设计图标时运行：python make_icon.py
"""
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

HERE = Path(__file__).resolve().parent
S = 1024
R = 236  # 圆角半径（Windows 11 图标观感）

# S 的路径（24 网格，与 Logo.vue 的 SVG path 一致）
SEGS = [
    ((16.9, 7.5), (16.1, 5.9), (14.2, 4.9), (12.0, 4.9)),
    ((12.0, 4.9), (9.2, 4.9), (7.2, 6.5), (7.2, 8.6)),
    ((7.2, 8.6), (7.2, 10.8), (9.2, 11.6), (12.0, 12.2)),
    ((12.0, 12.2), (14.8, 12.8), (16.8, 13.7), (16.8, 15.9)),
    ((16.8, 15.9), (16.8, 18.0), (14.8, 19.6), (12.0, 19.6)),
    ((12.0, 19.6), (9.8, 19.6), (8.0, 18.6), (7.2, 17.0)),
]
STROKE_U = 2.9  # 24 网格下的线宽
TOP, BOTTOM = (109, 134, 255), (93, 70, 232)  # #6d86ff → #5d46e8（与吉祥物身体同族）


def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(len(a)))


def bez(p0, p1, p2, p3, t):
    u = 1 - t
    return (
        u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
        u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1],
    )


def s_points(scale: float, dx: float, dy: float, steps: int = 48):
    pts = []
    for seg in SEGS:
        for i in range(steps + 1):
            x, y = bez(*seg, i / steps)
            pts.append((x * scale + dx, y * scale + dy))
    return pts


def main() -> None:
    # 全程 2 倍超采样再缩回，描边才不会有锯齿
    ss = 2
    N = S * ss
    # 1) 渐变底（纵向，模拟左上打光）
    grad = Image.new("RGBA", (N, N))
    gd = ImageDraw.Draw(grad)
    for y in range(N):
        gd.line([(0, y), (N, y)], fill=(*lerp(TOP, BOTTOM, y / (N - 1)), 255))
    # 叠加一层左上柔光（模糊掉椭圆边缘，避免出现硬边亮块）
    light = Image.new("L", (N, N), 0)
    ImageDraw.Draw(light).ellipse((-N * 0.35, -N * 0.55, N * 0.85, N * 0.55), fill=56)
    light = light.filter(ImageFilter.GaussianBlur(N * 0.06))
    grad = Image.composite(Image.new("RGBA", (N, N), (255, 255, 255, 255)), grad, light)

    img = Image.new("RGBA", (N, N), (0, 0, 0, 0))
    mask = Image.new("L", (N, N), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, N - 1, N - 1), radius=R * ss, fill=255)
    img.paste(grad, (0, 0), mask)

    # 2) S：把 24 网格路径放大到画布中央（按包围盒居中）
    pts_u = s_points(1.0, 0, 0)
    xs = [p[0] for p in pts_u]
    ys = [p[1] for p in pts_u]
    bh = max(ys) - min(ys)
    scale = (N * 0.50) / bh
    w = STROKE_U * scale
    cx_u, cy_u = (min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2
    pts = s_points(scale, N / 2 - cx_u * scale, N / 2 - cy_u * scale, steps=400)

    # 沿路径铺密集圆点：比 line(width=..., joint='curve') 稳定，不会出现条纹缝隙
    layer = Image.new("RGBA", (N, N), (0, 0, 0, 0))
    ld = ImageDraw.Draw(layer)
    r = w / 2
    for x, y in pts:
        ld.ellipse((x - r, y - r, x + r, y + r), fill=(255, 255, 255, 255))
    img.alpha_composite(layer)

    img = img.resize((S, S), Image.LANCZOS)

    out = HERE / "app.ico"
    img.save(
        out,
        format="ICO",
        sizes=[(16, 16), (20, 20), (24, 24), (32, 32), (40, 40), (48, 48), (64, 64), (128, 128), (256, 256)],
    )
    prev = HERE / "desktop" / ".backup" / "app-preview.png"
    prev.parent.mkdir(parents=True, exist_ok=True)
    img.resize((256, 256), Image.LANCZOS).save(prev)

    # 4) 小尺寸对照图：看 16/24/32/48/64 是否还认得出
    sheet = Image.new("RGBA", (400, 120), (24, 24, 24, 255))
    x = 16
    for s in (16, 24, 32, 48, 64):
        im = img.resize((s, s), Image.LANCZOS)
        sheet.alpha_composite(im, (x, 30))
        x += s + 18
    sheet.save(HERE / "desktop" / ".backup" / "app-sizes.png")

    print("written", out, out.stat().st_size, "bytes")


if __name__ == "__main__":
    main()
