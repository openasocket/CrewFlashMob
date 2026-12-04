#!/usr/bin/env python3
"""
Builds CrewFlashMob multi-theme production assets directly from the canonical Crew Universe
character portraits in `assets/cast/`, following Hipster's Gallery Daylight & Studio Espresso
visual system:
  - Square 5-persona Core Build FlashMob emblem (logo.png, logo-dark.png, sticker.png)
  - Widescreen 9-persona Crew FlashMob ensemble hero (hero.png, hero-dark.png)
  - Gallery Daylight (light) & Studio Espresso (dark) badges and verification seals (PNG + SVG)
  - Multi-size favicon.ico, PNG app icons (16..1024), and macOS crew-flashmob.icns icon suite.

Usage:
  python3 scripts/build-assets.py [--icon 1|2|3]
  # or:
  uv run --with pillow python3 scripts/build-assets.py [--icon 1|2|3]
"""

import argparse
import base64
import io
import math
import os
import subprocess
import sys
from collections import deque
from pathlib import Path
from xml.sax.saxutils import escape, quoteattr
from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont, ImageOps

ROOT = Path(__file__).resolve().parent.parent
ASSETS = ROOT / "assets"
CAST_DIR = ASSETS / "cast"
ICONS_DIR = ASSETS / "icons"


def load_mono_font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont:
    linux_paths = (
        [
            "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf",
            "/usr/share/fonts/TTF/DejaVuSansMono-Bold.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
            "/usr/share/fonts/TTF/DejaVuSansMono.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationMono-Bold.ttf",
            "/usr/share/fonts/truetype/liberation2/LiberationMono-Bold.ttf",
            "/usr/share/fonts/liberation-mono/LiberationMono-Bold.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf",
            "/usr/share/fonts/truetype/liberation2/LiberationMono-Regular.ttf",
            "/usr/share/fonts/liberation-mono/LiberationMono-Regular.ttf",
        ]
        if bold
        else [
            "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
            "/usr/share/fonts/TTF/DejaVuSansMono.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf",
            "/usr/share/fonts/truetype/liberation2/LiberationMono-Regular.ttf",
            "/usr/share/fonts/liberation-mono/LiberationMono-Regular.ttf",
        ]
    )
    windows_paths = (
        ["C:/Windows/Fonts/consolab.ttf", "C:/Windows/Fonts/consola.ttf"]
        if bold
        else ["C:/Windows/Fonts/consola.ttf"]
    )
    candidates = [
        "/System/Library/Fonts/SFNSMono.ttf",
        "/System/Library/Fonts/Menlo.ttc",
        "/System/Library/Fonts/Monaco.ttf",
        "/Library/Fonts/Courier New Bold.ttf" if bold else "/Library/Fonts/Courier New.ttf",
        "/System/Library/Fonts/Supplemental/Courier New Bold.ttf"
        if bold
        else "/System/Library/Fonts/Supplemental/Courier New.ttf",
        *linux_paths,
        *windows_paths,
    ]
    for c in candidates:
        if os.path.exists(c):
            try:
                idx = 1 if (bold and c.endswith(".ttc")) else 0
                return ImageFont.truetype(c, size=size, index=idx)
            except Exception:
                try:
                    return ImageFont.truetype(c, size=size)
                except Exception:
                    continue
    return ImageFont.load_default()


def normalize_to_ink_gray(src_path: Path) -> Image.Image:
    """Flattens any RGBA/RGB portrait onto pure white and normalizes high-contrast comic ink."""
    im = Image.open(src_path).convert("RGBA")
    bg = Image.new("RGBA", im.size, (255, 255, 255, 255))
    flat = Image.alpha_composite(bg, im).convert("L")
    lut = []
    for i in range(256):
        if i > 228:
            lut.append(255)
        elif i < 50:
            lut.append(0)
        else:
            val = int((i - 50) * 255 / (228 - 50))
            lut.append(max(0, min(255, val)))
    return flat.point(lut)


def keep_main_portrait_mask(binary_ink: Image.Image) -> Image.Image:
    """
    Removes detached outer ink-splatter dots so overlapping portraits never drop stray dots
    onto neighboring teammates' faces. Works on a 4x downsampled mask for instant speed.
    """
    w, h = binary_ink.size
    scale = 4
    sw, sh = max(1, w // scale), max(1, h // scale)
    small = binary_ink.resize((sw, sh), Image.Resampling.BILINEAR)
    # Slightly dilate so thin hair/propeller/collar strokes stay connected to the main head
    connected = small.filter(ImageFilter.MaxFilter(size=5)).point(lambda p: 255 if p > 20 else 0)
    px = connected.load()

    visited = [[False] * sw for _ in range(sh)]
    components = []
    for y in range(sh):
        for x in range(sw):
            if px[x, y] > 0 and not visited[y][x]:
                q = deque([(x, y)])
                visited[y][x] = True
                cells = []
                while q:
                    cx, cy = q.popleft()
                    cells.append((cx, cy))
                    for dx, dy in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                        nx, ny = cx + dx, cy + dy
                        if 0 <= nx < sw and 0 <= ny < sh and not visited[ny][nx] and px[nx, ny] > 0:
                            visited[ny][nx] = True
                            q.append((nx, ny))
                components.append(cells)

    if not components:
        return binary_ink

    largest = max(len(c) for c in components)
    keep_small = Image.new("L", (sw, sh), 0)
    kpx = keep_small.load()
    # Keep the main portrait + any substantial nearby piece (>= 8% of largest)
    threshold = max(35, int(largest * 0.08))
    for comp in components:
        if len(comp) >= threshold:
            for cx, cy in comp:
                kpx[cx, cy] = 255

    keep_full = keep_small.resize((w, h), Image.Resampling.BILINEAR).filter(ImageFilter.MaxFilter(size=9))
    keep_full = keep_full.point(lambda p: 255 if p > 40 else 0)
    return ImageChops.multiply(binary_ink, keep_full)


def extract_clean_portrait_cutout(src_path: Path, halo_px: int = 10) -> Image.Image:
    """
    Returns a tightly cropped RGBA cutout of a canonical Crew portrait:
      - Opaque white interior (so faces never bleed through when layered in front of teammates)
      - Smooth white separation halo around the contour
      - Detached splatter specks stripped cleanly
    """
    gray = normalize_to_ink_gray(src_path)
    inv = ImageOps.invert(gray)
    raw_bin = inv.point(lambda p: 255 if p > 28 else 0)
    main_bin = keep_main_portrait_mask(raw_bin)

    # Mask the grayscale ink to only the main portrait region
    clean_inv = ImageChops.multiply(inv, main_bin.point(lambda p: 255 if p > 0 else 0))

    # Build solid interior fill (close small contour gaps, flood-fill outside)
    closed = main_bin.filter(ImageFilter.MaxFilter(size=15))
    w, h = closed.size
    flood = closed.copy()
    for corner in ((0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1)):
        if flood.getpixel(corner) == 0:
            ImageDraw.floodfill(flood, corner, 128)
    interior = flood.point(lambda p: 0 if p == 128 else 255)
    body_mask = ImageChops.lighter(main_bin, interior)

    # Smooth circular white separation halo
    if halo_px > 0:
        halo_mask = body_mask.filter(ImageFilter.GaussianBlur(radius=halo_px * 0.7))
        halo_mask = halo_mask.point(lambda p: 255 if p > 24 else int(p * 10) if p > 6 else 0)
        halo_mask = halo_mask.filter(ImageFilter.GaussianBlur(radius=1.0))
        halo_mask = halo_mask.point(lambda p: 255 if p > 180 else int(p * 1.4) if p > 16 else 0)
    else:
        halo_mask = body_mask

    white_matte = Image.new("RGBA", (w, h), (255, 255, 255, 0))
    white_matte.putalpha(halo_mask)

    zero = Image.new("L", (w, h), 0)
    ink_rgba = Image.merge("RGBA", (zero, zero, zero, clean_inv))
    cutout = Image.alpha_composite(white_matte, ink_rgba)

    bbox = halo_mask.point(lambda p: 255 if p > 20 else 0).getbbox()
    if bbox:
        cutout = cutout.crop(bbox)
    return cutout


def place_cutout(canvas: Image.Image, cutout: Image.Image, center_x: int, center_y: int, target_h: int):
    """Resizes cutout preserving aspect ratio and alpha-composites centered at (center_x, center_y)."""
    scale = target_h / float(cutout.height)
    new_w = max(1, int(round(cutout.width * scale)))
    resized = cutout.resize((new_w, target_h), Image.Resampling.LANCZOS)
    x0 = int(round(center_x - new_w / 2))
    y0 = int(round(center_y - target_h / 2))
    canvas.alpha_composite(resized, (x0, y0))


def draw_ink_splatters(draw: ImageDraw.ImageDraw, points: list[tuple[int, int, int]]):
    """Draws Crew's signature organic monochrome ink-splatter dots around an ensemble silhouette."""
    for x, y, r in points:
        draw.ellipse([x - r, y - r, x + r, y + r], fill=(0, 0, 0, 255))


def draw_central_flash_spark(canvas: Image.Image, cx: int, cy: int, scale: float):
    """Draws a bold hand-inked comic lightning-bolt spark at the nexus of the 5-persona huddle."""
    layer = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)

    # Outer crisp white separation silhouette + bold comic lightning bolt
    s = scale
    bolt = [
        (cx + s * 0.22, cy - s * 1.00),
        (cx - s * 0.56, cy + s * 0.08),
        (cx + s * 0.00, cy + s * 0.08),
        (cx - s * 0.24, cy + s * 1.00),
        (cx + s * 0.58, cy - s * 0.12),
        (cx + s * 0.02, cy - s * 0.12),
    ]
    # Soft white separation backing behind the bolt
    mask = Image.new("L", canvas.size, 0)
    md = ImageDraw.Draw(mask)
    md.polygon(bolt, fill=255)
    halo = mask.filter(ImageFilter.GaussianBlur(radius=10)).point(lambda p: 255 if p > 20 else 0)
    white_back = Image.new("RGBA", canvas.size, (255, 255, 255, 0))
    white_back.putalpha(halo)
    layer = Image.alpha_composite(layer, white_back)
    d = ImageDraw.Draw(layer)

    # Bold black comic lightning bolt with crisp inner highlight slit
    d.polygon(bolt, fill=(0, 0, 0, 255))
    inner_bolt = [
        (cx + s * 0.08, cy - s * 0.62),
        (cx - s * 0.28, cy - s * 0.04),
        (cx + s * 0.08, cy - s * 0.04),
        (cx - s * 0.08, cy + s * 0.56),
        (cx + s * 0.30, cy - s * 0.02),
        (cx - s * 0.04, cy - s * 0.02),
    ]
    d.polygon(inner_bolt, fill=(255, 255, 255, 255))

    # Crisp short tapered comic spark wedges around the bolt
    for deg in (-150, -30, 30, 150):
        ang = math.radians(deg)
        p0 = (cx + math.cos(ang) * (s * 0.72), cy + math.sin(ang) * (s * 0.72))
        p1 = (cx + math.cos(ang) * (s * 1.15), cy + math.sin(ang) * (s * 1.15))
        d.line([p0, p1], fill=(0, 0, 0, 255), width=max(5, int(s * 0.09)))

    canvas.alpha_composite(layer)


def build_ensemble_emblem(cast: dict[str, Image.Image]) -> Image.Image:
    """
    Composes the tight square 5-persona Core Build FlashMob emblem directly from canonical Crew portraits:
      - Top-center: PropellerHead (Danny)
      - Mid-left: Hipster (Slick Samuel)
      - Mid-right: EdgeLord (Red-Team Ron)
      - Front-left: NeckBeard (Ashy Larry)
      - Front-right: RainMaker (Value Valentina)
      - Center nexus: crisp hand-inked FlashMob comic lightning spark
    """
    W, H = 1200, 1200
    canvas = Image.new("RGBA", (W, H), (255, 255, 255, 0))

    # Tight unified huddle so the dark-mode die-cut forms one crisp cohesive sticker
    place_cutout(canvas, cast["propellerhead"], 600, 330, 505)
    place_cutout(canvas, cast["hipster"], 355, 540, 465)
    place_cutout(canvas, cast["edgelord"], 845, 535, 465)
    place_cutout(canvas, cast["neckbeard"], 430, 810, 480)
    place_cutout(canvas, cast["rainmaker"], 775, 820, 470)

    # Bold comic lightning spark uniting the 5 specialists at center
    draw_central_flash_spark(canvas, 600, 610, 92)

    # Tightly hugged ink-splatter dots (stays integrated inside the single vinyl sticker contour)
    splat = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    sd = ImageDraw.Draw(splat)
    draw_ink_splatters(
        sd,
        [
            (372, 268, 7), (392, 248, 4),
            (826, 265, 7), (806, 245, 4),
            (178, 700, 7), (165, 678, 4),
            (1022, 695, 7), (1035, 672, 4),
            (600, 1025, 7), (582, 1012, 4),
        ],
    )
    canvas.alpha_composite(splat)

    white = Image.new("RGBA", (W, H), (255, 255, 255, 255))
    return Image.alpha_composite(white, canvas)


def draw_tapered_ray(draw: ImageDraw.ImageDraw, cx: int, cy: int, deg: float, r0: float, r1: float, base_w: float):
    """Draws a crisp hand-inked tapered comic burst ray."""
    ang = math.radians(deg)
    perp = ang + math.pi / 2.0
    p0 = (cx + math.cos(ang) * r0, cy + math.sin(ang) * r0)
    tip_c = (cx + math.cos(ang) * r1, cy + math.sin(ang) * r1)
    tip_l = (tip_c[0] + math.cos(perp) * (base_w * 0.5), tip_c[1] + math.sin(perp) * (base_w * 0.5))
    tip_r = (tip_c[0] - math.cos(perp) * (base_w * 0.5), tip_c[1] - math.sin(perp) * (base_w * 0.5))
    draw.polygon([p0, tip_l, tip_r], fill=(0, 0, 0, 255))


def build_ensemble_hero(cast: dict[str, Image.Image]) -> Image.Image:
    """
    Composes the widescreen 9-persona Crew FlashMob hero banner directly from canonical Crew portraits:
      - Back row (4 Extended Crew specialists peeking cleanly in the gaps):
          StoryTeller (Nora), InfraSmith (Zack), RedLine (Julia), MeasureUp (Dave)
      - Front row (5 Core Build legends surging forward in V-formation):
          RainMaker (Valentina), PropellerHead (Danny), NeckBeard (Larry), Hipster (Samuel), EdgeLord (Ron)
      - Tapered comic-ink burst rays behind the crest + tightly hugged ink-splatter flecks.
    """
    W, H = 1800, 840
    canvas = Image.new("RGBA", (W, H), (255, 255, 255, 0))

    # 1. Tapered comic-ink burst rays tightly framing the crest
    rays = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    rd = ImageDraw.Draw(rays)
    origin_x, origin_y = W // 2, int(H * 0.64)
    for deg, r0, r1, bw in [
        (-146, 515, 675, 10), (-141, 530, 645, 5),
        (-127, 470, 615, 10), (-122, 485, 585, 5),
        (-104, 435, 555, 9),  (-99, 445, 530, 5),
        (-81, 435, 555, 9),   (-76, 445, 530, 5),
        (-58, 470, 615, 10),  (-53, 485, 585, 5),
        (-39, 515, 675, 10),  (-34, 530, 645, 5),
    ]:
        draw_tapered_ray(rd, origin_x, origin_y, deg, r0, r1, bw)
    canvas.alpha_composite(rays)

    # 2. Back row — 4 Extended Crew specialists elevated cleanly so zero faces/chins collide
    place_cutout(canvas, cast["storyteller"], 385, 275, 355)
    place_cutout(canvas, cast["infrasmith"], 730, 232, 365)
    place_cutout(canvas, cast["redline"], 1085, 235, 365)
    place_cutout(canvas, cast["measureup"], 1418, 272, 355)

    # 3. Front row — 5 Core Build Crew legends in dramatic overlapping V-formation
    place_cutout(canvas, cast["rainmaker"], 235, 510, 455)
    place_cutout(canvas, cast["edgelord"], 1565, 500, 460)
    place_cutout(canvas, cast["propellerhead"], 550, 495, 480)
    place_cutout(canvas, cast["hipster"], 1248, 520, 460)
    # Center-front anchor: NeckBeard
    place_cutout(canvas, cast["neckbeard"], 900, 540, 525)

    # 4. Tightly hugged signature Crew ink-splatter dots around the outer perimeter
    splat = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    sd = ImageDraw.Draw(splat)
    draw_ink_splatters(
        sd,
        [
            (132, 305, 8), (154, 282, 4),
            (168, 698, 7), (190, 718, 4),
            (1668, 302, 8), (1646, 278, 4),
            (1635, 695, 7), (1612, 715, 4),
            (902, 165, 6), (924, 178, 4), (880, 178, 4),
        ],
    )
    canvas.alpha_composite(splat)

    white = Image.new("RGBA", (W, H), (255, 255, 255, 255))
    return Image.alpha_composite(white, canvas)


def extract_ink_and_sticker_from_image(
    src_img: Image.Image,
    *,
    square: bool = True,
    sticker_radius: int = 16,
    max_dim: int = 1024,
) -> tuple[Image.Image, Image.Image, Image.Image]:
    """
    Normalizes a composed black-on-white ensemble image into:
      1. clean_white: crisp black ink on pure #FFFFFF
      2. transparent_ink: pure black ink with alpha mask
      3. sticker_dark: warm alabaster (#FAF6EE) smooth vinyl die-cut sticker on transparent RGBA
    """
    gray = src_img.convert("L")
    inv = ImageOps.invert(gray)

    bbox = inv.point(lambda p: 255 if p > 25 else 0).getbbox()
    if bbox:
        pad = int(max(src_img.size) * 0.03)
        x0 = max(0, bbox[0] - pad)
        y0 = max(0, bbox[1] - pad)
        x1 = min(src_img.width, bbox[2] + pad)
        y1 = min(src_img.height, bbox[3] + pad)
        gray = gray.crop((x0, y0, x1, y1))

    w, h = gray.size
    if square:
        side = int(max(w, h) * 1.08)
        canvas_w, canvas_h = side, side
    else:
        pad_x = int(w * 0.035)
        pad_y = int(h * 0.05)
        canvas_w, canvas_h = w + pad_x * 2, h + pad_y * 2

    sq_gray = Image.new("L", (canvas_w, canvas_h), 255)
    ox = (canvas_w - w) // 2
    oy = (canvas_h - h) // 2
    sq_gray.paste(gray, (ox, oy))

    if max(canvas_w, canvas_h) > max_dim:
        scale = max_dim / float(max(canvas_w, canvas_h))
        new_size = (max(1, int(round(canvas_w * scale))), max(1, int(round(canvas_h * scale))))
        sq_gray = sq_gray.resize(new_size, Image.Resampling.LANCZOS)
        canvas_w, canvas_h = new_size

    sq_inv = ImageOps.invert(sq_gray)
    clean_white = Image.merge("RGBA", (sq_gray, sq_gray, sq_gray, Image.new("L", (canvas_w, canvas_h), 255)))

    zero = Image.new("L", (canvas_w, canvas_h), 0)
    transparent_ink = Image.merge("RGBA", (zero, zero, zero, sq_inv))

    binary_ink = sq_inv.point(lambda p: 255 if p > 30 else 0)
    closed = binary_ink.filter(ImageFilter.MaxFilter(size=17))
    flood = closed.copy()
    for corner in ((0, 0), (canvas_w - 1, 0), (0, canvas_h - 1), (canvas_w - 1, canvas_h - 1)):
        if flood.getpixel(corner) == 0:
            ImageDraw.floodfill(flood, corner, 128)
    interior = flood.point(lambda p: 0 if p == 128 else 255)
    base_mask = ImageChops.lighter(binary_ink, interior)

    # Smooth circular vinyl die-cut halo
    sticker_mask = base_mask.filter(ImageFilter.GaussianBlur(radius=sticker_radius * 0.72))
    sticker_mask = sticker_mask.point(lambda p: 255 if p > 22 else int(p * 11) if p > 6 else 0)
    sticker_mask = sticker_mask.filter(ImageFilter.GaussianBlur(radius=1.2))
    sticker_mask = sticker_mask.point(lambda p: 255 if p > 180 else int(p * 1.4) if p > 18 else 0)

    white_layer = Image.new("RGBA", (canvas_w, canvas_h), (250, 246, 238, 0))
    white_layer.putalpha(sticker_mask)
    sticker_dark = Image.alpha_composite(white_layer, transparent_ink)

    return clean_white, transparent_ink, sticker_dark


def png_to_data_uri(img_or_path) -> str:
    if isinstance(img_or_path, (str, Path)):
        data = Path(img_or_path).read_bytes()
    else:
        buf = io.BytesIO()
        img_or_path.save(buf, format="PNG")
        data = buf.getvalue()
    return "data:image/png;base64," + base64.b64encode(data).decode("ascii")


def build_badge_png(sticker_img: Image.Image, theme: str = "gallery") -> Image.Image:
    W, H = 912, 56
    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    divider_x = 248
    title = "FLASHMOB"

    if theme == "gallery":
        bg_left = (242, 235, 223, 255)
        bg_right = (250, 246, 238, 255)
        border_col = (28, 25, 23, 235)
        title_col = (28, 25, 23, 255)
        dot_col = (200, 75, 49, 255)
        segments = [
            ("✓ ", (31, 122, 83, 255)),
            ("DISJOINT SLICES", (31, 122, 83, 255)),
            (" · ", (140, 128, 114, 255)),
            ("VERIFIED 1:4", (29, 78, 216, 255)),
            (" · ", (140, 128, 114, 255)),
            ("1× QUOTA", (200, 75, 49, 255)),
        ]
    else:
        bg_left = (24, 20, 18, 255)
        bg_right = (34, 29, 26, 255)
        border_col = (217, 119, 6, 225)
        title_col = (245, 239, 230, 255)
        dot_col = (249, 115, 22, 255)
        segments = [
            ("✓ ", (52, 211, 153, 255)),
            ("DISJOINT SLICES", (52, 211, 153, 255)),
            (" · ", (148, 136, 124, 255)),
            ("VERIFIED 1:4", (96, 165, 250, 255)),
            (" · ", (148, 136, 124, 255)),
            ("1× QUOTA", (251, 191, 36, 255)),
        ]

    draw.rounded_rectangle([1, 1, W - 2, H - 2], radius=12, fill=bg_right, outline=border_col, width=2)
    left_mask = Image.new("L", (W, H), 0)
    lm_draw = ImageDraw.Draw(left_mask)
    lm_draw.rounded_rectangle([2, 2, W - 3, H - 3], radius=11, fill=255)
    lm_draw.rectangle([divider_x, 0, W, H], fill=0)
    left_layer = Image.new("RGBA", (W, H), bg_left)
    img.paste(left_layer, (0, 0), left_mask)
    draw.line([(divider_x, 2), (divider_x, H - 3)], fill=border_col, width=2)

    head_h = 46
    head = sticker_img.resize((head_h, head_h), Image.Resampling.LANCZOS)
    img.alpha_composite(head, (12, (H - head_h) // 2))
    draw.ellipse([48, 37, 58, 47], fill=dot_col)

    font_title = load_mono_font(22, bold=True)
    font_seg = load_mono_font(20, bold=True)

    draw.text((70, 16), title, fill=title_col, font=font_title)

    cx = divider_x + 20
    for text, col in segments:
        draw.text((cx, 17), text, fill=col, font=font_seg)
        bbox = draw.textbbox((cx, 17), text, font=font_seg)
        cx = bbox[2]

    return img


def wrap_svg_with_png(png_img: Image.Image, width: int, height: int, title: str, aria: str) -> str:
    uri = png_to_data_uri(png_img)
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" '
        f'viewBox="0 0 {width} {height}" role="img" aria-label={quoteattr(aria)}>\n'
        f'  <title>{escape(title)}</title>\n'
        f'  <image href="{uri}" x="0" y="0" width="{width}" height="{height}"/>\n'
        f'</svg>\n'
    )


def build_seal_png(sticker_img: Image.Image, theme: str = "gallery") -> Image.Image:
    W, H = 660, 316
    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    header_text = "COORDINATED & VERIFIED WITH CREWFLASHMOB"
    headline = "FLASHMOB PARALLEL BOARD VERIFIED"
    checks = [
        "✓ Disjoint Ownership: fail-closed path & case fences",
        "✓ Independent Verifiers: 1 read-only checker per 4 slices",
        "✓ Shared Board Log: idempotent monotonic board.md codec",
        "✓ Cross-Harness Safe: 9 harnesses · 1x Antigravity mode",
    ]
    pill_text = "VERIFIED: DISJOINT  ·  VERIFIED 1:4  ·  1X BOARD"
    footer_left = "crew-flashmob / coordinator"
    footer_right = "·  Parallel multi-persona execution without collision"

    if theme == "gallery":
        card_outer_bg = (250, 246, 238, 255)
        card_inner_bg = (244, 239, 229, 255)
        outer_border = (28, 25, 23, 255)
        inner_border = (200, 75, 49, 150)
        header_bg = (232, 224, 210, 255)
        header_col = (28, 25, 23, 255)
        dot_col = (200, 75, 49, 255)
        head_col = (28, 25, 23, 255)
        check_mark_col = (31, 122, 83, 255)
        check_text_col = (55, 48, 43, 255)
        pill_bg = (250, 244, 234, 255)
        pill_col = (200, 75, 49, 255)
        divider_col = (200, 190, 175, 255)
        foot_left_col = (29, 78, 216, 255)
        foot_right_col = (105, 95, 86, 255)
    else:
        card_outer_bg = (24, 20, 18, 255)
        card_inner_bg = (31, 26, 23, 255)
        outer_border = (217, 119, 6, 255)
        inner_border = (52, 211, 153, 130)
        header_bg = (42, 34, 29, 255)
        header_col = (251, 191, 36, 255)
        dot_col = (249, 115, 22, 255)
        head_col = (245, 239, 230, 255)
        check_mark_col = (52, 211, 153, 255)
        check_text_col = (214, 205, 194, 255)
        pill_bg = (38, 31, 24, 255)
        pill_col = (251, 191, 36, 255)
        divider_col = (75, 64, 56, 255)
        foot_left_col = (96, 165, 250, 255)
        foot_right_col = (156, 144, 134, 255)

    draw.rounded_rectangle([2, 2, W - 3, H - 3], radius=24, fill=card_outer_bg, outline=outer_border, width=3)
    draw.rounded_rectangle([8, 8, W - 9, H - 9], radius=20, fill=card_inner_bg, outline=inner_border, width=1)

    draw.rounded_rectangle([14, 14, W - 15, 56], radius=14, fill=header_bg)
    f_header = load_mono_font(15, bold=True)
    f_head = load_mono_font(18, bold=True)
    f_check = load_mono_font(12, bold=False)
    f_pill = load_mono_font(13, bold=True)
    f_foot_b = load_mono_font(13, bold=True)
    f_foot = load_mono_font(12, bold=False)

    draw.text((24, 27), header_text, fill=header_col, font=f_header)
    draw.ellipse([W - 48, 25, W - 28, 45], fill=dot_col)

    char_size = 160
    char_resized = sticker_img.resize((char_size, char_size), Image.Resampling.LANCZOS)
    img.alpha_composite(char_resized, (16, 74))

    rx = 184
    draw.text((rx, 72), headline, fill=head_col, font=f_head)

    cy = 106
    for line in checks:
        draw.text((rx, cy), line[:1], fill=check_mark_col, font=f_check)
        draw.text((rx + 14, cy), line[1:], fill=check_text_col, font=f_check)
        cy += 25

    pill_box = [rx, 212, W - 24, 250]
    draw.rounded_rectangle(pill_box, radius=10, fill=pill_bg, outline=pill_col, width=2)
    draw.text((rx + 14, 224), pill_text, fill=pill_col, font=f_pill)

    draw.line([(24, 270), (W - 24, 270)], fill=divider_col, width=1)
    draw.text((24, 283), footer_left, fill=foot_left_col, font=f_foot_b)
    fb = draw.textbbox((24, 283), footer_left, font=f_foot_b)
    draw.text((fb[2] + 8, 284), footer_right, fill=foot_right_col, font=f_foot)

    return img


def build_app_icon(sticker_dark: Image.Image, style: int = 1, size: int = 1024) -> Image.Image:
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    pad = int(size * 0.04)
    rad = int(size * 0.22)
    bw = max(4, int(size * 0.028))
    inner_pad = int(size * 0.08)
    char_sz = size - inner_pad * 2
    dot_r = int(size * 0.075)
    cx, cy = int(size * 0.80), int(size * 0.80)

    if style == 1:
        fill, outline = (250, 246, 238, 255), (28, 25, 23, 255)
        dot_fill, dot_outline = (200, 75, 49, 255), (250, 246, 238, 255)
    elif style == 2:
        fill, outline = (24, 20, 18, 255), (217, 119, 6, 255)
        dot_fill, dot_outline = (52, 211, 153, 255), (24, 20, 18, 255)
    else:
        fill, outline = (255, 255, 255, 255), (0, 56, 168, 255)
        dot_fill, dot_outline = (217, 43, 43, 255), (255, 255, 255, 255)

    draw.rounded_rectangle([pad, pad, size - pad, size - pad], radius=rad, fill=fill, outline=outline, width=bw)
    ch = sticker_dark.resize((char_sz, char_sz), Image.Resampling.LANCZOS)
    img.alpha_composite(ch, (inner_pad, inner_pad))
    draw.ellipse(
        [cx - dot_r, cy - dot_r, cx + dot_r, cy + dot_r],
        fill=dot_fill,
        outline=dot_outline,
        width=max(2, bw // 2),
    )
    return img


def export_icon_suite(master_icon: Image.Image, dark_icon: Image.Image, out_dir: Path, root_favicon_path: Path):
    out_dir.mkdir(parents=True, exist_ok=True)
    sizes = [16, 32, 48, 64, 128, 180, 192, 256, 512, 1024]
    resized = {s: master_icon.resize((s, s), Image.Resampling.LANCZOS) for s in sizes}

    resized[16].save(out_dir / "favicon-16x16.png")
    resized[32].save(out_dir / "favicon-32x32.png")
    resized[48].save(out_dir / "favicon-48x48.png")
    resized[180].save(out_dir / "apple-touch-icon.png")
    resized[192].save(out_dir / "icon-192.png")
    resized[512].save(out_dir / "icon-512.png")
    resized[1024].save(out_dir / "icon-1024.png")
    dark_icon.resize((512, 512), Image.Resampling.LANCZOS).save(out_dir / "icon-dark-512.png")
    dark_icon.save(out_dir / "icon-dark-1024.png")

    master_icon.save(
        root_favicon_path,
        format="ICO",
        sizes=[(16, 16), (32, 32), (48, 48), (64, 64)],
    )
    master_icon.save(
        ASSETS / "favicon.ico",
        format="ICO",
        sizes=[(16, 16), (32, 32), (48, 48), (64, 64)],
    )

    iconset_dir = out_dir / "crew-flashmob.iconset"
    iconset_dir.mkdir(parents=True, exist_ok=True)
    icns_map = {
        "icon_16x16.png": 16,
        "icon_16x16@2x.png": 32,
        "icon_32x32.png": 32,
        "icon_32x32@2x.png": 64,
        "icon_128x128.png": 128,
        "icon_128x128@2x.png": 256,
        "icon_256x256.png": 256,
        "icon_256x256@2x.png": 512,
        "icon_512x512.png": 512,
        "icon_512x512@2x.png": 1024,
    }
    for fname, sz in icns_map.items():
        resized[sz].save(iconset_dir / fname)
    iconutil_path = Path("/usr/bin/iconutil")
    if iconutil_path.exists():
        try:
            subprocess.run(
                [str(iconutil_path), "-c", "icns", str(iconset_dir), "-o", str(out_dir / "crew-flashmob.icns")],
                check=True,
                capture_output=True,
            )
        except Exception as exc:
            stderr_detail = ""
            if isinstance(exc, subprocess.CalledProcessError) and exc.stderr:
                stderr_detail = f": {exc.stderr.decode('utf-8', errors='replace').strip()}"
            print(
                f"Warning: {iconutil_path} failed to build crew-flashmob.icns ({exc}){stderr_detail}",
                file=sys.stderr,
            )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--icon", type=int, choices=[1, 2, 3], default=1, help="Icon style (1=Gallery Daylight, 2=Studio Espresso, 3=Bauhaus AAA)")
    args = parser.parse_args()

    ASSETS.mkdir(parents=True, exist_ok=True)
    ICONS_DIR.mkdir(parents=True, exist_ok=True)

    cast_files = {
        "rainmaker": CAST_DIR / "rainmaker.png",
        "propellerhead": CAST_DIR / "propellerhead.png",
        "neckbeard": CAST_DIR / "neckbeard.png",
        "hipster": CAST_DIR / "hipster-samuel.png",
        "edgelord": CAST_DIR / "edgelord.png",
        "storyteller": CAST_DIR / "storyteller.png",
        "infrasmith": CAST_DIR / "infrasmith.png",
        "redline": CAST_DIR / "redline.png",
        "measureup": CAST_DIR / "measureup.png",
    }
    for name, path in cast_files.items():
        if not path.exists():
            raise SystemExit(f"Missing canonical Crew cast portrait for {name}: {path}")

    cast = {name: extract_clean_portrait_cutout(path, halo_px=12) for name, path in cast_files.items()}

    # 1. Square 5-persona emblem -> logo, logo-dark, sticker, badges, seals, icons
    emblem_composed = build_ensemble_emblem(cast)
    emblem_white, _emblem_ink, emblem_sticker = extract_ink_and_sticker_from_image(
        emblem_composed, square=True, sticker_radius=15, max_dim=1024
    )
    emblem_white.save(ASSETS / "logo.png")
    emblem_sticker.save(ASSETS / "logo-dark.png")
    emblem_sticker.save(ASSETS / "sticker.png")

    # 2. Widescreen 9-persona ensemble hero -> hero.png (light) & hero-dark.png (dark-adaptive sticker)
    hero_composed = build_ensemble_hero(cast)
    hero_white, _hero_ink, hero_sticker = extract_ink_and_sticker_from_image(
        hero_composed, square=False, sticker_radius=15, max_dim=1500
    )
    hero_white.save(ASSETS / "hero.png")
    hero_sticker.save(ASSETS / "hero-dark.png")

    # 3. Adaptive light/dark README badges (PNG + SVG)
    b_light = build_badge_png(emblem_sticker, theme="gallery")
    b_dark = build_badge_png(emblem_sticker, theme="espresso")
    b_light.save(ASSETS / "badge.png")
    b_dark.save(ASSETS / "badge-dark.png")
    (ASSETS / "badge.svg").write_text(
        wrap_svg_with_png(
            b_light,
            456,
            28,
            "CrewFlashMob Verified — Disjoint Slices · Verified 1:4 · 1x Quota",
            "CrewFlashMob Verified: Disjoint Slices, Verified 1:4, 1x Quota",
        ),
        encoding="utf-8",
    )
    (ASSETS / "badge-dark.svg").write_text(
        wrap_svg_with_png(
            b_dark,
            456,
            28,
            "CrewFlashMob Verified — Disjoint Slices · Verified 1:4 · 1x Quota",
            "CrewFlashMob Verified: Disjoint Slices, Verified 1:4, 1x Quota",
        ),
        encoding="utf-8",
    )

    # 4. Adaptive light/dark verification seal cards (PNG + SVG)
    s_light = build_seal_png(emblem_sticker, theme="gallery")
    s_dark = build_seal_png(emblem_sticker, theme="espresso")
    s_light.save(ASSETS / "seal.png")
    s_dark.save(ASSETS / "seal-dark.png")
    (ASSETS / "seal.svg").write_text(
        wrap_svg_with_png(
            s_light,
            380,
            182,
            "Coordinated & Verified with CrewFlashMob — Parallel Board Verified",
            "Coordinated and Verified with CrewFlashMob: Disjoint Ownership, Verified 1:4, Idempotent Board",
        ),
        encoding="utf-8",
    )
    (ASSETS / "seal-dark.svg").write_text(
        wrap_svg_with_png(
            s_dark,
            380,
            182,
            "Coordinated & Verified with CrewFlashMob — Parallel Board Verified",
            "Coordinated and Verified with CrewFlashMob: Disjoint Ownership, Verified 1:4, Idempotent Board",
        ),
        encoding="utf-8",
    )

    # 5. Multi-size icon suite (Gallery Daylight default + Studio Espresso dark variant)
    master_icon = build_app_icon(emblem_sticker, style=args.icon, size=1024)
    dark_icon = build_app_icon(emblem_sticker, style=2, size=1024)
    export_icon_suite(master_icon, dark_icon, ICONS_DIR, ROOT / "favicon.ico")

    print("Built CrewFlashMob canonical-cast multi-theme assets successfully.")


if __name__ == "__main__":
    main()
