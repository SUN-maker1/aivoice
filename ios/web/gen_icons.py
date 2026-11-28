import struct
import zlib


def png(size: int, path: str) -> None:
    ss = 4  # 超采样，边缘平滑
    w = size * ss
    bg = (16, 16, 16)
    ring = (19, 166, 136)
    core = (111, 240, 205)

    cx = cy = w / 2
    r1 = w * 0.30
    r2 = w * 0.19

    rows = []
    for y in range(w):
        row = bytearray([0])
        for x in range(w):
            dx = x - cx
            dy = y - cy
            d = (dx * dx + dy * dy) ** 0.5
            if d <= r2:
                c = core
            elif d <= r1:
                c = ring
            else:
                c = bg
            row += bytes(c)
        rows.append(bytes(row))

    # 超采样缩放
    raw = bytearray()
    for y in range(size):
        raw.append(0)
        for x in range(size):
            acc = [0, 0, 0]
            for dy in range(ss):
                row = rows[y * ss + dy]
                base = x * ss * 3
                for dx in range(ss):
                    o = base + dx * 3
                    acc[0] += row[o + 1]
                    acc[1] += row[o + 2]
                    acc[2] += row[o + 3]
            n = ss * ss
            raw += bytes((acc[0] // n, acc[1] // n, acc[2] // n))

    def chunk(tag: bytes, data: bytes) -> bytes:
        return (
            struct.pack(">I", len(data))
            + tag
            + data
            + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
        )

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0)
    out = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(bytes(raw), 9)) + chunk(b"IEND", b"")
    with open(path, "wb") as f:
        f.write(out)
    print(f"{path}: {len(out)} bytes")


png(180, "D:/ios/web/public/icon-180.png")
png(512, "D:/ios/web/public/icon-512.png")
