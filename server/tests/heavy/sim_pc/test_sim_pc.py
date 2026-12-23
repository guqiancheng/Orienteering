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


CSV_ROWS = [
    "run_id,player_name,entry_mode,effective_duration_ms",
    "1,张明,MEMBER,180000",
    "2,李华,MEMBER,180000",
    "3,'+小林,LIGHTWEIGHT,180000",
    '4,"王""强,甲",LIGHTWEIGHT,180000',
]


def _write_csv(root: Path, rows: list[str] | None = None) -> None:
    (root / "results.csv").write_bytes(("\ufeff" + "\n".join(rows or CSV_ROWS) + "\n").encode("utf-8"))


def _heat_banner(path: Path, width: int, height: int, offset: int, *, cells: bool = True) -> None:
    _chart_png(path, width, height, offset)
    with Image.open(path) as image:
        draw = ImageDraw.Draw(image)
        # Independent fixture matching the current 360px card and 24px inset.
        draw.rounded_rectangle((40, 900, 1040, 1260), radius=20,
                               fill=(16, 24, 40), outline=(38, 52, 78), width=2)
        if cells:
            draw.rectangle((184, 984, 896, 1176), fill=(166, 38, 170))
        image.save(path)


def test_downloads_accepts_valid_bundle_and_rejects_tampering(tmp_path: Path) -> None:
    _write_csv(tmp_path)
    _chart_png(tmp_path / "plain.png", 1080, 1800, 40)
    _heat_banner(tmp_path / "heat.png", 1080, 2280, 70)
    evidence.downloads(tmp_path)

    _write_csv(tmp_path, [row.replace("180000", "180001") for row in CSV_ROWS])
    with pytest.raises(AssertionError) as failure:
        evidence.downloads(tmp_path)
    assert 'row["effective_duration_ms"] == "180000"' in str(failure.traceback[-1].statement)


def test_downloads_requires_heat_cells_only_in_heat_poster(tmp_path: Path) -> None:
    _write_csv(tmp_path)
    _chart_png(tmp_path / "plain.png", 1080, 1800, 40)
    _heat_banner(tmp_path / "heat.png", 1080, 2280, 70)
    evidence.downloads(tmp_path)

    # Heat poster without any heat cell in the card band is rejected.
    _heat_banner(tmp_path / "heat.png", 1080, 2280, 70, cells=False)
    with pytest.raises(AssertionError, match="expected one heat card, found 0"):
        evidence.downloads(tmp_path)

    # Plain poster carrying heat cells must not pass either.
    _heat_banner(tmp_path / "heat.png", 1080, 2280, 70)
    _heat_banner(tmp_path / "plain.png", 1080, 1800, 40)
    with pytest.raises(AssertionError, match="plain poster must not draw heat cells"):
        evidence.downloads(tmp_path)


def test_evidence_summary_drops_sensitive_fields() -> None:
    scrubbed = coordinator._scrub({
        "scenario": "S03",
        "assertion_ids": ["M12", "M13"],
        "details": {
            "event": 3, "takeover_code": "123456", "takeover_code_length": 6,
            "takeover_code_issued": True, "join_code": "ABC123",
            "pin": "2468", "admin_pin": "2468", "run_token": "t", "app_secret_key": "s",
            "password_hash": "h",
        },
    })
    details = scrubbed["details"]
    for key in ("takeover_code", "pin", "admin_pin", "run_token", "app_secret_key", "password_hash"):
        assert key not in details
    assert details["takeover_code_length"] == 6 and details["takeover_code_issued"] is True
    assert details["join_code"] == "ABC123" and details["event"] == 3
    assert scrubbed["assertion_ids"] == ["M12", "M13"]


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
