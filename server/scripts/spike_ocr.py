#!/usr/bin/env python3
"""
M0-3 技术验证：RapidOCR 识别 10 张点标卡片样本（覆盖倾斜、旋转 90°/180°/270°、阴影、模糊与背景干扰字）。

同时支持：
- 默认模式：自动生成 10 张高逼真模拟点标卡片样本到 server/data/spike/ocr_samples/ 并实测 RapidOCR；
- 实拍模式：传入 `--real-dir <目录>`，读取命名格式为 `<CODE>_*.jpg/png`（如 `A7_01.jpg`）的真实手机实拍照片测试。

运行方式：
    server/.venv/Scripts/python.exe server/scripts/spike_ocr.py
    server/.venv/Scripts/python.exe server/scripts/spike_ocr.py --real-dir server/data/spike/real_cards
"""
from __future__ import annotations

import argparse
import math
import re
import sys
import time
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageEnhance, ImageFilter, ImageFont, ImageOps
from rapidocr_onnxruntime import RapidOCR

ROOT = Path(__file__).resolve().parent.parent.parent
SAMPLE_DIR = ROOT / "server" / "data" / "spike" / "ocr_samples"

# 已拍板的 102 组合字符集（排除 0 O 1 I L 2 Z 5 S 6 9 8 B Q W M）
ALLOWED_DIGITS = "347"
ALLOWED_LETTERS = "ACDEFGHJKNPRTUVXY"
VALID_CODE_RE = re.compile(
    rf"(?<![A-Z0-9])(?:[{ALLOWED_LETTERS}][{ALLOWED_DIGITS}]|[{ALLOWED_DIGITS}][{ALLOWED_LETTERS}])(?![A-Z0-9])"
)
NO_LABEL_RE = re.compile(r"\bNO\.?\s*\d+\b", re.IGNORECASE)


def load_bold_font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = [
        r"C:\Windows\Fonts\arialbd.ttf",
        r"C:\Windows\Fonts\segoeuib.ttf",
        r"C:\Windows\Fonts\msyhbd.ttc",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    ]
    for path in candidates:
        if Path(path).exists():
            return ImageFont.truetype(path, size=size)
    return ImageFont.load_default()


def render_synthetic_card(code: str, seq: int) -> Image.Image:
    """按 TECH_PLAN.md 4.3 版式绘制一张 A5 横向比例点标卡（900x640）。"""
    card = Image.new("RGB", (900, 640), (252, 252, 252))
    draw = ImageDraw.Draw(card)
    # 外框
    draw.rectangle([12, 12, 888, 628], outline=(35, 35, 35), width=4)
    # 左上小号 No.k
    small_font = load_bold_font(34)
    draw.text((40, 32), f"No.{seq}", fill=(60, 60, 60), font=small_font)
    # 居中大号 2 位高对比度字符
    big_font = load_bold_font(360)
    bbox = draw.textbbox((0, 0), code, font=big_font)
    tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
    tx = (900 - tw) // 2 - bbox[0]
    ty = (510 - th) // 2 - bbox[1] + 20
    draw.text((tx, ty), code, fill=(10, 10, 10), font=big_font)
    # 底部防倒贴粗黑横线
    draw.rectangle([60, 545, 840, 580], fill=(15, 15, 15))
    return card


def place_on_scene(
    card: Image.Image,
    bg_color: tuple[int, int, int],
    angle: float = 0.0,
    brightness: float = 1.0,
    blur: float = 0.0,
    shadow_gradient: bool = False,
    bg_distractor_text: str | None = None,
) -> Image.Image:
    scene = Image.new("RGB", (1280, 960), bg_color)
    draw = ImageDraw.Draw(scene)
    if bg_distractor_text:
        dfont = load_bold_font(56)
        draw.text((40, 30), bg_distractor_text, fill=(215, 215, 215), font=dfont)
        draw.text((920, 860), "EXIT 2026", fill=(205, 205, 205), font=dfont)

    rgba_card = card.resize((720, 512), Image.Resampling.LANCZOS).convert("RGBA")
    rotated = rgba_card.rotate(angle, expand=True, resample=Image.Resampling.BICUBIC)
    px = (1280 - rotated.width) // 2
    py = (960 - rotated.height) // 2
    scene.paste(rotated, (px, py), rotated)

    if shadow_gradient:
        arr = np.array(scene, dtype=np.float32)
        h, w, _ = arr.shape
        yy, xx = np.mgrid[0:h, 0:w]
        # 模拟树影斜向暗带
        mask = 0.62 + 0.38 * np.clip(np.sin((xx + yy * 0.7) / 140.0), 0.0, 1.0)
        arr = np.clip(arr * mask[:, :, None], 0, 255).astype(np.uint8)
        scene = Image.fromarray(arr)

    if brightness != 1.0:
        scene = ImageEnhance.Brightness(scene).enhance(brightness)
    if blur > 0:
        scene = scene.filter(ImageFilter.GaussianBlur(radius=blur))
    return scene


def generate_10_samples() -> list[tuple[str, str, Path]]:
    SAMPLE_DIR.mkdir(parents=True, exist_ok=True)
    specs = [
        ("A7", 1, "正拍清晰", dict(bg_color=(165, 160, 150), angle=0)),
        ("3K", 2, "顺时针倾斜12度", dict(bg_color=(140, 155, 130), angle=-12)),
        ("7P", 3, "逆时针倾斜15度", dict(bg_color=(180, 175, 165), angle=15)),
        ("C4", 4, "树影斜向阴影", dict(bg_color=(110, 130, 95), angle=5, shadow_gradient=True)),
        ("R3", 5, "昏暗弱光拍摄", dict(bg_color=(90, 90, 95), angle=-4, brightness=0.58)),
        ("4H", 6, "轻度手抖模糊", dict(bg_color=(150, 145, 140), angle=3, blur=1.8)),
        ("X7", 7, "侧拍旋转90度", dict(bg_color=(135, 140, 145), angle=90)),
        ("3D", 8, "倒贴旋转180度", dict(bg_color=(160, 150, 135), angle=180)),
        ("N4", 9, "反侧旋转270度", dict(bg_color=(125, 135, 120), angle=270)),
        ("7Y", 10, "带背景杂字干扰", dict(bg_color=(120, 125, 130), angle=-6, bg_distractor_text="GYM ROOM 402")),
    ]
    samples = []
    for code, seq, desc, kwargs in specs:
        card = render_synthetic_card(code, seq)
        img = place_on_scene(card, **kwargs)
        path = SAMPLE_DIR / f"{code}_{seq:02d}.jpg"
        img.save(path, quality=75)
        samples.append((code, desc, path))
    return samples


def match_expected_code(texts: list[str], expected_code: str) -> tuple[bool, str | None]:
    """按 TECH_PLAN.md 4.4 规则：整段精确匹配优先，其次去 No.k 后词边界匹配。"""
    exp = expected_code.upper()
    cleaned_segments = []
    for raw in texts:
        alnum = re.sub(r"[^A-Z0-9]", "", raw.upper())
        if alnum == exp:
            return True, exp
        cleaned_segments.append(raw)

    for raw in cleaned_segments:
        stripped = NO_LABEL_RE.sub(" ", raw.upper())
        for m in VALID_CODE_RE.finditer(stripped):
            if m.group(0) == exp:
                return True, exp
    return False, None


def run_ocr_with_rotation(engine: RapidOCR, img_path: Path, expected_code: str) -> dict:
    t0 = time.perf_counter()
    img = ImageOps.exif_transpose(Image.open(img_path)).convert("RGB")
    max_side = max(img.size)
    if max_side > 1280:
        ratio = 1280.0 / max_side
        img = img.resize((int(img.width * ratio), int(img.height * ratio)), Image.Resampling.LANCZOS)

    tried = []
    for angle in (0, 90, 270, 180):
        candidate = img if angle == 0 else img.rotate(angle, expand=True)
        res, _ = engine(np.array(candidate))
        texts = [item[1] for item in res] if res else []
        hit, matched = match_expected_code(texts, expected_code)
        tried.append((angle, texts))
        if hit:
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            return {
                "pass": True,
                "angle": angle,
                "matched": matched,
                "raw_texts": texts,
                "elapsed_ms": elapsed_ms,
            }

    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    return {
        "pass": False,
        "angle": None,
        "matched": None,
        "raw_texts": tried[0][1] if tried else [],
        "all_tried": tried,
        "elapsed_ms": elapsed_ms,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="M0-3 RapidOCR verification spike")
    parser.add_argument("--real-dir", type=Path, default=None, help="可选：实拍照片目录，文件名形如 A7_01.jpg")
    args = parser.parse_args()

    t_init = time.perf_counter()
    engine = RapidOCR()
    init_ms = (time.perf_counter() - t_init) * 1000.0
    print(f"RapidOCR initialized in {init_ms:.0f} ms")

    if args.real_dir is not None:
        if not args.real_dir.exists():
            print(f"ERROR: 目录不存在: {args.real_dir}", file=sys.stderr)
            return 1
        samples = []
        for p in sorted(args.real_dir.iterdir()):
            if p.suffix.lower() in (".jpg", ".jpeg", ".png", ".webp"):
                code = p.stem.split("_")[0].upper()
                samples.append((code, p.name, p))
    else:
        samples = generate_10_samples()

    passed = 0
    total_ms = 0.0
    for code, desc, path in samples:
        out = run_ocr_with_rotation(engine, path, code)
        total_ms += out["elapsed_ms"]
        if out["pass"]:
            passed += 1
        tag = "PASS" if out["pass"] else "FAIL"
        print(
            f"[{tag}] expected={code} ({desc}) | angle={out['angle']} | "
            f"{out['elapsed_ms']:.0f}ms | raw={out['raw_texts']}"
        )

    total = len(samples)
    acc = (passed / total * 100.0) if total else 0.0
    avg_ms = (total_ms / total) if total else 0.0
    print(f"\nSummary: {passed}/{total} passed ({acc:.1f}%), avg latency = {avg_ms:.0f} ms/image")
    return 0 if acc >= 95.0 else 2


if __name__ == "__main__":
    raise SystemExit(main())
