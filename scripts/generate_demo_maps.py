"""从公开 AWS Terrarium 高程瓦片（真实地形 DEM）渲染 10 份 IOF 定向风格演示底图。

输出目录：scripts/assets/demo_maps/
用法：
    uv run --project server python scripts/generate_demo_maps.py
"""

from __future__ import annotations

import io
import math
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

OUT_DIR = Path(__file__).resolve().parent / "assets" / "demo_maps"
REPO_ROOT = Path(__file__).resolve().parent.parent
FONT_BOLD_PATH = REPO_ROOT / "server" / "app" / "assets" / "fonts" / "NotoSansSC-Bold.otf"
FONT_REG_PATH = REPO_ROOT / "server" / "app" / "assets" / "fonts" / "NotoSansSC-Regular.otf"

TILE_URL = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"
WIDTH, HEIGHT = 1400, 1000


@dataclass(frozen=True)
class MapSpec:
    filename: str
    title: str
    subtitle: str
    render_mode: Literal["BASE_MAP", "FINISHED_MAP"]
    lat: float
    lon: float
    zoom: int
    contour_interval_m: float
    theme: str  # "forest" | "mountain" | "lake" | "park"
    course_seed: int = 0


SPECS: list[MapSpec] = [
    # 6 × 纯净底图（BASE_MAP）
    MapSpec(
        "demo_xishan_base.png",
        "西山公园·山地等高线底图",
        "北京西山真实地形 DEM · 1:10000 风格",
        "BASE_MAP",
        39.972,
        116.197,
        14,
        10.0,
        "mountain",
    ),
    MapSpec(
        "demo_xiangshan_base.png",
        "香山北坡·陡坡冲沟底图",
        "北京香山真实地形 DEM · 1:10000 风格",
        "BASE_MAP",
        39.991,
        116.188,
        14,
        10.0,
        "forest",
    ),
    MapSpec(
        "demo_baiwangshan_base.png",
        "百望山·森林山脊底图",
        "北京百望山真实地形 DEM · 1:7500 风格",
        "BASE_MAP",
        40.025,
        116.253,
        14,
        5.0,
        "park",
    ),
    MapSpec(
        "demo_badachu_base.png",
        "八大处·双峰鞍部底图",
        "北京八大处真实地形 DEM · 1:10000 风格",
        "BASE_MAP",
        39.956,
        116.184,
        14,
        10.0,
        "forest",
    ),
    MapSpec(
        "demo_jiufeng_base.png",
        "鹫峰·坡地山咀底图",
        "北京鹫峰真实地形 DEM · 1:10000 风格",
        "BASE_MAP",
        40.064,
        116.101,
        14,
        15.0,
        "mountain",
    ),
    MapSpec(
        "demo_fenghuangling_base.png",
        "凤凰岭·花岗岩峡谷底图",
        "北京凤凰岭真实地形 DEM · 1:15000 风格",
        "BASE_MAP",
        40.105,
        116.093,
        13,
        20.0,
        "mountain",
    ),
    # 4 × 成品图（FINISHED_MAP）
    MapSpec(
        "demo_mangshan_finished.png",
        "蟒山森林·长距离越野成图",
        "北京蟒山真实地形 DEM · 含示范路线",
        "FINISHED_MAP",
        40.256,
        116.288,
        14,
        10.0,
        "forest",
        course_seed=11,
    ),
    MapSpec(
        "demo_miaofengshan_finished.png",
        "妙峰山·山地中距离成图",
        "北京妙峰山真实地形 DEM · 含示范路线",
        "FINISHED_MAP",
        40.068,
        116.017,
        13,
        20.0,
        "mountain",
        course_seed=23,
    ),
    MapSpec(
        "demo_westlake_finished.png",
        "杭州西湖·宝石山冲刺成图",
        "杭州宝石山与西湖北岸 DEM · 含示范路线",
        "FINISHED_MAP",
        30.262,
        120.141,
        14,
        5.0,
        "lake",
        course_seed=37,
    ),
    MapSpec(
        "demo_zijinshan_finished.png",
        "南京紫金山·经典接力成图",
        "南京紫金山真实地形 DEM · 含示范路线",
        "FINISHED_MAP",
        32.071,
        118.855,
        14,
        10.0,
        "park",
        course_seed=53,
    ),
]


def latlon_to_tile_px(lat: float, lon: float, zoom: int) -> tuple[float, float]:
    n = 2.0**zoom
    x = (lon + 180.0) / 360.0 * n * 256.0
    lat_rad = math.radians(lat)
    y = (1.0 - math.log(math.tan(lat_rad) + 1.0 / math.cos(lat_rad)) / math.pi) / 2.0 * n * 256.0
    return x, y


def fetch_tile_elev(z: int, x: int, y: int) -> np.ndarray:
    url = TILE_URL.format(z=z, x=x, y=y)
    req = urllib.request.Request(url, headers={"User-Agent": "OrienteeringDemoMapGen/1.0"})
    with urllib.request.urlopen(req, timeout=20) as resp:
        data = resp.read()
    arr = np.asarray(Image.open(io.BytesIO(data)).convert("RGB"), dtype=np.float32)
    return (arr[:, :, 0] * 256.0 + arr[:, :, 1] + arr[:, :, 2] / 256.0) - 32768.0


def fetch_dem_patch(lat: float, lon: float, zoom: int, target_w: int = WIDTH, target_h: int = HEIGHT) -> tuple[np.ndarray, float]:
    cx, cy = latlon_to_tile_px(lat, lon, zoom)
    # 采样 700×500 源像素再双三次放大至 1400×1000，确保自然比例尺与平滑等高线
    src_w, src_h = 700, 500
    x0 = int(cx - src_w / 2)
    y0 = int(cy - src_h / 2)
    x1 = x0 + src_w
    y1 = y0 + src_h

    tx0, tx1 = x0 // 256, (x1 - 1) // 256
    ty0, ty1 = y0 // 256, (y1 - 1) // 256

    mosaic = np.zeros(((ty1 - ty0 + 1) * 256, (tx1 - tx0 + 1) * 256), dtype=np.float32)
    for ty in range(ty0, ty1 + 1):
        for tx in range(tx0, tx1 + 1):
            tile = fetch_tile_elev(zoom, tx, ty)
            ry = (ty - ty0) * 256
            rx = (tx - tx0) * 256
            mosaic[ry : ry + 256, rx : rx + 256] = tile

    crop_x0 = x0 - tx0 * 256
    crop_y0 = y0 - ty0 * 256
    patch = mosaic[crop_y0 : crop_y0 + src_h, crop_x0 : crop_x0 + src_w]
    # 双三次插值放大到目标尺寸
    elev_img = Image.fromarray(patch).resize((target_w, target_h), Image.Resampling.BICUBIC)
    elev = np.asarray(elev_img, dtype=np.float32)
    # 每像素对应的实际米数（Web Mercator）
    meters_per_src_px = 156543.03392 * math.cos(math.radians(lat)) / (2**zoom)
    meters_per_px = meters_per_src_px * (src_w / target_w)
    return elev, meters_per_px


def gaussian_blur_np(arr: np.ndarray, sigma: float = 2.0) -> np.ndarray:
    radius = max(1, int(math.ceil(3.0 * sigma)))
    xs = np.arange(-radius, radius + 1, dtype=np.float32)
    kernel = np.exp(-0.5 * (xs / sigma) ** 2)
    kernel /= kernel.sum()
    # 向量化可分离卷积（无逐行 Python 循环）
    padded_x = np.pad(arr.astype(np.float32), ((0, 0), (radius, radius)), mode="edge")
    w = arr.shape[1]
    tmp = np.zeros_like(arr, dtype=np.float32)
    for k, weight in enumerate(kernel):
        tmp += padded_x[:, k : k + w] * weight
    padded_y = np.pad(tmp, ((radius, radius), (0, 0)), mode="edge")
    h = arr.shape[0]
    out = np.zeros_like(arr, dtype=np.float32)
    for k, weight in enumerate(kernel):
        out += padded_y[k : k + h, :] * weight
    return out


def load_font(path: Path, size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    if path.exists():
        return ImageFont.truetype(str(path), size)
    if FONT_BOLD_PATH.exists():
        return ImageFont.truetype(str(FONT_BOLD_PATH), size)
    return ImageFont.load_default()


def render_map(spec: MapSpec) -> tuple[Image.Image, float, float, float]:
    elev_raw, m_per_px = fetch_dem_patch(spec.lat, spec.lon, spec.zoom)
    elev = gaussian_blur_np(elev_raw, sigma=2.6)
    e_min = float(np.percentile(elev, 1))
    e_max = float(np.percentile(elev, 99))
    span = max(e_max - e_min, 10.0)
    norm = np.clip((elev - e_min) / span, 0.0, 1.0)

    # 坡度与山体阴影
    gy, gx = np.gradient(elev, m_per_px)
    slope = np.hypot(gx, gy)
    slope_norm = np.clip(slope / 0.65, 0.0, 1.0)
    az = math.radians(315.0)
    alt = math.radians(45.0)
    aspect = np.arctan2(-gx, gy)
    slope_rad = np.arctan(slope * 1.4)
    hillshade = np.sin(alt) * np.cos(slope_rad) + np.cos(alt) * np.sin(slope_rad) * np.cos(az - aspect)
    hillshade = np.clip(hillshade, 0.25, 1.0)

    # IOF 定向图底色（林地白 / 开阔黄 / 通行慢林地浅绿 / 水域蓝）
    if spec.theme == "lake":
        base_r = 247.0 - norm * 14.0
        base_g = 249.0 - norm * 12.0
        base_b = 236.0 - norm * 16.0
    elif spec.theme == "park":
        base_r = 250.0 - norm * 16.0
        base_g = 248.0 - norm * 10.0
        base_b = 230.0 - norm * 18.0
    elif spec.theme == "forest":
        base_r = 244.0 - norm * 20.0
        base_g = 246.0 - norm * 12.0
        base_b = 231.0 - norm * 20.0
    else:
        base_r = 251.0 - norm * 18.0
        base_g = 246.0 - norm * 18.0
        base_b = 231.0 - norm * 22.0

    # 用微弱的植被纹理区分茂密林地与开阔坡地
    low_freq = gaussian_blur_np(elev_raw, sigma=18.0)
    veg_diff = elev_raw - low_freq
    dense_mask = np.clip((veg_diff + 1.0) * 0.08 + slope_norm * 0.45, 0.0, 1.0)
    green_tint = np.where((slope_norm > 0.28) & (norm > 0.25), dense_mask * 0.55, dense_mask * 0.22)
    base_r -= green_tint * 42.0
    base_g -= green_tint * 10.0
    base_b -= green_tint * 46.0

    # 山体阴影叠乘（保持定向图清爽明亮，不发灰）
    shade_factor = 0.86 + hillshade * 0.17
    r = np.clip(base_r * shade_factor, 0, 255)
    g = np.clip(base_g * shade_factor, 0, 255)
    b = np.clip(base_b * shade_factor, 0, 255)

    # 低洼水域识别（尤其适合西湖宝石山）
    if spec.theme == "lake":
        water_level = float(np.percentile(elev, 22)) + 1.2
        water_mask = elev <= water_level
        r = np.where(water_mask, 166.0, r)
        g = np.where(water_mask, 214.0, g)
        b = np.where(water_mask, 238.0, b)
        # 海岸线描边
        shore = (
            (water_mask != np.roll(water_mask, 1, axis=0))
            | (water_mask != np.roll(water_mask, -1, axis=0))
            | (water_mask != np.roll(water_mask, 1, axis=1))
            | (water_mask != np.roll(water_mask, -1, axis=1))
        ) & ~water_mask
        r = np.where(shore, 38.0, r)
        g = np.where(shore, 108.0, g)
        b = np.where(shore, 152.0, b)

    # 等高线（主等高线 + 计曲线加粗）
    interval = spec.contour_interval_m
    idx_interval = interval * 5.0

    levels = np.floor(elev / interval)
    is_contour = (
        (levels != np.roll(levels, 1, axis=0))
        | (levels != np.roll(levels, 1, axis=1))
    )
    is_contour[0, :] = False
    is_contour[:, 0] = False

    idx_levels = np.floor(elev / idx_interval)
    is_index = (
        (idx_levels != np.roll(idx_levels, 1, axis=0))
        | (idx_levels != np.roll(idx_levels, 1, axis=1))
    )
    is_index[0, :] = False
    is_index[:, 0] = False
    # 计曲线 2px 加粗
    is_index_bold = (
        is_index
        | np.roll(is_index, 1, axis=0)
        | np.roll(is_index, 1, axis=1)
    )
    is_index_bold[0, :] = False
    is_index_bold[:, 0] = False

    if spec.theme == "lake":
        water_mask = elev <= (float(np.percentile(elev, 22)) + 1.2)
        is_contour = is_contour & ~water_mask
        is_index_bold = is_index_bold & ~water_mask

    # IOF 经典棕色等高线 (#C97A2E / 计曲线 #9E5516)
    r = np.where(is_contour, r * 0.25 + 201.0 * 0.75, r)
    g = np.where(is_contour, g * 0.25 + 122.0 * 0.75, g)
    b = np.where(is_contour, b * 0.25 + 46.0 * 0.75, b)

    r = np.where(is_index_bold, 152.0, r)
    g = np.where(is_index_bold, 78.0, g)
    b = np.where(is_index_bold, 20.0, b)

    # 细微磁北子午线（IOF 浅青蓝竖线）
    rgb = np.stack([r, g, b], axis=-1).astype(np.uint8)
    img = Image.fromarray(rgb)
    draw = ImageDraw.Draw(img, "RGBA")

    meridian_step = 140
    for x in range(meridian_step, WIDTH, meridian_step):
        draw.line((x, 0, x, HEIGHT), fill=(36, 138, 178, 70), width=1)

    # 细微图框
    draw.rectangle((14, 14, WIDTH - 15, HEIGHT - 15), outline=(60, 74, 82, 160), width=2)

    # 成品图叠加 IOF 洋红色示范路线
    if spec.render_mode == "FINISHED_MAP":
        _draw_orienteering_course(draw, elev, spec.course_seed)

    # 右下角比例尺与指北针
    _draw_north_and_scale(draw, m_per_px, spec.contour_interval_m)

    # 左上角精致图签徽章
    font_title = load_font(FONT_BOLD_PATH, 28)
    font_sub = load_font(FONT_BOLD_PATH, 15)
    badge_w = 530
    draw.rounded_rectangle(
        (36, 32, 36 + badge_w, 108),
        radius=12,
        fill=(255, 255, 255, 234),
        outline=(152, 78, 20, 140) if spec.render_mode == "BASE_MAP" else (182, 30, 155, 160),
        width=2,
    )
    draw.text((54, 42), spec.title, font=font_title, fill=(24, 34, 44, 255))
    elev_txt = f"{spec.subtitle} · 海拔 {int(round(e_min))}–{int(round(e_max))}m"
    draw.text((54, 79), elev_txt, font=font_sub, fill=(84, 96, 108, 255))

    return img, e_min, e_max, m_per_px


def _draw_orienteering_course(draw: ImageDraw.ImageDraw, elev: np.ndarray, seed: int) -> None:
    rng = np.random.default_rng(seed)
    magenta = (186, 26, 152, 235)
    halo = (255, 255, 255, 175)
    font_num = load_font(FONT_BOLD_PATH, 24)

    # 规划 8 个分布均匀且避开边缘/图签的检查点
    waypoints = [
        (240 + int(rng.integers(-35, 35)), 740 + int(rng.integers(-40, 40))),  # Start
        (340 + int(rng.integers(-30, 30)), 520 + int(rng.integers(-45, 45))),  # 1
        (520 + int(rng.integers(-35, 35)), 310 + int(rng.integers(-35, 35))),  # 2
        (730 + int(rng.integers(-40, 40)), 220 + int(rng.integers(-30, 30))),  # 3
        (950 + int(rng.integers(-40, 40)), 340 + int(rng.integers(-40, 40))),  # 4
        (1120 + int(rng.integers(-35, 35)), 540 + int(rng.integers(-45, 45))),  # 5
        (930 + int(rng.integers(-45, 45)), 760 + int(rng.integers(-35, 35))),  # 6
        (650 + int(rng.integers(-45, 45)), 650 + int(rng.integers(-40, 40))),  # 7
        (420 + int(rng.integers(-35, 35)), 800 + int(rng.integers(-30, 30))),  # Finish
    ]
    _ = elev

    circle_r = 26
    # 先绘制连线（从圆边截断，不穿过圆心）
    for i in range(len(waypoints) - 1):
        x1, y1 = waypoints[i]
        x2, y2 = waypoints[i + 1]
        dx, dy = x2 - x1, y2 - y1
        dist = math.hypot(dx, dy)
        if dist < circle_r * 2 + 6:
            continue
        ux, uy = dx / dist, dy / dist
        pad1 = 28 if i == 0 else circle_r + 2
        pad2 = 30 if i + 1 == len(waypoints) - 1 else circle_r + 2
        sx, sy = x1 + ux * pad1, y1 + uy * pad1
        ex, ey = x2 - ux * pad2, y2 - uy * pad2
        draw.line((sx, sy, ex, ey), fill=halo, width=8)
        draw.line((sx, sy, ex, ey), fill=magenta, width=4)

    # 起点等边三角形
    sx, sy = waypoints[0]
    tri_r = 28
    angle0 = math.atan2(waypoints[1][1] - sy, waypoints[1][0] - sx)
    tri = [
        (sx + tri_r * math.cos(angle0 + k * 2 * math.pi / 3), sy + tri_r * math.sin(angle0 + k * 2 * math.pi / 3))
        for k in range(3)
    ]
    draw.polygon(tri, outline=halo, width=7)
    draw.polygon(tri, outline=magenta, width=4)

    # 中间检查点圆圈 + 编号
    for idx in range(1, len(waypoints) - 1):
        cx, cy = waypoints[idx]
        draw.ellipse((cx - circle_r, cy - circle_r, cx + circle_r, cy + circle_r), outline=halo, width=7)
        draw.ellipse((cx - circle_r, cy - circle_r, cx + circle_r, cy + circle_r), outline=magenta, width=4)
        # 中心小点
        draw.ellipse((cx - 3, cy - 3, cx + 3, cy + 3), fill=magenta)
        lx, ly = cx + circle_r + 7, cy - 22
        draw.text((lx + 1, ly + 1), str(idx), font=font_num, fill=halo)
        draw.text((lx, ly), str(idx), font=font_num, fill=magenta)

    # 终点双圆圈
    fx, fy = waypoints[-1]
    for rr in (29, 20):
        draw.ellipse((fx - rr, fy - rr, fx + rr, fy + rr), outline=halo, width=6)
        draw.ellipse((fx - rr, fy - rr, fx + rr, fy + rr), outline=magenta, width=4)


def _draw_north_and_scale(draw: ImageDraw.ImageDraw, m_per_px: float, contour_interval_m: float) -> None:
    font_sm = load_font(FONT_BOLD_PATH, 14)
    bx1, by1, bx2, by2 = WIDTH - 310, HEIGHT - 96, WIDTH - 34, HEIGHT - 32
    draw.rounded_rectangle((bx1, by1, bx2, by2), radius=10, fill=(255, 255, 255, 232), outline=(60, 74, 82, 120), width=1)

    # 比例尺条（取接近 120px 的整数百米）
    raw_m = m_per_px * 125.0
    nice_m = 500 if raw_m >= 400 else 400 if raw_m >= 300 else 250 if raw_m >= 200 else 200 if raw_m >= 150 else 100
    bar_px = max(70, min(145, int(round(nice_m / m_per_px))))
    sx, sy = bx1 + 18, by2 - 20
    draw.rectangle((sx, sy - 6, sx + bar_px, sy), fill=(255, 255, 255, 255), outline=(30, 41, 59, 230), width=1)
    draw.rectangle((sx, sy - 6, sx + bar_px // 2, sy), fill=(30, 41, 59, 230))
    draw.text((sx, by1 + 11), f"0       {nice_m} m · 等高距 {int(contour_interval_m)} m", font=font_sm, fill=(30, 41, 59, 235))

    # 磁北箭头（独立右侧区域，避免文字重叠）
    nx, ny = bx2 - 26, by1 + 36
    draw.line((nx, ny + 18, nx, ny - 14), fill=(22, 118, 158, 240), width=3)
    draw.polygon([(nx, ny - 21), (nx - 6, ny - 9), (nx + 6, ny - 9)], fill=(22, 118, 158, 240))
    draw.text((nx - 5, ny + 2), "N", font=font_sm, fill=(22, 118, 158, 240))


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    for spec in SPECS:
        img, e_min, e_max, m_per_px = render_map(spec)
        out_path = OUT_DIR / spec.filename
        img.save(out_path, format="PNG", optimize=True)
        size_kb = out_path.stat().st_size / 1024.0
        print(
            f"[OK] {spec.filename:30s} | {spec.render_mode:12s} | "
            f"elev {e_min:5.0f}-{e_max:5.0f}m | {m_per_px:4.2f} m/px | {size_kb:6.1f} KB"
        )


if __name__ == "__main__":
    main()
