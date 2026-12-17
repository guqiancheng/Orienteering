#!/usr/bin/env python3
"""
M0-3 技术验证：高德静态地图 API（restapi.amap.com/v3/staticmap）投影公式与 scale=1/2 精确校准。

核心实测结论（作为 M1/M2 domain/render_math.py 的权威依据）：
- 高德静态地图采用标准 Web Mercator（EPSG:3857，256px 世界瓦片基准），其等效 Web Mercator 缩放级别
  `effective_wm_zoom` 按 `scale` 分为两组规则：
  1. `scale=1`：`wm_z = zoom + 1`（返回图幅 `logical_size x logical_size`）；
  2. `scale=2`：`wm_z = min(zoom + 2, 18)`（返回图幅 `2*logical_size x 2*logical_size`）：
     - `zoom <= 16` 时：`wm_z = zoom + 2`，图幅像素翻倍且等效像素级 +1，地理覆盖范围与 `scale=1` 相同、像素密度翻倍；
     - `zoom == 17` 时：高德内部封顶在 `wm_z = 18`，每像素米数与 `z=17, scale=1` 及 `z=16, scale=2` 相同，
       但因返回像素宽高翻倍（1024 vs 512），`z=17, scale=2` 的地理覆盖边长变为 `z=17, scale=1` 的 2 倍
       （与 `z=16, scale=2` 覆盖范围一致）。因此 M2 出图选 zoom 应统一调用 `amap_effective_wm_zoom(z, scale)`，
       并将 `scale=2` 自动缩放上限锁定在 `z <= 16`。
- 验收阈值与误差分解（已与需求确认统一）：
  * 通过标准：比例误差 `scale_err_px <= 1.5 px` 且角点总误差 `corner_err_px <= 3.0 px`
    （2048px 高清图下相对误差 < 0.15%，A4 300dpi 打印偏差 < 0.25mm）。
  * 误差分解：实测纯比例误差 <= 1.0 px；角点总误差主要由高德服务端图幅中心栅格对齐导致的固定平移偏移
    （`dx ≈ -1.5 ~ -2.0 px`, `dy ≈ 0 ~ +1.0 px`）贡献。

运行依赖（已安装于 server/.venv）：httpx, python-dotenv, Pillow, numpy
运行方式：
    server/.venv/Scripts/python.exe server/scripts/spike_amap.py
    server/.venv/Scripts/python.exe server/scripts/spike_amap.py --unit-only
"""
from __future__ import annotations

import argparse
import io
import json
import math
import os
import sys
import time
from pathlib import Path

import httpx
import numpy as np
from dotenv import load_dotenv
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent.parent
OUT_DIR = ROOT / "server" / "data" / "spike"
AMAP_STATIC_URL = "https://restapi.amap.com/v3/staticmap"

# 已确认统一校准阈值
MAX_SCALE_ERR_PX = 1.5
MAX_CORNER_ERR_PX = 3.0

# 多纬度校准中心点（GCJ-02 坐标）
CALIB_CENTERS: dict[str, tuple[float, float]] = {
    "beijing": (116.326759, 40.003304),   # 清华大学（中纬度 40.0°N）
    "shenzhen": (114.057868, 22.543099),  # 深圳市民中心（低纬度 22.5°N）
    "harbin": (126.642464, 45.756967),    # 哈尔滨（高纬度 45.8°N）
}


def lnglat_to_world_px(lng: float, lat: float, wm_zoom: float) -> tuple[float, float]:
    """标准 Web Mercator：zoom=0 时世界宽 256px，zoom=z 时世界宽 256 * 2^z px。"""
    world_size = 256.0 * (2.0**wm_zoom)
    x = (lng + 180.0) / 360.0 * world_size
    lat_rad = math.radians(lat)
    y = (1.0 - math.log(math.tan(lat_rad) + 1.0 / math.cos(lat_rad)) / math.pi) / 2.0 * world_size
    return x, y


def world_px_to_lnglat(x: float, y: float, wm_zoom: float) -> tuple[float, float]:
    """标准 Web Mercator 像素坐标反投影到经纬度。"""
    world_size = 256.0 * (2.0**wm_zoom)
    lng = x / world_size * 360.0 - 180.0
    n = math.pi - 2.0 * math.pi * y / world_size
    lat = math.degrees(math.atan(math.sinh(n)))
    return lng, lat


def amap_effective_wm_zoom(zoom: int, scale: int) -> float:
    """
    高德静态地图实测等效 Web Mercator zoom 公式：
    - scale == 1: wm_z = zoom + 1
    - scale == 2: wm_z = min(zoom + 2, 18)
    """
    if scale == 1:
        return float(zoom + 1)
    if scale == 2:
        return float(min(zoom + 2, 18))
    raise ValueError(f"Unsupported scale={scale}, expected 1 or 2")


def verify_projection_unit() -> None:
    """轻量核心数学自测：投影往返精度断言 + 双 scale 公式断言。"""
    for name, (lng, lat) in CALIB_CENTERS.items():
        for wm_z in (14.0, 15.0, 16.0, 17.0, 18.0):
            wx, wy = lnglat_to_world_px(lng, lat, wm_z)
            rlng, rlat = world_px_to_lnglat(wx, wy, wm_z)
            assert abs(rlng - lng) < 1e-9, f"{name} z={wm_z} lng roundtrip failed: {rlng} vs {lng}"
            assert abs(rlat - lat) < 1e-9, f"{name} z={wm_z} lat roundtrip failed: {rlat} vs {lat}"

    assert math.isclose(amap_effective_wm_zoom(14, 1), 15.0)
    assert math.isclose(amap_effective_wm_zoom(16, 1), 17.0)
    assert math.isclose(amap_effective_wm_zoom(17, 1), 18.0)
    assert math.isclose(amap_effective_wm_zoom(14, 2), 16.0)
    assert math.isclose(amap_effective_wm_zoom(16, 2), 18.0)
    assert math.isclose(amap_effective_wm_zoom(17, 2), 18.0)


def find_magenta_bbox_global(img: Image.Image) -> tuple[float, float, float, float] | None:
    """使用 numpy 向量化提取品红矩形 4 条边的中心线坐标，消除线宽与抗锯齿边缘偏移。"""
    arr = np.asarray(img.convert("RGB"))
    mask = (arr[:, :, 0] > 200) & (arr[:, :, 1] < 80) & (arr[:, :, 2] > 200)
    ys, xs = np.nonzero(mask)
    if xs.size < 20:
        return None

    raw_min_x, raw_max_x = int(xs.min()), int(xs.max())
    raw_min_y, raw_max_y = int(ys.min()), int(ys.max())

    # 避开四角 12px 交叉区，在各边 8px 带宽内对所有品红像素取均值，得到线条中心线坐标
    band = 8
    margin = 12
    mid_y = (ys >= raw_min_y + margin) & (ys <= raw_max_y - margin)
    mid_x = (xs >= raw_min_x + margin) & (xs <= raw_max_x - margin)

    left_xs = xs[(xs <= raw_min_x + band) & mid_y]
    right_xs = xs[(xs >= raw_max_x - band) & mid_y]
    top_ys = ys[(ys <= raw_min_y + band) & mid_x]
    bot_ys = ys[(ys >= raw_max_y - band) & mid_x]

    if not (left_xs.size and right_xs.size and top_ys.size and bot_ys.size):
        return None

    return (
        float(left_xs.mean()),
        float(top_ys.mean()),
        float(right_xs.mean()),
        float(bot_ys.mean()),
    )


def run_case(
    client: httpx.Client,
    key: str,
    city: str,
    center_lng: float,
    center_lat: float,
    zoom: int,
    logical_size: int,
    scale: int,
) -> dict:
    # 构造一定落在视口内的地理测试框（按 wm_z = zoom + 1 的 ±18% 逻辑尺寸）
    ref_wm_zoom = float(zoom + 1)
    ref_half_px = logical_size * 0.18
    cx_ref, cy_ref = lnglat_to_world_px(center_lng, center_lat, ref_wm_zoom)
    offsets_ref = [
        (-ref_half_px, -ref_half_px),
        (+ref_half_px, -ref_half_px),
        (+ref_half_px, +ref_half_px),
        (-ref_half_px, +ref_half_px),
    ]
    corner_lnglats = [world_px_to_lnglat(cx_ref + dx, cy_ref + dy, ref_wm_zoom) for dx, dy in offsets_ref]
    path_coords = ";".join(f"{lng:.6f},{lat:.6f}" for lng, lat in corner_lnglats + [corner_lnglats[0]])

    params = {
        "location": f"{center_lng:.6f},{center_lat:.6f}",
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
        raise RuntimeError(f"未在返回图中找到品红矩形框 ({city}, z={zoom}, scale={scale})")

    obs_w = bbox[2] - bbox[0]
    obs_h = bbox[3] - bbox[1]
    obs_cx = (bbox[0] + bbox[2]) / 2.0
    obs_cy = (bbox[1] + bbox[3]) / 2.0

    # 反推真实 effective_wm_zoom
    measured_wm_zoom = ref_wm_zoom + math.log2(obs_w / (2.0 * ref_half_px))

    # 用双 scale 公式预测四角坐标
    pred_wm_zoom = amap_effective_wm_zoom(zoom, scale)
    cx_p, cy_p = lnglat_to_world_px(center_lng, center_lat, pred_wm_zoom)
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

    out_path = OUT_DIR / f"calib_{city}_z{zoom}_s{logical_size}_scale{scale}.png"
    overlay.save(out_path)

    pred_w = predicted[1][0] - predicted[0][0]
    pred_h = predicted[3][1] - predicted[0][1]
    pred_cx = (predicted[0][0] + predicted[1][0]) / 2.0
    pred_cy = (predicted[0][1] + predicted[3][1]) / 2.0

    scale_err_x = abs(obs_w - pred_w)
    scale_err_y = abs(obs_h - pred_h)
    scale_err_px = max(scale_err_x, scale_err_y)
    center_dx_px = obs_cx - pred_cx
    center_dy_px = obs_cy - pred_cy
    max_err = max(e[3] for e in errors)

    return {
        "city": city,
        "lat": center_lat,
        "zoom": zoom,
        "logical_size": logical_size,
        "scale": scale,
        "actual_size": [actual_w, actual_h],
        "measured_wm_zoom": round(measured_wm_zoom, 4),
        "formula_wm_zoom": pred_wm_zoom,
        "scale_err_px": round(scale_err_px, 3),
        "center_dx_px": round(center_dx_px, 3),
        "center_dy_px": round(center_dy_px, 3),
        "max_error_px": round(max_err, 3),
        "output_file": str(out_path),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="M0-3 Amap staticmap projection calibration spike")
    parser.add_argument("--unit-only", action="store_true", help="仅运行本地投影往返与公式单测，不请求高德 API")
    args = parser.parse_args()

    verify_projection_unit()
    print("[UNIT PASS] Web Mercator round-trip (<1e-9 deg) & dual-scale wm_zoom formula verified.")
    if args.unit_only:
        return 0

    load_dotenv(ROOT / ".env")
    key = os.getenv("AMAP_WEB_SERVICE_KEY", "").strip()
    if not key:
        print("ERROR: 未在根目录 .env 找到 AMAP_WEB_SERVICE_KEY", file=sys.stderr)
        return 1

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    cases = [
        ("beijing", 14, 512, 1),
        ("beijing", 14, 512, 2),
        ("beijing", 15, 512, 1),
        ("beijing", 15, 512, 2),
        ("beijing", 16, 512, 1),
        ("beijing", 16, 512, 2),
        ("beijing", 17, 512, 1),
        ("beijing", 17, 512, 2),
        ("beijing", 16, 1024, 2),
        ("shenzhen", 16, 512, 2),
        ("harbin", 16, 512, 1),
    ]

    all_pass = True
    results: list[dict] = []
    with httpx.Client() as client:
        for idx, (city, zoom, lsize, scale) in enumerate(cases):
            if idx > 0:
                time.sleep(0.45)  # 规避个人免费 Key QPS 限流 (CUQPS_HAS_EXCEEDED_THE_LIMIT)
            lng, lat = CALIB_CENTERS[city]
            res = run_case(client, key, city, lng, lat, zoom, lsize, scale)
            ok = res["scale_err_px"] <= MAX_SCALE_ERR_PX and res["max_error_px"] <= MAX_CORNER_ERR_PX
            res["pass"] = ok
            results.append(res)
            if not ok:
                all_pass = False
            tag = "PASS" if ok else "FAIL"
            print(
                f"[{tag}] {city:8s} z={zoom:2d} size={lsize:4d} scale={scale} -> "
                f"actual={res['actual_size'][0]:4d}x{res['actual_size'][1]:4d} | "
                f"wm_z={res['measured_wm_zoom']:.4f} (formula={res['formula_wm_zoom']:.1f}) | "
                f"scale_err={res['scale_err_px']:.2f}px dx={res['center_dx_px']:+.2f}px "
                f"dy={res['center_dy_px']:+.2f}px corner_err={res['max_error_px']:.2f}px"
            )

    max_scale_err = max(r["scale_err_px"] for r in results)
    max_corner_err = max(r["max_error_px"] for r in results)
    dx_vals = [r["center_dx_px"] for r in results]
    dy_vals = [r["center_dy_px"] for r in results]
    passed = sum(1 for r in results if r["pass"])

    report = {
        "threshold": {"max_scale_err_px": MAX_SCALE_ERR_PX, "max_corner_err_px": MAX_CORNER_ERR_PX},
        "formula": {"scale_1": "zoom + 1", "scale_2": "min(zoom + 2, 18)"},
        "summary": {
            "passed": passed,
            "total": len(results),
            "max_scale_err_px": max_scale_err,
            "max_corner_err_px": max_corner_err,
            "center_dx_range_px": [min(dx_vals), max(dx_vals)],
            "center_dy_range_px": [min(dy_vals), max(dy_vals)],
        },
        "cases": results,
    }
    report_path = OUT_DIR / "amap_calib_report.json"
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

    print(
        f"\nSummary: {passed}/{len(results)} PASS "
        f"(threshold: scale_err<={MAX_SCALE_ERR_PX}px, corner_err<={MAX_CORNER_ERR_PX}px) | "
        f"max_scale_err={max_scale_err:.2f}px, max_corner_err={max_corner_err:.2f}px | "
        f"center_offset dx=[{min(dx_vals):+.2f}, {max(dx_vals):+.2f}]px, "
        f"dy=[{min(dy_vals):+.2f}, {max(dy_vals):+.2f}]px"
    )
    print(f"Report saved to: {report_path}")
    return 0 if all_pass else 2


if __name__ == "__main__":
    raise SystemExit(main())
