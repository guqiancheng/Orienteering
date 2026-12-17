#!/usr/bin/env python3
"""
Gate 0 技术验证：RapidOCR 识别点标卡片样本（覆盖倾斜、透视变形、旋转 90°/180°/270°、阴影、模糊、背景干扰字与负样本）。

模式说明（严格区分样本来源，避免口径混淆）：
- 合成验证模式（默认）：自动生成 10 张正样本 + 3 张负样本到 `server/data/spike/ocr_samples/`，
  用于验证字符集、旋转策略、标签粘连剔除、置信度门槛与 0 误报；**不能替代 Gate 0 的真机实拍证据**。
- 实拍验证模式（--real-dir <目录>）：在该目录创建 UTF-8 manifest.json，写入 JSON 数组，例如：
  [
    {"file": "01.jpg", "expected": "A7", "should_match": true, "desc": "正拍 A7"},
    {"file": "11.jpg", "expected": "A7", "should_match": false, "desc": "错点，实际 3K"}
  ]
  每条对应一张独立拍摄的原片。至少 10 张正例，覆盖正拍、倒置、斜拍和阴影；至少 3 张负例，
  覆盖错点、字符反序和无点标干扰。由验收人核对实拍来源及场景，脚本核对清单与 OCR 结果。
  通过条件为正例命中率 ≥95%、负例零误报、全部照片可正常处理，且按默认 0.50 置信度门槛运行。

运行依赖（已安装于 server/.venv）：numpy, Pillow, rapidocr-onnxruntime
运行方式：
    server/.venv/Scripts/python.exe server/scripts/spike_ocr.py --unit-only
    server/.venv/Scripts/python.exe server/scripts/spike_ocr.py
    server/.venv/Scripts/python.exe server/scripts/spike_ocr.py --real-dir server/data/spike/real_cards
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
import sys
import time
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageEnhance, ImageFilter, ImageFont, ImageOps
from rapidocr_onnxruntime import RapidOCR

ROOT = Path(__file__).resolve().parent.parent.parent
OUT_DIR = ROOT / "server" / "data" / "spike"
SAMPLE_DIR = OUT_DIR / "ocr_samples"

# 已拍板的 102 组合字符集（严格排除 0 O 1 I L 2 Z 5 S 6 9 8 B Q W M）
ALLOWED_DIGITS = "347"
ALLOWED_LETTERS = "ACDEFGHJKNPRTUVXY"
EXCLUDED_CHARS = set("0O1IL2Z5S698BQWM")

CODE_CORE = rf"(?:[{ALLOWED_LETTERS}][{ALLOWED_DIGITS}]|[{ALLOWED_DIGITS}][{ALLOWED_LETTERS}])"
VALID_CODE_RE = re.compile(rf"(?<![A-Z0-9]){CODE_CORE}(?![A-Z0-9])")

# 标签剔除规则（分两步，兼顾粘连场景与防误吞标签数字）：
# 1) 粘连前缀：要求 NO 自身至少消耗 1 位序号（1~2 位数字），后紧跟完整 2 位合法符号（且后面不再粘连字母数字）；
#    例如 "NO.43D" -> 剥离 "NO.4" 保留 "3D"，"No.3A7" -> 剥离 "No.3" 保留 "A7"，"NO.123D" -> 剥离 "NO.12" 保留 "3D"；
#    而 "No.7Y" 因 NO 必须占掉 "7" 导致后面只剩 "Y"，不会被误拆成 "7Y"。
NO_LABEL_GLUED_RE = re.compile(
    rf"(?<![A-Z0-9])NO\.?\s*\d{{1,2}}(?={CODE_CORE}(?![A-Z0-9]))",
    re.IGNORECASE,
)
# 2) 独立或后接非符号文本的 NO 标签前缀（如 "No.4 3D"、"No.7Y"、"NO.12"）
NO_LABEL_PREFIX_RE = re.compile(r"(?<![A-Z0-9])NO\.?\s*\d+", re.IGNORECASE)

DEFAULT_MIN_CONFIDENCE = 0.50


def is_valid_code(code: str) -> bool:
    return bool(re.fullmatch(CODE_CORE, code.upper()))


def strip_no_labels(text: str) -> str:
    """剔除点标卡片左上角 `No.k` 前缀（兼容与 2 位点标符号无空格粘连的场景）。"""
    upper = text.upper()
    s1 = NO_LABEL_GLUED_RE.sub(" ", upper)
    s2 = NO_LABEL_PREFIX_RE.sub(" ", s1)
    return s2


def match_expected_code(texts: list[str], expected_code: str) -> tuple[bool, str | None]:
    """按 TECH_PLAN.md 4.4 规则：整段精确匹配优先，其次剔除 No.k 前缀（含粘连）后按独立词边界匹配。"""
    exp = expected_code.upper()
    cleaned_segments: list[str] = []
    for raw in texts:
        alnum = re.sub(r"[^A-Z0-9]", "", raw.upper())
        if alnum == exp:
            return True, exp
        cleaned_segments.append(raw)

    for raw in cleaned_segments:
        stripped = strip_no_labels(raw)
        for m in VALID_CODE_RE.finditer(stripped):
            if m.group(0) == exp:
                return True, exp
    return False, None


def match_expected_code_with_score(
    items: list[tuple[str, float]],
    expected_code: str,
    min_confidence: float = DEFAULT_MIN_CONFIDENCE,
) -> tuple[bool, str | None, float | None, bool]:
    """
    带置信度过滤的符号匹配。
    返回: (passed, matched_code, best_score, had_low_conf_hit)
    """
    best_score: float | None = None
    for text, score in items:
        hit, _ = match_expected_code([text], expected_code)
        if hit:
            if best_score is None or score > best_score:
                best_score = score

    if best_score is None:
        return False, None, None, False
    if best_score >= min_confidence:
        return True, expected_code.upper(), best_score, False
    return False, expected_code.upper(), best_score, True


def verify_charset_and_matching_unit() -> None:
    """轻量核心逻辑自测：102 字符集不变量 + 标签粘连/反序/超长串/置信度边界。"""
    assert len(ALLOWED_LETTERS) == 17
    assert len(ALLOWED_DIGITS) == 3
    all_codes = {a + d for a in ALLOWED_LETTERS for d in ALLOWED_DIGITS} | {
        d + a for a in ALLOWED_LETTERS for d in ALLOWED_DIGITS
    }
    assert len(all_codes) == 102
    leaked = (set(ALLOWED_LETTERS) | set(ALLOWED_DIGITS)) & EXCLUDED_CHARS
    assert not leaked, f"Excluded chars leaked: {leaked}"

    positive_cases = [
        (["3D"], "3D"),
        (["No.4 3D"], "3D"),
        (["NO.43D"], "3D"),
        (["NO43D"], "3D"),
        (["No. 43D"], "3D"),
        (["No.3A7"], "A7"),
        (["NO.123D"], "3D"),
        (["NO.12A7"], "A7"),
        (["NO.4-3D"], "3D"),
        (["GYM ROOM 402", "7Y"], "7Y"),
    ]
    for texts, expected in positive_cases:
        hit, matched = match_expected_code(texts, expected)
        assert hit and matched == expected, f"Expected match for {texts} -> {expected}, got {(hit, matched)}"

    negative_cases = [
        (["No.7Y"], "7Y"),       # 7 属于 No.7 标签，不能误拼为 7Y
        (["Y7"], "7Y"),          # 顺序颠倒
        (["A7X"], "A7"),         # 超长串
        (["NO.43DX"], "3D"),     # 粘连后仍是超长串
        (["NO.4 EXIT"], "3D"),   # 无符号
        (["3K"], "A7"),          # 其他点位符号
    ]
    for texts, expected in negative_cases:
        hit, matched = match_expected_code(texts, expected)
        assert not hit, f"Expected reject for {texts} vs {expected}, got {(hit, matched)}"

    # 置信度门槛断言
    ok_hi, _, sc_hi, low_hi = match_expected_code_with_score([("NO.43D", 0.92)], "3D", min_confidence=0.50)
    assert ok_hi and math.isclose(sc_hi, 0.92) and not low_hi
    ok_lo, _, sc_lo, low_lo = match_expected_code_with_score([("NO.43D", 0.35)], "3D", min_confidence=0.50)
    assert (not ok_lo) and math.isclose(sc_lo, 0.35) and low_lo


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
    draw.rectangle([12, 12, 888, 628], outline=(35, 35, 35), width=4)
    small_font = load_bold_font(34)
    draw.text((40, 32), f"No.{seq}", fill=(60, 60, 60), font=small_font)
    big_font = load_bold_font(360)
    bbox = draw.textbbox((0, 0), code, font=big_font)
    tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
    tx = (900 - tw) // 2 - bbox[0]
    ty = (510 - th) // 2 - bbox[1] + 20
    draw.text((tx, ty), code, fill=(10, 10, 10), font=big_font)
    draw.rectangle([60, 545, 840, 580], fill=(15, 15, 15))
    return card


def _perspective_coeffs(
    src_quad: list[tuple[float, float]],
    dst_quad: list[tuple[float, float]],
) -> tuple[float, ...]:
    """计算 PIL Image.Transform.PERSPECTIVE 所需的 8 参数（目标坐标 -> 源坐标映射）。"""
    matrix = []
    rhs = []
    for (sx, sy), (dx, dy) in zip(src_quad, dst_quad):
        matrix.append([dx, dy, 1.0, 0.0, 0.0, 0.0, -sx * dx, -sx * dy])
        rhs.append(sx)
        matrix.append([0.0, 0.0, 0.0, dx, dy, 1.0, -sy * dx, -sy * dy])
        rhs.append(sy)
    sol = np.linalg.solve(np.array(matrix, dtype=np.float64), np.array(rhs, dtype=np.float64))
    return tuple(float(v) for v in sol)


def apply_perspective_tilt(card_rgba: Image.Image, tilt_x: float = 0.08, tilt_y: float = 0.05) -> Image.Image:
    """模拟手机斜拍卡片时的梯形透视变形。"""
    w, h = card_rgba.size
    src = [(0.0, 0.0), (float(w), 0.0), (float(w), float(h)), (0.0, float(h))]
    dst = [
        (w * tilt_x, h * tilt_y),
        (w * (1.0 - tilt_x * 0.4), 0.0),
        (w * (1.0 - tilt_x * 0.2), h * (1.0 - tilt_y * 0.6)),
        (0.0, float(h)),
    ]
    coeffs = _perspective_coeffs(src, dst)
    return card_rgba.transform((w, h), Image.Transform.PERSPECTIVE, coeffs, resample=Image.Resampling.BICUBIC)


def place_on_scene(
    card: Image.Image,
    bg_color: tuple[int, int, int],
    angle: float = 0.0,
    brightness: float = 1.0,
    blur: float = 0.0,
    shadow_gradient: bool = False,
    perspective: bool = False,
    glare: bool = False,
    bg_distractor_text: str | None = None,
) -> Image.Image:
    scene = Image.new("RGB", (1280, 960), bg_color)
    draw = ImageDraw.Draw(scene)
    if bg_distractor_text:
        dfont = load_bold_font(56)
        draw.text((40, 30), bg_distractor_text, fill=(215, 215, 215), font=dfont)
        draw.text((920, 860), "EXIT 2026", fill=(205, 205, 205), font=dfont)

    rgba_card = card.resize((720, 512), Image.Resampling.LANCZOS).convert("RGBA")
    if perspective:
        rgba_card = apply_perspective_tilt(rgba_card, tilt_x=0.09, tilt_y=0.06)
    rotated = rgba_card.rotate(angle, expand=True, resample=Image.Resampling.BICUBIC)
    px = (1280 - rotated.width) // 2
    py = (960 - rotated.height) // 2
    scene.paste(rotated, (px, py), rotated)

    if shadow_gradient or glare:
        arr = np.array(scene, dtype=np.float32)
        h, w, _ = arr.shape
        yy, xx = np.mgrid[0:h, 0:w]
        if shadow_gradient:
            mask = 0.62 + 0.38 * np.clip(np.sin((xx + yy * 0.7) / 140.0), 0.0, 1.0)
            arr = arr * mask[:, :, None]
        if glare:
            # 模拟塑料覆膜局部高光反光斑
            dist2 = ((xx - w * 0.42) / 210.0) ** 2 + ((yy - h * 0.45) / 150.0) ** 2
            hotspot = 65.0 * np.exp(-dist2)
            arr = arr + hotspot[:, :, None]
        scene = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8))

    if not math.isclose(brightness, 1.0):
        scene = ImageEnhance.Brightness(scene).enhance(brightness)
    if blur > 0:
        scene = scene.filter(ImageFilter.GaussianBlur(radius=blur))
    return scene


def generate_synthetic_suite() -> tuple[list[tuple[str, str, Path]], list[tuple[str, str, Path]]]:
    """生成 10 张正样本 + 3 张负样本合成图（仅用于算法/规则回归验证）。"""
    SAMPLE_DIR.mkdir(parents=True, exist_ok=True)
    positive_specs = [
        ("A7", 1, "正拍清晰", dict(bg_color=(165, 160, 150), angle=0)),
        ("3K", 2, "斜拍透视+倾斜12度", dict(bg_color=(140, 155, 130), angle=-12, perspective=True)),
        ("7P", 3, "逆时针倾斜15度+局部反光", dict(bg_color=(180, 175, 165), angle=15, glare=True)),
        ("C4", 4, "树影斜向阴影", dict(bg_color=(110, 130, 95), angle=5, shadow_gradient=True)),
        ("R3", 5, "昏暗弱光拍摄", dict(bg_color=(90, 90, 95), angle=-4, brightness=0.58)),
        ("4H", 6, "轻度手抖模糊", dict(bg_color=(150, 145, 140), angle=3, blur=1.8)),
        ("X7", 7, "侧拍旋转90度", dict(bg_color=(135, 140, 145), angle=90)),
        ("3D", 8, "倒贴旋转180度+透视", dict(bg_color=(160, 150, 135), angle=180, perspective=True)),
        ("N4", 9, "反侧旋转270度", dict(bg_color=(125, 135, 120), angle=270)),
        ("7Y", 10, "带背景杂字干扰", dict(bg_color=(120, 125, 130), angle=-6, bg_distractor_text="GYM ROOM 402")),
    ]
    positives: list[tuple[str, str, Path]] = []
    for code, seq, desc, kwargs in positive_specs:
        card = render_synthetic_card(code, seq)
        img = place_on_scene(card, **kwargs)
        path = SAMPLE_DIR / f"{code}_{seq:02d}.jpg"
        img.save(path, quality=75)
        positives.append((code, desc, path))

    # 负样本：(期望符号, 实际卡面符号, 描述)
    negative_specs = [
        ("A7", "3K", 11, "负样本-拍错其他点标(期望A7实为3K)"),
        ("7Y", "Y7", 12, "负样本-字符顺序颠倒(期望7Y实为Y7)"),
        ("3D", "EXIT", 13, "负样本-无合法符号干扰牌(期望3D实为EXIT)"),
    ]
    negatives: list[tuple[str, str, Path]] = []
    for expected_code, actual_text, seq, desc in negative_specs:
        card = render_synthetic_card(actual_text, seq)
        img = place_on_scene(card, bg_color=(145, 145, 145), angle=4)
        path = SAMPLE_DIR / f"NEG_exp{expected_code}_act{actual_text}_{seq:02d}.jpg"
        img.save(path, quality=75)
        negatives.append((expected_code, desc, path))

    return positives, negatives


def run_ocr_with_rotation(
    engine: RapidOCR,
    img_path: Path,
    expected_code: str,
    min_confidence: float = DEFAULT_MIN_CONFIDENCE,
) -> dict:
    t0 = time.perf_counter()
    with Image.open(img_path) as original:
        img = ImageOps.exif_transpose(original).convert("RGB")
    max_side = max(img.size)
    if max_side > 1280:
        ratio = 1280.0 / max_side
        img = img.resize((int(img.width * ratio), int(img.height * ratio)), Image.Resampling.LANCZOS)

    tried: list[dict] = []
    any_low_conf_hit = False
    for angle in (0, 90, 270, 180):
        candidate = img if angle == 0 else img.rotate(angle, expand=True)
        # RapidOCR 对 numpy.ndarray 按 OpenCV BGR 约定处理，显式执行 RGB -> BGR 转换
        bgr = np.asarray(candidate)[:, :, ::-1].copy()
        res, _ = engine(bgr)
        items = [(str(item[1]), float(item[2])) for item in res] if res else []
        hit, matched, score, low_conf = match_expected_code_with_score(
            items, expected_code, min_confidence=min_confidence
        )
        if low_conf:
            any_low_conf_hit = True
        tried.append({"angle": angle, "items": [{"text": t, "score": round(s, 4)} for t, s in items]})
        if hit:
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            return {
                "pass": True,
                "angle": angle,
                "matched": matched,
                "confidence": round(score, 4) if score is not None else None,
                "low_conf_hit": False,
                "raw_texts": [t for t, _ in items],
                "rotations": tried,
                "elapsed_ms": round(elapsed_ms, 1),
            }

    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    first_raw = [it["text"] for it in tried[0]["items"]] if tried else []
    return {
        "pass": False,
        "angle": None,
        "matched": None,
        "confidence": None,
        "low_conf_hit": any_low_conf_hit,
        "raw_texts": first_raw,
        "rotations": tried,
        "elapsed_ms": round(elapsed_ms, 1),
    }


def load_real_manifest(
    real_dir: Path,
) -> tuple[list[tuple[str, str, Path]], list[tuple[str, str, Path]], dict[str, str]]:
    real_dir = real_dir.resolve()
    entries = json.loads((real_dir / "manifest.json").read_text(encoding="utf-8-sig"))
    if not isinstance(entries, list):
        raise ValueError("manifest.json 须为 JSON 数组")

    positives: list[tuple[str, str, Path]] = []
    negatives: list[tuple[str, str, Path]] = []
    digests: dict[str, str] = {}
    seen_digests: set[str] = set()
    for row, entry in enumerate(entries, start=1):
        if not isinstance(entry, dict):
            raise ValueError(f"清单第 {row} 条须为 JSON 对象")
        name = entry.get("file")
        expected = entry.get("expected")
        should_match = entry.get("should_match")
        desc = entry.get("desc")
        if not isinstance(name, str) or Path(name).name != name:
            raise ValueError(f"清单第 {row} 条须使用照片文件名")
        if not isinstance(expected, str) or not is_valid_code(expected):
            raise ValueError(f"清单第 {row} 条 expected 须为合法点标")
        if not isinstance(should_match, bool) or not isinstance(desc, str) or not desc.strip():
            raise ValueError(f"清单第 {row} 条须提供布尔值 should_match 和场景说明 desc")

        path = real_dir / name
        if (
            path.suffix.lower() not in {".jpg", ".jpeg", ".png", ".webp"}
            or path.resolve().parent != real_dir
            or not path.is_file()
        ):
            raise ValueError(f"清单第 {row} 条无法读取支持的照片文件: {name}")
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        if name in digests or digest in seen_digests:
            raise ValueError(f"清单第 {row} 条照片重复: {name}")
        digests[name] = digest
        seen_digests.add(digest)
        (positives if should_match else negatives).append((expected.upper(), desc, path))

    if len(positives) < 10 or len(negatives) < 3:
        raise ValueError(f"至少需要 10 张正例及 3 张负例，当前 {len(positives)} 正 / {len(negatives)} 负")
    return positives, negatives, digests


def write_report(mode: str, report: dict) -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    report_path = OUT_DIR / f"ocr_report_{mode.lower()}.json"
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"Report saved to: {report_path}")


def evaluate_sample(
    engine: RapidOCR, code: str, path: Path, min_confidence: float,
) -> dict:
    try:
        return run_ocr_with_rotation(engine, path, code, min_confidence=min_confidence)
    except Exception as exc:
        print(f"[ERROR] {path.name}: {exc}", file=sys.stderr)
        return {
            "pass": None,
            "angle": None,
            "confidence": None,
            "low_conf_hit": False,
            "elapsed_ms": 0.0,
            "raw_texts": [],
            "error": str(exc),
        }


def main() -> int:
    parser = argparse.ArgumentParser(description="Gate 0 RapidOCR verification spike")
    parser.add_argument(
        "--real-dir",
        type=Path,
        default=None,
        help="包含 manifest.json 与手机实拍照片的目录",
    )
    parser.add_argument(
        "--min-confidence",
        type=float,
        default=DEFAULT_MIN_CONFIDENCE,
        help=f"OCR 命中最低置信度阈值（默认 {DEFAULT_MIN_CONFIDENCE:.2f}）",
    )
    parser.add_argument(
        "--unit-only",
        action="store_true",
        help="仅运行字符集与标签粘连/置信度边界单测，不加载 OCR 模型",
    )
    args = parser.parse_args()

    verify_charset_and_matching_unit()
    print("[UNIT PASS] 102-code charset, glued NO-label stripping, and confidence threshold verified.")
    if args.unit_only:
        return 0

    if not 0.0 <= args.min_confidence <= 1.0:
        parser.error("--min-confidence 须在 0 到 1 之间")

    is_real_mode = args.real_dir is not None
    mode_label = "REAL" if is_real_mode else "SYNTHETIC"
    digests: dict[str, str] = {}
    if is_real_mode:
        try:
            positives, negatives, digests = load_real_manifest(args.real_dir)
        except (OSError, ValueError, RuntimeError) as exc:
            print(f"ERROR: {exc}", file=sys.stderr)
            write_report(mode_label, {"mode": mode_label, "is_real_gate0_evidence": False,
                                      "gate0_passed": False, "error": str(exc)})
            return 1
    else:
        positives, negatives = generate_synthetic_suite()
    print(f"[MODE: {mode_label}] {len(positives)} 正例 + {len(negatives)} 负例")

    t_init = time.perf_counter()
    try:
        engine = RapidOCR()
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        write_report(mode_label, {"mode": mode_label, "is_real_gate0_evidence": False,
                                  "gate0_passed": False, "error": str(exc)})
        return 1
    init_ms = (time.perf_counter() - t_init) * 1000.0
    print(f"RapidOCR initialized in {init_ms:.0f} ms (min_confidence={args.min_confidence:.2f})")

    pos_results: list[dict] = []
    passed = 0
    total_ms = 0.0
    confs: list[float] = []
    low_conf_hits = 0

    for code, desc, path in positives:
        out = evaluate_sample(engine, code, path, args.min_confidence)
        total_ms += out["elapsed_ms"]
        if out["pass"]:
            passed += 1
            if out["confidence"] is not None:
                confs.append(out["confidence"])
        if out["low_conf_hit"]:
            low_conf_hits += 1
        tag = "ERROR" if out["pass"] is None else ("PASS" if out["pass"] else "FAIL")
        conf_str = f"{out['confidence']:.3f}" if out["confidence"] is not None else "N/A"
        print(
            f"[{tag}] expected={code} ({desc}) | angle={out['angle']} | conf={conf_str} | "
            f"{out['elapsed_ms']:.0f}ms | raw={out['raw_texts']}"
        )
        pos_results.append({"file": path.name, "expected": code, "desc": desc, **out})

    neg_results: list[dict] = []
    false_positives = 0
    for code, desc, path in negatives:
        out = evaluate_sample(engine, code, path, args.min_confidence)
        if out["pass"]:
            false_positives += 1
        tag = "ERROR" if out["pass"] is None else ("FALSE_POS" if out["pass"] else "PASS")
        print(
            f"[{tag}] expected_reject={code} ({desc}) | {out['elapsed_ms']:.0f}ms | raw={out['raw_texts']}"
        )
        neg_results.append({"file": path.name, "expected_reject": code, "desc": desc, **out})

    total = len(positives)
    acc = (passed / total * 100.0) if total else 0.0
    avg_ms = (total_ms / total) if total else 0.0
    min_conf = min(confs) if confs else 0.0
    avg_conf = (sum(confs) / len(confs)) if confs else 0.0

    errors = sum(row["pass"] is None for row in pos_results + neg_results)
    passed_suite = acc >= 95.0 and false_positives == 0 and errors == 0
    gate0_evidence = is_real_mode and args.min_confidence == DEFAULT_MIN_CONFIDENCE
    for row in pos_results + neg_results:
        if is_real_mode:
            row["sha256"] = digests[row["file"]]

    report = {
        "mode": mode_label,
        "is_real_gate0_evidence": gate0_evidence,
        "gate0_passed": gate0_evidence and passed_suite,
        "min_confidence": args.min_confidence,
        "summary": {
            "positive_passed": passed,
            "positive_total": total,
            "accuracy_pct": round(acc, 2),
            "avg_latency_ms": round(avg_ms, 1),
            "min_confidence_hit": round(min_conf, 4),
            "avg_confidence_hit": round(avg_conf, 4),
            "low_conf_rejected": low_conf_hits,
            "negative_false_positives": false_positives,
            "negative_total": len(negatives),
            "processing_errors": errors,
        },
        "positives": pos_results,
        "negatives": neg_results,
    }
    write_report(mode_label, report)

    print(
        f"\nSummary [{mode_label}]: positive={passed}/{total} ({acc:.1f}%), "
        f"negative_fp={false_positives}/{len(negatives)}, avg_latency={avg_ms:.0f}ms/image, "
        f"conf(min={min_conf:.3f}, avg={avg_conf:.3f}), low_conf_rejected={low_conf_hits}"
    )
    return 0 if passed_suite and (not is_real_mode or gate0_evidence) else 2


if __name__ == "__main__":
    # OCR may return characters that do not exist in the Windows console code page.
    sys.stdout.reconfigure(errors="backslashreplace")
    sys.stderr.reconfigure(errors="backslashreplace")
    raise SystemExit(main())
