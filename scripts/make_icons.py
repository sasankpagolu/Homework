#!/usr/bin/env python3
"""Generate the app icons. Stdlib only -- no PIL, no ImageMagick.

Draws a checkmark on a diagonal blue gradient, supersampled 3x for smooth
edges, and writes 180/192/512 px PNGs into static/icons/.

    python3 scripts/make_icons.py
"""

import os
import struct
import zlib

OUT_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                       "static", "icons")
SIZES = (180, 192, 512)
SS = 3  # supersampling factor

TOP = (0x3D, 0x8B, 0xE8)
BOTTOM = (0x1E, 0x5A, 0xAE)
INK = (0xFF, 0xFF, 0xFF)

# Checkmark in normalised coords, drawn full-bleed: iOS applies its own corner
# mask to a home-screen icon, so rounding it here would double up.
STROKE = [(0.26, 0.52), (0.43, 0.69), (0.74, 0.34)]
WIDTH = 0.085


def dist_to_segment(px, py, ax, ay, bx, by):
    dx, dy = bx - ax, by - ay
    span = dx * dx + dy * dy
    t = 0.0 if span == 0 else max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / span))
    cx, cy = ax + t * dx, ay + t * dy
    return ((px - cx) ** 2 + (py - cy) ** 2) ** 0.5


def render(size):
    big = size * SS
    half = WIDTH / 2.0
    # Accumulate at supersampled resolution, then box-filter down to `size`.
    acc = [[[0, 0, 0] for _ in range(size)] for _ in range(size)]

    for y in range(big):
        ny = y / (big - 1.0)
        base = tuple(int(TOP[i] + (BOTTOM[i] - TOP[i]) * ny) for i in range(3))
        oy = y // SS
        for x in range(big):
            nx = x / (big - 1.0)
            d = min(dist_to_segment(nx, ny, *STROKE[i], *STROKE[i + 1])
                    for i in range(len(STROKE) - 1))
            px = INK if d <= half else base
            cell = acc[oy][x // SS]
            cell[0] += px[0]
            cell[1] += px[1]
            cell[2] += px[2]

    n = SS * SS
    return [bytes(bytearray(
        v for cell in row for v in (cell[0] // n, cell[1] // n, cell[2] // n)
    )) for row in acc]


def write_png(path, rows, size):
    raw = b"".join(b"\x00" + row for row in rows)

    def chunk(kind, data):
        return (struct.pack(">I", len(data)) + kind + data
                + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF))

    png = (b"\x89PNG\r\n\x1a\n"
           + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0))
           + chunk(b"IDAT", zlib.compress(raw, 9))
           + chunk(b"IEND", b""))
    with open(path, "wb") as fh:
        fh.write(png)


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    for size in SIZES:
        path = os.path.join(OUT_DIR, "icon-%d.png" % size)
        write_png(path, render(size), size)
        print("wrote %s (%d bytes)" % (path, os.path.getsize(path)))


if __name__ == "__main__":
    main()
