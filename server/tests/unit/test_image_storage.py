"""IMG-2: base picture sniffing, EXIF normalisation, limits and object keys.

Everything runs in memory with synthetic pictures, so no fixture files and no
network access are involved.
"""

from __future__ import annotations

import hashlib
from io import BytesIO

import pytest
from PIL import Image

from app.services.storage import (
    BaseImageDecodeError,
    BaseImagePixelLimitExceeded,
    BaseImageTooLarge,
    InvalidObjectKeyError,
    LocalDiskStorage,
    UnsupportedImageFormat,
    base_image_object_key,
    normalize_base_image,
    sniff_image_mime,
    validate_object_key,
)

PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
JPEG_SIGNATURE = b"\xff\xd8\xff"


def _png(size: tuple[int, int] = (40, 30), *, mode: str = "RGB") -> bytes:
    buffer = BytesIO()
    Image.new(mode, size, (12, 34, 56, 255) if mode == "RGBA" else (12, 34, 56)).save(
        buffer, format="PNG"
    )
    return buffer.getvalue()


def _jpeg(size: tuple[int, int] = (40, 30), *, orientation: int | None = None) -> bytes:
    image = Image.new("RGB", size, (200, 30, 40))
    buffer = BytesIO()
    kwargs: dict[str, object] = {"format": "JPEG", "quality": 90}
    if orientation is not None:
        exif = image.getexif()
        exif[0x0112] = orientation
        kwargs["exif"] = exif.tobytes()
    image.save(buffer, **kwargs)
    return buffer.getvalue()


def test_sniff_uses_magic_bytes_never_the_file_name() -> None:
    assert sniff_image_mime(_png()) == "image/png"
    assert sniff_image_mime(_jpeg()) == "image/jpeg"
    with pytest.raises(UnsupportedImageFormat):
        sniff_image_mime(b"GIF89a" + b"\x00" * 16)
    with pytest.raises(UnsupportedImageFormat):
        sniff_image_mime(b"%PDF-1.7\n")


def test_png_is_accepted_and_reencoded_with_stable_digest() -> None:
    first = normalize_base_image(_png())
    second = normalize_base_image(_png())
    assert first.mime_type == "image/png"
    assert (first.width_px, first.height_px) == (40, 30)
    assert first.exif_orientation == 1
    assert first.data.startswith(PNG_SIGNATURE)
    assert first.sha256 == hashlib.sha256(first.data).hexdigest()
    # Same input must normalise to byte-identical output for content addressing.
    assert first.sha256 == second.sha256


def test_png_with_alpha_keeps_transparency() -> None:
    normalized = normalize_base_image(_png(mode="RGBA"))
    with Image.open(BytesIO(normalized.data)) as image:
        assert image.mode == "RGBA"


def test_jpeg_exif_orientation_is_applied_and_recorded() -> None:
    normalized = normalize_base_image(_jpeg((40, 30), orientation=6))
    assert normalized.mime_type == "image/jpeg"
    assert normalized.data.startswith(JPEG_SIGNATURE)
    # Orientation 6 rotates 90 degrees clockwise: the stored pixels are upright.
    assert (normalized.width_px, normalized.height_px) == (30, 40)
    assert normalized.exif_orientation == 6
    with Image.open(BytesIO(normalized.data)) as image:
        assert image.size == (30, 40)
        assert image.getexif().get(0x0112) in (None, 1)


def test_invalid_exif_orientation_falls_back_to_upright() -> None:
    normalized = normalize_base_image(_jpeg((20, 10), orientation=9))
    assert normalized.exif_orientation == 1
    assert (normalized.width_px, normalized.height_px) == (20, 10)


def test_non_jpg_png_payloads_are_rejected() -> None:
    buffer = BytesIO()
    Image.new("RGB", (8, 8), (0, 0, 0)).save(buffer, format="GIF")
    with pytest.raises(UnsupportedImageFormat):
        normalize_base_image(buffer.getvalue())
    with pytest.raises(UnsupportedImageFormat):
        normalize_base_image(b"")


def test_size_and_pixel_limits_are_enforced_before_decoding() -> None:
    payload = _png((20, 20))
    with pytest.raises(BaseImageTooLarge):
        normalize_base_image(payload, max_bytes=len(payload) - 1)
    with pytest.raises(BaseImagePixelLimitExceeded):
        normalize_base_image(payload, max_pixels=100)


def test_truncated_png_reports_a_decode_error() -> None:
    with pytest.raises(BaseImageDecodeError):
        normalize_base_image(PNG_SIGNATURE + b"\x00" * 12)


def test_base_image_object_key_is_content_addressed_and_safe() -> None:
    digest = hashlib.sha256(b"payload").hexdigest()
    key = base_image_object_key(7, digest, "image/png")
    assert key == f"media/events/7/base-image/{digest[:16]}.png"
    assert validate_object_key(key) == key
    assert base_image_object_key(7, digest, "image/jpeg").endswith(".jpg")

    with pytest.raises(InvalidObjectKeyError):
        base_image_object_key(0, digest, "image/png")
    with pytest.raises(InvalidObjectKeyError):
        base_image_object_key(7, "not-a-digest", "image/png")
    with pytest.raises(InvalidObjectKeyError):
        base_image_object_key(7, digest, "application/pdf")


def test_normalised_picture_roundtrips_through_local_storage(storage: LocalDiskStorage) -> None:
    normalized = normalize_base_image(_png((16, 16)))
    key = base_image_object_key(3, normalized.sha256, normalized.mime_type)
    committed, sha256 = storage.put_bytes_atomic(key, normalized.data, overwrite=False)
    assert committed == key
    assert sha256 == normalized.sha256
    assert storage.read_bytes(key) == normalized.data
    # Content addressing keeps retries non-overwriting and idempotent.
    with pytest.raises(FileExistsError):
        storage.put_bytes_atomic(key, normalized.data, overwrite=False)
