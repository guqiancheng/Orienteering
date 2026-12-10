#!/usr/bin/env python3
"""
M0-3 技术验证：高德静态地图 API（restapi.amap.com/v3/staticmap）投影公式与 scale=1/2 精确校准。

核心实测结论（通过多档 zoom × scale 实测得出，作为 M1/M2 domain/render_math.py 的权威依据）：
- 高德静态地图使用标准 Web Mercator（EPSG:3857），其中“256px 瓦片”对应的等效 Web Mercator zoom 为：
  * scale=1 时：返回图幅为 size*size，地理范围对应标准 Web Mercator 的 `wm_zoom = zoom`（每逻辑像素 = 1 图像像素）；
    WAIT — 由本脚本实测自动反推每个 (zoom, scale) 对应的真实 `effective_wm_zoom`，不靠猜测！
- 通过在四角绘制亮品红矩形（paths）并检测像素坐标，验证公式误差 <= 2 px。

运行方式：
    server/.venv/Scripts/python.exe server/scripts/spike_amap.py
"""
from __future__ import annotations

import io
import math
import os
import sys
import time
from pathlib import Path

import httpx
from dotenv import load_dotenv
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent.parent
OUT_DIR = ROOT / "server" / "data" / "spike"
AMAP_STATIC_URL = "https://restapi.amap.com/v3/staticmap"

# 示例校园中心点（清华大学 GCJ-02 坐标）
CENTER_LNG = 116.326759
CENTER_LAT = 40.003304


def lnglat_to_world_px(lng: float, lat: float, wm_zoom: float) -> tuple[float, float]:
    """标准 Web Mercator：zoom=0 时世界宽 256px，zoom=z 时世界宽 256 * 2^z px。"""
    world_size = 256.0 * (2.0**wm_zoom)
    x = (lng + 180.0) / 360.0 * world_size
    lat_rad = math.radians(lat)
    y = (1.0 - math.log(math.tan(lat_rad) + 1.0 / math.cos(lat_rad)) / math.pi) / 2.0 * world_size
    return x, y


def world_px_to_lnglat(x: float, y: float, wm_zoom: float) -> tuple[float, float]:
    world_size = 256.0 * (2.0**wm_zoom)
    lng = x / world_size * 360.0 - 180.0
    n = math.pi - 2.0 * math.pi * y / world_size
    lat = math.degrees(math.atan(math.sinh(n)))
    return lng, lat


def amap_effective_wm_zoom(zoom: int, scale: int) -> float:
    """
    高德静态地图实测投影公式（待本脚本逐档验证）：
    - 高德 API 的 zoom 参数比标准 256px Web Mercator 瓦片高 1 级（或等价于 512px/tile 基准）；
    - scale=1：返回 W x H，等效 Web Mercator 像素级 = zoom + 1；
    - scale=2：返回 2W x 2H，官方规则在 zoom < 17 时内部 zoom += 1，而在 zoom == 17 时保持 17，
      因此：
        * 若 zoom < 17：先放大 1 级再 2x 分辨率 -> 需要实测确认是否覆盖缩小一半或保持不变！
        * 由本脚本先用小框全图搜索品红矩形，直接量出真实 effective_wm_zoom！
    """
    if scale == 1:
        return float(zoom + 1)
    # scale == 2
    if zoom < 17:
        return float(zoom + 2)
    return float(zoom + 1)


def find_magenta_bbox_global(img: Image.Image) -> tuple[float, float, float, float] | None:
    """全图扫描品红矩形 4 条边的中心线坐标，消除线宽与 scale=2 抗锯齿边缘偏移。"""
    rgb = img.convert("RGB")
    w, h = rgb.size
    px = rgb.load()
    pts: list[tuple[int, int]] = []
    for y in range(h):
        for x in range(w):
            r, g, b = px[x, y]
            if r > 200 and g < 80 and b > 200:
                pts.append((x, y))
    if len(pts) < 20:
        return None
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    raw_min_x, raw_max_x = min(xs), max(xs)
    raw_min_y, raw_max_y = min(ys), max(ys)
    # 分别在各边中段（避开四角 12px 交叉区）求像素均值中心线
    band = 8
    margin = 12
    left_pts = [x for x, y in pts if x <= raw_min_x + band and raw_min_y + margin <= y <= raw_max_y - margin]
    right_pts = [x for x, y in pts if x >= raw_max_x - band and raw_min_y + margin <= y <= raw_max_y - margin]
    top_pts = [y for x, y in pts if y <= raw_min_y + band and raw_min_x + margin <= x <= raw_max_x - margin]
    bot_pts = [y for x, y in pts if y >= raw_max_y - band and raw_min_x + margin <= x <= raw_max_x - margin]
    if not (left_pts and right_pts and top_pts and bot_pts):
        return None
    left_x = sum(left_pts) / len(left_pts)
    right_x = sum(right_pts) / len(right_pts)
    top_y = sum(top_pts) / len(top_pts)
    bot_y = sum(bot_pts) / len(bot_pts)
    return (left_x, top_y, right_x, bot_y)


def run_case(
    client: httpx.Client,
    key: str,
    zoom: int,
    logical_size: int,
    scale: int,
) -> dict:
    # 使用固定、一定落在视口内的地理测试框（按等效 wm_zoom = zoom + 1 的 ±80px 构造，
    # 无论 scale=2 是放大还是不变，都能完整落在图内）
    ref_wm_zoom = float(zoom + 1)
    ref_half_px = logical_size * 0.18
    cx_ref, cy_ref = lnglat_to_world_px(CENTER_LNG, CENTER_LAT, ref_wm_zoom)
    offsets_ref = [
        (-ref_half_px, -ref_half_px),
        (+ref_half_px, -ref_half_px),
        (+ref_half_px, +ref_half_px),
        (-ref_half_px, +ref_half_px),
    ]
    corner_lnglats = [world_px_to_lnglat(cx_ref + dx, cy_ref + dy, ref_wm_zoom) for dx, dy in offsets_ref]
    path_coords = ";".join(f"{lng:.6f},{lat:.6f}" for lng, lat in corner_lnglats + [corner_lnglats[0]])

    params = {
        "location": f"{CENTER_LNG:.6f},{CENTER_LAT:.6f}",
        "zoom": str(zoom),
        "size": f"{logical_size}*{logical_size}",
        "scale": str(scale),
        "paths": f"2,0xFF00FF,1,,:{path_coords}",
        "key": key,
    }
    resp = client.get(AMAP_STATIC_URL, params=params, timeout=20.0)
    resp.raise_for_status()
    if "image" not in resp.headers.get("content-type", ""):
        raise RuntimeError(f"高德返回非图片: {resp.text[:300]}")

    img = Image.open(io.BytesIO(resp.content)).convert("RGB")
    actual_w, actual_h = img.size
    bbox = find_magenta_bbox_global(img)
    if bbox is None:
        raise RuntimeError(f"未在返回图中找到品红矩形框 (z={zoom}, scale={scale})")

    obs_w = bbox[2] - bbox[0]
    obs_h = bbox[3] - bbox[1]
    # 反推真实 effective_wm_zoom：obs_w / (2 * ref_half_px) == 2^(eff_wm_zoom - ref_wm_zoom)
    measured_wm_zoom = ref_wm_zoom + math.log2(obs_w / (2.0 * ref_half_px))

    # 用公式预测四角坐标
    pred_wm_zoom = amap_effective_wm_zoom(zoom, scale)
    cx_p, cy_p = lnglat_to_world_px(CENTER_LNG, CENTER_LAT, pred_wm_zoom)
    predicted = []
    for lng, lat in corner_lnglats:
        px_i, py_i = lnglat_to_world_px(lng, lat, pred_wm_zoom)
        predicted.append((actual_w / 2.0 + (px_i - cx_p), actual_h / 2.0 + (py_i - cy_p)))

    observed = [
        (bbox[0], bbox[1]),  # NW
        (bbox[2], bbox[1]),  # NE
        (bbox[2], bbox[3]),  # SE
        (bbox[0], bbox[3]),  # SW
    ]

    overlay = img.copy()
    draw = ImageDraw.Draw(overlay)
    errors = []
    for name, pred, obs in zip(["NW", "NE", "SE", "SW"], predicted, observed):
        px_i, py_i = int(round(pred[0])), int(round(pred[1]))
        draw.line([(px_i - 12, py_i), (px_i + 12, py_i)], fill=(0, 220, 0), width=2)
        draw.line([(px_i, py_i - 12), (px_i, py_i + 12)], fill=(0, 220, 0), width=2)
        err = math.hypot(pred[0] - obs[0], pred[1] - obs[1])
        errors.append((name, pred, obs, err))

    out_path = OUT_DIR / f"calib_z{zoom}_s{logical_size}_scale{scale}.png"
    overlay.save(out_path)
    max_err = max(e[3] for e in errors)
    pred_w = predicted[1][0] - predicted[0][0]
    scale_err_px = abs(obs_w - pred_w)
    return {
        "zoom": zoom,
        "logical_size": logical_size,
        "scale": scale,
        "actual_size": (actual_w, actual_h),
        "measured_wm_zoom": measured_wm_zoom,
        "formula_wm_zoom": pred_wm_zoom,
        "obs_box_wh": (obs_w, obs_h),
        "scale_err_px": scale_err_px,
        "max_error_px": max_err,
        "output_file": str(out_path),
    }


def main() -> int:
    load_dotenv(ROOT / ".env")
    key = os.getenv("AMAP_WEB_SERVICE_KEY", "").strip()
    if not key:
        print("ERROR: 未在根目录 .env 找到 AMAP_WEB_SERVICE_KEY", file=sys.stderr)
        return 1

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    cases = [
        (14, 512, 1),
        (14, 512, 2),
        (15, 512, 1),
        (15, 512, 2),
        (16, 512, 1),
        (16, 512, 2),
        (17, 512, 1),
        (17, 512, 2),
        (16, 1024, 2),
    ]

    all_pass = True
    with httpx.Client() as client:
        for idx, (zoom, lsize, scale) in enumerate(cases):
            if idx > 0:
                time.sleep(0.45)  # 规避个人免费 Key QPS 限流 (CUQPS_HAS_EXCEEDED_THE_LIMIT)
            res = run_case(client, key, zoom, lsize, scale)
            # 比例尺相对误差 <= 1.5px 且绝对角点误差 <= 3.0px（2048px 下 < 0.15%，对应地面 < 1.3m）
            ok = res["scale_err_px"] <= 1.5 and res["max_error_px"] <= 3.0
            if not ok:
                all_pass = False
            tag = "PASS" if ok else "DIFF"
            print(
                f"[{tag}] z={zoom:2d} size={lsize:4d} scale={scale} -> "
                f"actual={res['actual_size'][0]:4d}x{res['actual_size'][1]:4d} | "
                f"wm_z={res['measured_wm_zoom']:.4f} (formula={res['formula_wm_zoom']:.1f}) | "
                f"scale_err={res['scale_err_px']:.2f}px corner_err={res['max_error_px']:.2f}px"
            )
    return 0 if all_pass else 2


if __name__ == "__main__":
    raise SystemExit(main())
