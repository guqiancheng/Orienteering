"""Lightweight self-checks for the PC simulation tooling (no browser, no server)."""

from __future__ import annotations

import hashlib
from pathlib import Path

import pytest
from PIL import Image, ImageDraw

from tests.heavy.sim_pc import coordinator, evidence, fixtures


def _chart_png(path: Path, width: int, height: int, offset: int) -> None:
    image = Image.new("RGB", (width, height), "white")
    draw = ImageDraw.Draw(image)
    for index in range(0, width, 40):
        draw.rectangle([index, 0, index + 20, height], fill=(offset, 90, 160))
        draw.rectangle([0, index + offset, width, index + offset + 12], fill=(210, 30, 40))
    image.save(path)


def test_coordinator_rejects_bad_selection(tmp_path: Path) -> None:
    with pytest.raises(ValueError):
        coordinator.main(tmp_path / "bad", ["S07"])
    with pytest.raises(ValueError):
        coordinator.main(tmp_path / "dup", ["S01", "S01"])


def test_downloads_accepts_valid_bundle_and_rejects_tampering(tmp_path: Path) -> None:
    rows = [
        "run_id,player_name,entry_mode,effective_duration_ms",
        "1,张明,MEMBER,180000",
        "2,李华,MEMBER,180000",
        "3,'+小林,LIGHTWEIGHT,180000",
        '4,"王""强,甲",LIGHTWEIGHT,180000',
    ]
    (tmp_path / "results.csv").write_bytes(("\ufeff" + "\n".join(rows) + "\n").encode("utf-8"))
    _chart_png(tmp_path / "plain.png", 1080, 520, 40)
    _chart_png(tmp_path / "heat.png", 1080, 900, 70)
    evidence.downloads(tmp_path)

    (tmp_path / "results.csv").write_bytes(
        ("\ufeff" + "\n".join(rows).replace("180000", "180001") + "\n").encode("utf-8")
    )
    with pytest.raises(AssertionError):
        evidence.downloads(tmp_path)


def test_png_verifier_matches_decoded_pixels_and_digest(tmp_path: Path) -> None:
    source = Image.new("RGB", (960, 640), (12, 190, 60))
    ImageDraw.Draw(source).rectangle([10, 10, 200, 90], fill=(5, 6, 7))
    source.save(tmp_path / "source.png")
    source.save(tmp_path / "saved.png")
    digest = hashlib.sha256((tmp_path / "saved.png").read_bytes()).hexdigest()
    result = evidence.png(tmp_path, ["source.png", "saved.png", digest])
    assert result is None  # evidence.png prints JSON from the CLI layer

    mutated = source.copy()
    mutated.putpixel((500, 300), (0, 0, 0))
    mutated.save(tmp_path / "saved.png")
    with pytest.raises(AssertionError):
        evidence.png(tmp_path, ["source.png", "saved.png", digest])
    with pytest.raises(AssertionError):
        evidence.png(tmp_path, ["source.png", "saved.png", "0" * 64])


def test_csv_and_photo_fixtures_are_deterministic(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(fixtures, "ROOT", tmp_path)
    fixtures.csv_import()
    raw = (tmp_path / "s01-import.csv").read_bytes()
    assert raw.startswith(b"\xef\xbb\xbf")
    lines = raw.decode("utf-8-sig").strip().splitlines()
    assert lines[0] == "member_code,name,group_name,pin"
    assert len(lines) == 6
    assert lines[1] == " S01001 , 陈晨 , A组 , 2468 "
    assert lines[3].endswith(",12")

    fixtures.photos(("E9", "K2"))
    for name in ("E9.jpg", "K2.jpg", "blur.jpg"):
        assert (tmp_path / name).stat().st_size > 2_000
