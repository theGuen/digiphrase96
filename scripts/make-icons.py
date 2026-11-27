#!/usr/bin/env python3
"""Draws the PWA icons (teal desktop, 4x4 silver pads with a few green LEDs) with the standard library only."""
import struct, zlib, os

def png(path, size):
    teal, silver, hi, lo, dk, led, ledd = (0,128,128), (192,192,192), (255,255,255), (128,128,128), (0,0,0), (51,255,51), (90,90,90)
    px = [[teal for _ in range(size)] for _ in range(size)]
    def rect(x0, y0, x1, y1, c):
        for y in range(max(0, y0), min(size, y1)):
            row = px[y]
            for x in range(max(0, x0), min(size, x1)):
                row[x] = c
    margin = size * 0.17                      # keeps the artwork inside the maskable safe zone
    gap = size * 0.035
    cell = (size - 2 * margin - 3 * gap) / 4
    b = max(1, round(size / 128))             # bevel width
    lit = {(0, 0), (1, 1), (2, 3), (3, 2), (3, 0)}
    for r in range(4):
        for c in range(4):
            x0 = round(margin + c * (cell + gap)); y0 = round(margin + r * (cell + gap))
            x1 = round(x0 + cell); y1 = round(y0 + cell)
            rect(x0, y0, x1, y1, dk)
            rect(x0, y0, x1 - b, y1 - b, hi)
            rect(x0 + b, y0 + b, x1 - b, y1 - b, lo)
            rect(x0 + b, y0 + b, x1 - 2 * b, y1 - 2 * b, silver)
            s = round(cell * 0.2)
            lx, ly = x0 + round(cell * 0.18), y1 - round(cell * 0.18) - s
            rect(lx, ly, lx + s, ly + s, led if (r, c) in lit else ledd)
    raw = b''.join(b'\x00' + bytes(v for p in row for v in p) for row in px)
    def chunk(t, d):
        body = t + d
        return struct.pack('>I', len(d)) + body + struct.pack('>I', zlib.crc32(body) & 0xffffffff)
    data = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b'')
    with open(path, 'wb') as f:
        f.write(data)

out = os.path.join(os.path.dirname(__file__), '..', 'public')
png(os.path.join(out, 'icon-192.png'), 192)
png(os.path.join(out, 'icon-512.png'), 512)
png(os.path.join(out, 'apple-touch-icon.png'), 180)
