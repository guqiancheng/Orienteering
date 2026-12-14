"""Test the OCR adapter with images and fabricated RapidOCR detections."""

from __future__ import annotations

import json
import sys
import threading
import time
from pathlib import Path
from types import ModuleType

import numpy as np
import pytest
from PIL import Image, UnidentifiedImageError

from app.domain.codes import ALL_CODES
from app.services import ocr


@pytest.fixture
def photo(tmp_path: Path) -> Path:
    path = tmp_path / "card.png"
    pixels = np.arange(18, dtype=np.uint8).reshape(2, 3, 3)
    Image.fromarray(pixels).save(path)
    return path


@pytest.mark.parametrize(
    ("text", "expected", "match"),
    [
        ("【ａ－７】", "a7", "A7"),
        ("GYM ROOM 402 / 7y", "7Y", "7Y"),
        ("No.4 3D", "3D", "3D"),
        ("Ｎｏ． ４３ｄ", "3D", "3D"),
        ("NO43D", "3D", "3D"),
        ("No.3A7", "A7", "A7"),
        ("NO.123D", "3D", "3D"),
        ("NO.12A7", "A7", "A7"),
        ("NO.123A7", "A7", None),
        ("NO.1234Y7", "Y7", None),
        ("NO.4-3D", "3D", "3D"),
        ("No.7Y", "7Y", None),
        ("No . 7Y", "7Y", None),
        ("Y7", "7Y", None),
        ("A7X", "A7", None),
        ("XA7", "A7", None),
        ("NO.43DX", "3D", None),
        ("NO.4 EXIT", "3D", None),
        ("3K", "A7", None),
        ("37", "3D", None),
        ("A中7", "A7", None),
        ("A", "A7", None),
    ],
)
def test_recognize_matches_normalized_codes_and_rejects_distractors(photo, text, expected, match):
    def fake_engine(_image):
        return [[[], text, 0.9]], None

    result = ocr.recognize_control_code(photo, expected, engine=fake_engine)

    assert result.ocr_code == match
    assert result.ocr_pass is (match is not None)
    assert result.ocr_raw[0]["items"] == [{"text": text, "score": 0.9}]


@pytest.mark.parametrize("code", ALL_CODES)
def test_all_control_codes_match_from_glued_labels(photo, code):
    def fake_engine(_image):
        return [[[], f"NO.12{code}", 0.9]], None

    assert ocr.recognize_control_code(photo, code, engine=fake_engine).ocr_code == code


@pytest.mark.parametrize("expected", ["O7", "A8", "37", "A7X"])
def test_invalid_expected_code_is_rejected_before_inference(photo, expected):
    def fake_engine(_image):
        pytest.fail("Invalid expected code should skip inference")

    with pytest.raises(ValueError, match="Invalid expected control code"):
        ocr.recognize_control_code(photo, expected, engine=fake_engine)


@pytest.mark.parametrize("hit_index", [0, 1, 2, 3, None])
def test_rotation_order_and_confidence_boundary(photo, hit_index):
    with Image.open(photo) as original:
        expected_bgr = np.asarray(original)[:, :, ::-1]
    candidates = iter(np.rot90(expected_bgr, turns) for turns in (0, 1, 3, 2))
    calls = 0

    def fake_engine(image):
        nonlocal calls
        np.testing.assert_array_equal(image, next(candidates))
        assert image.flags.c_contiguous
        index = calls
        calls += 1
        if index == hit_index:
            return [[[], "NO.3A7", np.float32(0.50)]], None
        if index == 1:
            return None, None
        return [
            [[], "NO.3A7", 0.49999],
            [[], "A", 0.9],
            [[], "7", 0.9],
            [[], "7A", 0.99],
        ], None

    result = ocr.recognize_control_code(photo, "A7", engine=fake_engine)

    count = 4 if hit_index is None else hit_index + 1
    assert calls == count
    assert [entry["angle"] for entry in result.ocr_raw] == [0, 90, 270, 180][:count]
    assert json.loads(json.dumps(result.ocr_raw, allow_nan=False)) == result.ocr_raw
    if hit_index is None:
        assert result.ocr_code is None
        assert not result.ocr_pass
        assert result.ocr_raw[1]["items"] == []
        assert result.ocr_raw[0]["items"][0] == {"text": "NO.3A7", "score": 0.49999}
    else:
        assert result.ocr_code == "A7"
        assert result.ocr_pass
        assert result.ocr_raw[-1]["items"] == [{"text": "NO.3A7", "score": 0.5}]


def test_exif_orientation_resize_and_color_conversion(tmp_path):
    path = tmp_path / "phone.png"
    with Image.new("RGB", (800, 1600), (255, 0, 0)) as original:
        original.paste((0, 255, 0), (0, 0, 800, 800))
        exif = original.getexif()
        exif[274] = 6  # Rotate 90 degrees clockwise on display.
        original.save(path, exif=exif)

    def fake_engine(image):
        assert image.shape == (640, 1280, 3)
        assert image.dtype == np.uint8
        assert image[320, 100].tolist() == [0, 0, 255]
        assert image[320, 1000].tolist() == [0, 255, 0]
        return [[[], "A7", 0.8]], None

    result = ocr.recognize_control_code(path, "A7", engine=fake_engine)
    assert result.ocr_pass
    assert len(result.ocr_raw) == 1


def test_default_engine_is_loaded_once_and_recovers_after_initialization_failure(photo, monkeypatch):
    fake_module = ModuleType("rapidocr_onnxruntime")
    initializations = 0

    def fake_rapidocr(*, text_score):
        nonlocal initializations
        initializations += 1
        assert text_score == 0.0
        if initializations == 1:
            raise RuntimeError("model setup failed")
        return lambda _image: ([[[], "A7", 0.8]], None)

    fake_module.RapidOCR = fake_rapidocr
    monkeypatch.setitem(sys.modules, "rapidocr_onnxruntime", fake_module)
    monkeypatch.setattr(ocr, "_engine", None)

    with pytest.raises(RuntimeError, match="model setup failed"):
        ocr.recognize_control_code(photo, "A7")
    assert ocr.recognize_control_code(photo, "A7").ocr_pass
    assert ocr.recognize_control_code(photo, "A7").ocr_pass
    assert initializations == 2


def test_concurrent_inference_loads_engine_once_and_never_overlaps(monkeypatch):
    barrier = threading.Barrier(4)
    state = {"loads": 0, "active": 0, "peak": 0}

    def fake_infer(_image):
        state["active"] += 1
        state["peak"] = max(state["peak"], state["active"])
        time.sleep(0.02)
        state["active"] -= 1
        return [[[], "A7", 0.8]], None

    def fake_rapidocr(*, text_score):
        assert text_score == 0.0
        state["loads"] += 1
        return fake_infer

    fake_module = ModuleType("rapidocr_onnxruntime")
    fake_module.RapidOCR = fake_rapidocr
    monkeypatch.setitem(sys.modules, "rapidocr_onnxruntime", fake_module)
    monkeypatch.setattr(ocr, "_engine", None)

    results: list[object] = []
    errors: list[BaseException] = []

    def worker():
        barrier.wait(timeout=5)
        try:
            results.append(ocr._infer(np.zeros((2, 2, 3), dtype=np.uint8)))
        except BaseException as exc:  # surfaced through the assertion below
            errors.append(exc)

    threads = [threading.Thread(target=worker) for _ in range(4)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=10)

    assert errors == []
    assert [rows for rows, _ in results] == [[[[], "A7", 0.8]]] * 4
    assert state["loads"] == 1
    assert state["peak"] == 1


def test_execution_failures_propagate(photo):
    def failing_engine(_image):
        raise RuntimeError("inference failed")

    with pytest.raises(RuntimeError, match="inference failed"):
        ocr.recognize_control_code(photo, "A7", engine=failing_engine)

    photo.write_bytes(b"not a picture")
    with pytest.raises(UnidentifiedImageError):
        ocr.recognize_control_code(photo, "A7", engine=failing_engine)


@pytest.mark.parametrize("score", [-0.1, 1.1, float("nan")])
def test_invalid_confidence_is_rejected(photo, score):
    def fake_engine(_image):
        return [[[], "A7", score]], None

    with pytest.raises(ValueError, match="Invalid OCR confidence"):
        ocr.recognize_control_code(photo, "A7", engine=fake_engine)
