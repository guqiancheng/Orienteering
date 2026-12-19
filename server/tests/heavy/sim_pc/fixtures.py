"""Deterministic input fixtures for SIM-PC (CSV rows, camera photos, QR video).

Fixtures only prepare inputs handed to the real UI / public API; they never read
product state, stored results or databases.
"""
from __future__ import annotations

import hashlib
import json
import os
import sys
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(os.environ["SIM_DIR"]) if os.environ.get("SIM_DIR") else Path.cwd()
sys.path.insert(0, os.getcwd())


def photos(labels: tuple[str, ...] = ("A7", "T4")) -> None:
    """Render readable control-code photos and one blurred original."""
    names = []
    for label in (*labels, "blur"):
        image = Image.new("RGB", (480, 360), "white")
        draw = ImageDraw.Draw(image)
        draw.polygon([(40, 40), (440, 320), (40, 320)], fill="orange")
        if label != "blur":
            draw.text((190, 70), label, fill="black", font_size=64)
        image.save(ROOT / f"{label}.jpg", quality=92)
        names.append(f"{label}.jpg")
    print(json.dumps({"photos": names}))


def csv_import() -> None:
    """Excel-style UTF-8 BOM CSV: spaces, duplicate, bad PIN, empty group."""
    rows = [
        "member_code,name,group_name,pin",
        " S01001 , 陈晨 , A组 , 2468 ",
        "S01002,林晓 ,B组,2468",
        "S01003,坏口令,C组,12",
        "S01001,重复队员,A组,2468",
        "S01004,无组散员,,2468",
    ]
    (ROOT / "s01-import.csv").write_bytes(("\ufeff" + "\n".join(rows) + "\n").encode("utf-8"))
    print(json.dumps({"file": "s01-import.csv", "rows": len(rows) - 1}))


def qr_video(source: str, destination: str) -> None:
    """Turn the actual join QR PNG into a looping Y4M for the virtual camera."""
    from app.services.qr import QR_BOX_SIZE

    width, height = 640, 480
    with Image.open(ROOT / source) as image:
        qr_image = image.convert("L")
    chroma = bytes([128]) * (width * height // 2)
    with (ROOT / destination).open("wb") as stream:
        stream.write(b"YUV4MPEG2 W640 H480 F15:1 Ip A1:1 C420jpeg\n")
        for pixels_per_module, degrees in (
            (7, 0), (7, 90), (7, 180), (7, 270),
            (10, 0), (10, 90), (10, 180), (10, 270),
        ):
            size = qr_image.width // QR_BOX_SIZE * pixels_per_module
            symbol = qr_image.rotate(degrees).resize((size, size), Image.Resampling.NEAREST)
            frame = Image.new("L", (width, height), 255)
            frame.paste(symbol, ((width - size) // 2, (height - size) // 2))
            stream.write((b"FRAME\n" + frame.tobytes() + chroma) * 15)
    digest = hashlib.sha256((ROOT / destination).read_bytes()).hexdigest()
    print(json.dumps({"video": destination, "sha256": digest}))


def main() -> None:
    argv = sys.argv[1:]
    command = argv[0]
    if command == "photo":
        photos(tuple(argv[1:]) or ("A7", "T4"))
    elif command == "csv":
        csv_import()
    elif command == "qr":
        qr_video(argv[1], argv[2])
    else:
        raise SystemExit(f"unknown fixture: {command}")


if __name__ == "__main__":
    main()
