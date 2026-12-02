#!/usr/bin/env python3
"""
Builds CrewFlashMob multi-theme production assets following the Hipster / Crew Universe visual system:
  - Gallery Daylight (Warm Editorial Light — default) & Studio Espresso (Warm Vinyl Dark) badges & seals
  - Square ensemble emblem cutouts (clean white logo, dark-mode die-cut alabaster sticker, Crew UI sticker)
  - Widescreen FlashMob ensemble hero banner (light & dark-mode adaptive die-cut sticker)
  - Multi-size favicon.ico, PNG app icons (16..1024), and macOS crew-flashmob.icns icon suite.

Usage:
  python3 scripts/build-assets.py [--icon 1|2|3]
  # or:
  uv run --with pillow python3 scripts/build-assets.py [--icon 1|2|3]
"""

import argparse
import base64
import io
import os
import subprocess
from pathlib import Path
from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont, ImageOps

ROOT = Path(__file__).resolve().parent.parent
ASSETS = ROOT / "assets"
OPTS_DIR = ASSETS / "options"
ICONS_DIR = ASSETS / "icons"

EMBLEM_SRC = OPTS_DIR / "emblem-raw.png"
HERO_SRC = OPTS_DIR / "hero-wide-raw.png"


def load_mono_font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont:
    candidates = [
        "/System/Library/Fonts/SFNSMono.ttf",
        "/System/Library/Fonts/Menlo.ttc",
        "/System/Library/Fonts/Monaco.ttf",
        "/Library/Fonts/Courier New Bold.ttf" if bold else "/Library/Fonts/Courier New.ttf",
        "/System/Library/Fonts/Supplemental/Courier New Bold.ttf"
        if bold
        else "/System/Library/Fonts/Supplemental/Courier New.ttf",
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


def extract_ink_and_sticker(
    src_path: Path,
    *,
    square: bool = True,
    sticker_radius: int = 14,
    max_dim: int = 1024,
) -> tuple[Image.Image, Image.Image, Image.Image]:
    """
    Normalizes high-contrast comic pen-and-ink art into:
      1. clean_white: crisp black ink on pure #FFFFFF
      2. transparent_ink: pure black ink with alpha mask
      3. sticker_dark: warm alabaster (#FAF6EE) die-cut sticker on transparent RGBA for dark mode
    """
    raw = Image.open(src_path).convert("L")
    lut = []
    for i in range(256):
        if i > 225:
            lut.append(255)
        elif i < 55:
            lut.append(0)
        else:
            val = int((i - 55) * 255 / (225 - 55))
            lut.append(max(0, min(255, val)))
    gray = raw.point(lut)
    inv = ImageOps.invert(gray)

    bbox = inv.point(lambda p: 255 if p > 25 else 0).getbbox()
    if bbox:
        pad = int(max(raw.size) * 0.035)
        x0 = max(0, bbox[0] - pad)
        y0 = max(0, bbox[1] - pad)
        x1 = min(raw.width, bbox[2] + pad)
        y1 = min(raw.height, bbox[3] + pad)
        gray = gray.crop((x0, y0, x1, y1))
        inv = inv.crop((x0, y0, x1, y1))

    w, h = gray.size
    if square:
        side = int(max(w, h) * 1.10)
        canvas_w, canvas_h = side, side
    else:
        pad_x = int(w * 0.04)
        pad_y = int(h * 0.06)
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

    binary_ink = sq_inv.point(lambda p: 255 if p > 32 else 0)
    closed = binary_ink.filter(ImageFilter.MaxFilter(size=15))
    flood = closed.copy()
    for corner in ((0, 0), (canvas_w - 1, 0), (0, canvas_h - 1), (canvas_w - 1, canvas_h - 1)):
        if flood.getpixel(corner) == 0:
            ImageDraw.floodfill(flood, corner, 128)
    interior = flood.point(lambda p: 0 if p == 128 else 255)
    base_mask = ImageChops.lighter(binary_ink, interior)

    # Smooth circular vinyl die-cut dilation (avoids boxy square corners from MaxFilter)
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
    """
    Renders a crisp 2x Retina (912x56 -> displays at 456x28) GitHub README badge PNG.
      - 'gallery' (default): Gallery Daylight — Warm Editorial Alabaster (#FAF6EE / #F2EBDF), Espresso Ink, Sage, Cobalt, Terracotta
      - 'espresso': Studio Espresso — Warm Vinyl Dark (#181412 / #221D1A), Amber border, Parchment Ink, Sage, Sky, Warm Amber
    """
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
        f'viewBox="0 0 {width} {height}" role="img" aria-label="{aria}">\n'
        f'  <title>{title}</title>\n'
        f'  <image href="{uri}" x="0" y="0" width="{width}" height="{height}"/>\n'
        f'</svg>\n'
    )


def build_seal_png(sticker_img: Image.Image, theme: str = "gallery") -> Image.Image:
    """
    Renders a crisp 2x Retina (660x316 -> displays at 380x182 in SVG) verification seal card.
    """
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
    """
    Style 1 (Default): Gallery Daylight Editorial Squircle (#FAF6EE, Espresso Ink border, Terracotta craft badge dot)
    Style 2: Studio Espresso Dark Squircle (#181412, Warm Amber border, Sage craft badge dot)
    Style 3: Bauhaus Cobalt & Vermilion Squircle
    """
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
    try:
        subprocess.run(
            ["/usr/bin/iconutil", "-c", "icns", str(iconset_dir), "-o", str(out_dir / "crew-flashmob.icns")],
            check=True,
            capture_output=True,
        )
    except Exception:
        pass


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--icon", type=int, choices=[1, 2, 3], default=1, help="Icon style (1=Gallery Daylight, 2=Studio Espresso, 3=Bauhaus AAA)")
    args = parser.parse_args()

    ASSETS.mkdir(parents=True, exist_ok=True)
    OPTS_DIR.mkdir(parents=True, exist_ok=True)
    ICONS_DIR.mkdir(parents=True, exist_ok=True)

    if not EMBLEM_SRC.exists():
        raise SystemExit(f"Missing raw emblem artwork: {EMBLEM_SRC}")
    if not HERO_SRC.exists():
        raise SystemExit(f"Missing raw widescreen hero artwork: {HERO_SRC}")

    # 1. Square ensemble emblem -> logo, logo-dark, sticker, badges, seals, icons
    emblem_white, _emblem_ink, emblem_sticker = extract_ink_and_sticker(
        EMBLEM_SRC, square=True, sticker_radius=14, max_dim=1024
    )
    emblem_white.save(ASSETS / "logo.png")
    emblem_sticker.save(ASSETS / "logo-dark.png")
    emblem_sticker.save(ASSETS / "sticker.png")

    # 2. Widescreen FlashMob ensemble hero -> hero.png (light) & hero-dark.png (dark-adaptive sticker)
    hero_white, _hero_ink, hero_sticker = extract_ink_and_sticker(
        HERO_SRC, square=False, sticker_radius=14, max_dim=1440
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

    print("Built CrewFlashMob multi-theme assets (Gallery Daylight + Studio Espresso) successfully.")


if __name__ == "__main__":
    main()
