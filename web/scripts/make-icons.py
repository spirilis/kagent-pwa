#!/usr/bin/env python3
"""Draws the home-screen icons into web/public/icons/: a white chat bubble on kagent purple with the three
purple "agent is working" dots, like the favicon.

Run with Pillow installed (python3 -I web/scripts/make-icons.py); the PNGs are committed.
"""
import os
from PIL import Image, ImageDraw

PURPLE, WHITE = (109, 40, 217, 255), (249, 250, 251, 255)  # kagent primary and text-on-primary
OUT = os.path.join(os.path.dirname(__file__), '..', 'public', 'icons')


def draw(size: int, safe: float) -> Image.Image:
    """safe: the fraction of the canvas the artwork may use (maskable icons keep inside the 80% circle)."""
    s = 4  # supersample, then shrink for smooth edges
    big = size * s
    img = Image.new('RGBA', (big, big), PURPLE)
    d = ImageDraw.Draw(img)
    w = big * safe
    x0, y0 = (big - w) / 2, big / 2 - w * 0.36
    x1, y1 = x0 + w, big / 2 + w * 0.22
    d.rounded_rectangle([x0, y0, x1, y1], radius=w * 0.16, fill=WHITE)
    # The tail, bottom left.
    d.polygon([(x0 + w * 0.18, y1 - 1), (x0 + w * 0.42, y1 - 1), (x0 + w * 0.14, y1 + w * 0.2)], fill=WHITE)
    r = w * 0.075
    cy = (y0 + y1) / 2
    for fx in (0.28, 0.5, 0.72):
        cx = x0 + w * fx
        d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=PURPLE)
    return img.resize((size, size), Image.LANCZOS)


os.makedirs(OUT, exist_ok=True)
for name, size, safe in [('icon-192.png', 192, 0.78), ('icon-512.png', 512, 0.78),
                         ('maskable-512.png', 512, 0.62), ('apple-touch-icon.png', 180, 0.74)]:
    draw(size, safe).convert('RGB').save(os.path.join(OUT, name), optimize=True)
    print('wrote', name)
