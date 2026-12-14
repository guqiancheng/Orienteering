"""Stable object key helpers and atomic local-disk file storage interface.

M2-2 (map/card artifacts) and M3-1 (player attempt photos) both use this
interface so P2 can migrate to external object storage without changing
callers or database object keys.
"""

from __future__ import annotations

import errno
import hashlib
import os
import re
import sys
import time
import uuid
from collections.abc import AsyncIterable, Iterable
from dataclasses import dataclass
from io import BytesIO
from pathlib import Path
from typing import BinaryIO, Protocol, runtime_checkable

from PIL import Image, ImageOps, UnidentifiedImageError
from pydantic import TypeAdapter, ValidationError

from app.schemas import AttemptId

ALLOWED_KEY_PREFIXES: tuple[str, ...] = ("media/", "artifacts/")
_SAFE_SEGMENT_RE = re.compile(r"^[A-Za-z0-9._-]+$")
_SAFE_EXT_RE = re.compile(r"^[a-z0-9]{1,8}$")
_ATTEMPT_ID_ADAPTER = TypeAdapter(AttemptId)
_WINDOWS_DEVICE_STEM_RE = re.compile(r"(?:con|prn|aux|nul|com[1-9]|lpt[1-9])")

ARTIFACT_FILENAMES: frozenset[str] = frozenset(
    {
        "map_player.png",
        "map_player.pdf",
        "map_staff.png",
        "map_staff.pdf",
        "cards.pdf",
        "join_qr.png",
    }
)


class InvalidObjectKeyError(ValueError):
    """Raised when an object key violates stability or path-safety rules."""


@dataclass(frozen=True)
class StagedFile:
    """Represents a temporary file written prior to atomic commit."""

    temp_path: Path
    size_bytes: int
    sha256: str


def validate_object_key(key: str) -> str:
    """Validate and normalize a stable POSIX object key under media/ or artifacts/."""
    if not isinstance(key, str) or not key:
        raise InvalidObjectKeyError("Object key must be a non-empty string")
    if "\\" in key or "\x00" in key or key.startswith("/"):
        raise InvalidObjectKeyError(f"Unsafe object key: {key!r}")
    if not any(key.startswith(prefix) for prefix in ALLOWED_KEY_PREFIXES):
        raise InvalidObjectKeyError(
            f"Object key must start with one of {ALLOWED_KEY_PREFIXES}: {key!r}"
        )

    parts = key.split("/")
    if len(parts) < 2:
        raise InvalidObjectKeyError(f"Object key must contain a filename segment: {key!r}")
    for segment in parts:
        if not segment or segment in {".", ".."} or not _SAFE_SEGMENT_RE.fullmatch(segment):
            raise InvalidObjectKeyError(f"Invalid segment {segment!r} in object key {key!r}")
    return "/".join(parts)


def _validate_positive_id(value: int, name: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        raise InvalidObjectKeyError(f"{name} must be a positive integer, got {value!r}")
    return value


def _validate_token_segment(value: str, name: str) -> str:
    cleaned = value.strip()
    if not cleaned or cleaned in {".", ".."} or not _SAFE_SEGMENT_RE.fullmatch(cleaned):
        raise InvalidObjectKeyError(f"Invalid {name}: {value!r}")
    return cleaned


def artifact_object_key(
    event_id: int,
    course_revision: int,
    render_id: str,
    filename: str,
) -> str:
    """Build a versioned, non-overwriting object key for rendered map/card artifacts."""
    eid = _validate_positive_id(event_id, "event_id")
    rev = _validate_positive_id(course_revision, "course_revision")
    rid = _validate_token_segment(render_id, "render_id")
    if filename not in ARTIFACT_FILENAMES:
        raise InvalidObjectKeyError(f"Unsupported artifact filename: {filename!r}")
    return validate_object_key(f"artifacts/events/{eid}/rev-{rev}/{rid}/{filename}")


def join_qr_object_key(event_id: int, join_code: str) -> str:
    """Build a stable object key for a published event's join QR PNG."""
    eid = _validate_positive_id(event_id, "event_id")
    code = _validate_token_segment(join_code.upper(), "join_code")
    return validate_object_key(f"artifacts/events/{eid}/publish/{code}/join_qr.png")


def attempt_photo_object_key(
    event_id: int,
    run_id: int,
    client_attempt_id: str,
    ext: str = "jpg",
) -> str:
    """Build a stable object key for a player's punch attempt photo."""
    eid = _validate_positive_id(event_id, "event_id")
    rid = _validate_positive_id(run_id, "run_id")
    try:
        aid = _ATTEMPT_ID_ADAPTER.validate_python(client_attempt_id)
    except ValidationError as exc:
        raise InvalidObjectKeyError(f"Invalid client_attempt_id: {client_attempt_id!r}") from exc

    # These stems are device names on Windows even with an extension. A leading
    # underscore is outside the ID grammar, so the escape cannot alias another ID.
    if _WINDOWS_DEVICE_STEM_RE.fullmatch(aid.partition(".")[0]):
        aid = f"_{aid}"
    normalized_ext = ext.lower().lstrip(".")
    if not _SAFE_EXT_RE.fullmatch(normalized_ext):
        raise InvalidObjectKeyError(f"Invalid file extension: {ext!r}")
    return validate_object_key(
        f"media/events/{eid}/runs/{rid}/attempts/{aid}.{normalized_ext}"
    )


# ---------------------------------------------------------------------------
# IMAGE-mode base picture: real-format sniffing, EXIF normalisation, limits
# ---------------------------------------------------------------------------

BASE_IMAGE_MIME_PNG = "image/png"
BASE_IMAGE_MIME_JPEG = "image/jpeg"
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
JPEG_SIGNATURE = b"\xff\xd8\xff"

#: First release accepts JPG/PNG only (no PDF upload, zero new PDF dependency).
BASE_IMAGE_MIME_TYPES: tuple[str, ...] = (BASE_IMAGE_MIME_JPEG, BASE_IMAGE_MIME_PNG)
#: Upload size cap before decoding; keeps a single request bounded.
MAX_BASE_IMAGE_BYTES = 20 * 1024 * 1024
#: Decoded pixel cap; rejects decompression bombs before Pillow allocates them.
MAX_BASE_IMAGE_PIXELS = 24_000_000
BASE_IMAGE_JPEG_QUALITY = 92
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_EXIF_ORIENTATION_TAG = 0x0112


class BaseImageError(ValueError):
    """Base picture rejected by format, size, pixel or decoding checks."""


class UnsupportedImageFormat(BaseImageError):
    """The payload is not a real JPG/PNG stream."""


class BaseImageTooLarge(BaseImageError):
    """The upload exceeds :data:`MAX_BASE_IMAGE_BYTES`."""


class BaseImagePixelLimitExceeded(BaseImageError):
    """The decoded picture exceeds :data:`MAX_BASE_IMAGE_PIXELS`."""


class BaseImageDecodeError(BaseImageError):
    """The header looks right, but Pillow cannot decode a usable picture."""


@dataclass(frozen=True)
class NormalizedImage:
    """A base picture normalised to upright pixels with stable bytes."""

    data: bytes
    mime_type: str
    width_px: int
    height_px: int
    exif_orientation: int
    sha256: str

    @property
    def extension(self) -> str:
        return "png" if self.mime_type == BASE_IMAGE_MIME_PNG else "jpg"


def sniff_image_mime(data: bytes) -> str:
    """Return the real image MIME type from magic bytes, never the file name."""

    if not isinstance(data, (bytes, bytearray)):
        raise UnsupportedImageFormat("Image payload must be bytes")
    if data.startswith(PNG_SIGNATURE):
        return BASE_IMAGE_MIME_PNG
    if data.startswith(JPEG_SIGNATURE):
        return BASE_IMAGE_MIME_JPEG
    raise UnsupportedImageFormat("Only JPG and PNG pictures are supported")


def base_image_object_key(event_id: int, content_sha256: str, mime_type: str) -> str:
    """Content-addressed key of an event's normalised base picture."""

    eid = _validate_positive_id(event_id, "event_id")
    if not isinstance(content_sha256, str) or not _SHA256_RE.fullmatch(content_sha256):
        raise InvalidObjectKeyError(f"Invalid content sha256: {content_sha256!r}")
    if mime_type not in BASE_IMAGE_MIME_TYPES:
        raise InvalidObjectKeyError(f"Unsupported base image MIME type: {mime_type!r}")
    ext = "png" if mime_type == BASE_IMAGE_MIME_PNG else "jpg"
    return validate_object_key(f"media/events/{eid}/base-image/{content_sha256[:16]}.{ext}")


def _read_exif_orientation(image: Image.Image) -> int:
    try:
        raw = image.getexif().get(_EXIF_ORIENTATION_TAG, 1)
    except Exception:  # malformed EXIF must not fail an otherwise valid picture
        return 1
    if isinstance(raw, bool) or not isinstance(raw, int) or not 1 <= raw <= 8:
        return 1
    return raw


def _encode_normalized(image: Image.Image, mime_type: str) -> bytes:
    buffer = BytesIO()
    if mime_type == BASE_IMAGE_MIME_PNG:
        if image.mode not in {"RGB", "RGBA"}:
            has_alpha = "A" in image.getbands() or "transparency" in image.info
            image = image.convert("RGBA" if has_alpha else "RGB")
        image.save(buffer, format="PNG")
    else:
        image.convert("RGB").save(buffer, format="JPEG", quality=BASE_IMAGE_JPEG_QUALITY)
    return buffer.getvalue()


def normalize_base_image(
    data: bytes,
    *,
    max_bytes: int = MAX_BASE_IMAGE_BYTES,
    max_pixels: int = MAX_BASE_IMAGE_PIXELS,
) -> NormalizedImage:
    """Validate a JPG/PNG upload and return bytes with EXIF orientation applied.

    The declared content type and file name are ignored: the real container is
    sniffed from magic bytes and cross-checked with Pillow. The returned
    ``width_px``/``height_px`` describe the **normalised** pixels, which is the
    coordinate space ``checkpoints.image_x/image_y`` refer to.
    """

    if not isinstance(data, (bytes, bytearray)):
        raise UnsupportedImageFormat("Image payload must be bytes")
    payload = bytes(data)
    if not payload:
        raise UnsupportedImageFormat("Image payload is empty")
    if len(payload) > max_bytes:
        raise BaseImageTooLarge(
            f"Image is {len(payload)} bytes; the limit is {max_bytes} bytes"
        )
    mime_type = sniff_image_mime(payload)

    try:
        with Image.open(BytesIO(payload)) as probe:
            detected = (probe.format or "").upper()
            expected = {"PNG"} if mime_type == BASE_IMAGE_MIME_PNG else {"JPEG", "MPO"}
            if detected not in expected:
                raise BaseImageDecodeError(
                    f"Declared {mime_type} payload decoded as {detected or 'unknown'}"
                )
            width, height = probe.size
            if width <= 0 or height <= 0:
                raise BaseImageDecodeError("Image has no usable pixel size")
            if width * height > max_pixels:
                raise BaseImagePixelLimitExceeded(
                    f"Image is {width}x{height} = {width * height} px; "
                    f"the limit is {max_pixels} px"
                )
            orientation = _read_exif_orientation(probe)
            probe.load()
            upright = ImageOps.exif_transpose(probe) or probe
            output = _encode_normalized(upright, mime_type)
            out_width, out_height = upright.size
    except (UnidentifiedImageError, OSError, ValueError, Image.DecompressionBombError) as exc:
        if isinstance(exc, BaseImageError):
            raise
        raise BaseImageDecodeError(f"Image cannot be decoded: {exc}") from exc

    return NormalizedImage(
        data=output,
        mime_type=mime_type,
        width_px=out_width,
        height_px=out_height,
        exif_orientation=orientation,
        sha256=hashlib.sha256(output).hexdigest(),
    )


@runtime_checkable
class ObjectStorage(Protocol):
    """Storage abstraction supporting atomic temp staging, commit, read, and orphan cleanup."""

    def write_temp_bytes(self, data: bytes, *, prefix: str = "tmp") -> StagedFile: ...

    def write_temp_stream(
        self,
        stream: BinaryIO | Iterable[bytes],
        *,
        prefix: str = "tmp",
        chunk_size: int = 65536,
    ) -> StagedFile: ...

    async def write_temp_async_stream(
        self,
        chunks: AsyncIterable[bytes],
        *,
        prefix: str = "tmp",
    ) -> StagedFile: ...

    def commit_temp(
        self,
        staged: StagedFile,
        object_key: str,
        *,
        overwrite: bool = True,
    ) -> str: ...

    def discard_temp(self, staged: StagedFile | Path) -> None: ...

    def put_bytes_atomic(
        self,
        object_key: str,
        data: bytes,
        *,
        overwrite: bool = True,
    ) -> tuple[str, str]: ...

    def exists(self, object_key: str) -> bool: ...

    def read_bytes(self, object_key: str) -> bytes: ...

    def open_read(self, object_key: str) -> BinaryIO: ...

    def resolve_existing_path(self, object_key: str) -> Path: ...

    def delete(self, object_key: str) -> bool: ...

    def cleanup_orphan_temps(self, *, max_age_seconds: float = 0.0) -> list[str]: ...

    def cleanup_unreferenced(
        self,
        referenced_keys: set[str],
        *,
        prefixes: tuple[str, ...] = ALLOWED_KEY_PREFIXES,
        min_age_seconds: float = 0.0,
    ) -> list[str]: ...


class LocalDiskStorage:
    """Local filesystem implementation rooted at DATA_DIR with atomic os.replace commits."""

    def __init__(self, root_dir: Path | str) -> None:
        self._root = Path(root_dir).resolve()
        self._tmp_dir = self._root / ".tmp"
        self._media_dir = self._root / "media"
        self._artifacts_dir = self._root / "artifacts"
        self._tmp_dir.mkdir(parents=True, exist_ok=True)
        self._media_dir.mkdir(parents=True, exist_ok=True)
        self._artifacts_dir.mkdir(parents=True, exist_ok=True)

    @property
    def root_dir(self) -> Path:
        return self._root

    @property
    def tmp_dir(self) -> Path:
        return self._tmp_dir

    def _resolve_target_path(self, object_key: str) -> tuple[str, Path]:
        normalized = validate_object_key(object_key)
        target = (self._root / normalized).resolve()
        try:
            target.relative_to(self._root)
        except ValueError as exc:
            raise InvalidObjectKeyError(
                f"Resolved path escapes storage root for key {object_key!r}"
            ) from exc
        return normalized, target

    def _new_temp_path(self, prefix: str) -> Path:
        safe_prefix = _validate_token_segment(prefix, "prefix")
        self._tmp_dir.mkdir(parents=True, exist_ok=True)
        return self._tmp_dir / f"{safe_prefix}-{uuid.uuid4().hex}.part"

    def write_temp_bytes(self, data: bytes, *, prefix: str = "tmp") -> StagedFile:
        temp_path = self._new_temp_path(prefix)
        digest = hashlib.sha256()
        try:
            with temp_path.open("wb") as fh:
                fh.write(data)
                digest.update(data)
                fh.flush()
                os.fsync(fh.fileno())
        except Exception:
            temp_path.unlink(missing_ok=True)
            raise
        return StagedFile(temp_path=temp_path, size_bytes=len(data), sha256=digest.hexdigest())

    def write_temp_stream(
        self,
        stream: BinaryIO | Iterable[bytes],
        *,
        prefix: str = "tmp",
        chunk_size: int = 65536,
    ) -> StagedFile:
        temp_path = self._new_temp_path(prefix)
        digest = hashlib.sha256()
        total = 0
        try:
            with temp_path.open("wb") as fh:
                if hasattr(stream, "read"):
                    reader = stream  # type: ignore[assignment]
                    while True:
                        chunk = reader.read(chunk_size)
                        if not chunk:
                            break
                        fh.write(chunk)
                        digest.update(chunk)
                        total += len(chunk)
                else:
                    for chunk in stream:
                        if not chunk:
                            continue
                        fh.write(chunk)
                        digest.update(chunk)
                        total += len(chunk)
                fh.flush()
                os.fsync(fh.fileno())
        except Exception:
            temp_path.unlink(missing_ok=True)
            raise
        return StagedFile(temp_path=temp_path, size_bytes=total, sha256=digest.hexdigest())

    async def write_temp_async_stream(
        self,
        chunks: AsyncIterable[bytes],
        *,
        prefix: str = "tmp",
    ) -> StagedFile:
        temp_path = self._new_temp_path(prefix)
        digest = hashlib.sha256()
        total = 0
        try:
            with temp_path.open("wb") as fh:
                async for chunk in chunks:
                    if not chunk:
                        continue
                    fh.write(chunk)
                    digest.update(chunk)
                    total += len(chunk)
                fh.flush()
                os.fsync(fh.fileno())
        except Exception:
            temp_path.unlink(missing_ok=True)
            raise
        return StagedFile(temp_path=temp_path, size_bytes=total, sha256=digest.hexdigest())

    def commit_temp(
        self,
        staged: StagedFile,
        object_key: str,
        *,
        overwrite: bool = True,
    ) -> str:
        normalized, target = self._resolve_target_path(object_key)
        temp_path = staged.temp_path.resolve()
        try:
            temp_path.relative_to(self._tmp_dir.resolve())
        except ValueError as exc:
            raise InvalidObjectKeyError("Staged file must originate inside storage tmp_dir") from exc

        if not temp_path.is_file():
            raise FileNotFoundError(f"Staged temp file does not exist: {temp_path}")

        target.parent.mkdir(parents=True, exist_ok=True)
        if overwrite:
            try:
                os.replace(temp_path, target)
            except Exception:
                self.discard_temp(temp_path)
                raise
            return normalized

        try:
            os.link(temp_path, target)
        except FileExistsError:
            self.discard_temp(temp_path)
            raise FileExistsError(f"Object already exists: {normalized}") from None
        except OSError as exc:
            unsupported_errnos = {
                getattr(errno, name, None)
                for name in ("EOPNOTSUPP", "ENOTSUP", "EXDEV", "EPERM", "EINVAL", "EACCES")
            }
            winerror = getattr(exc, "winerror", None)
            if sys.platform == "win32" and (
                exc.errno in unsupported_errnos or winerror in (1, 5, 17, 50)
            ):
                try:
                    os.rename(temp_path, target)
                except FileExistsError:
                    self.discard_temp(temp_path)
                    raise FileExistsError(f"Object already exists: {normalized}") from None
                except Exception:
                    self.discard_temp(temp_path)
                    raise
                return normalized
            self.discard_temp(temp_path)
            raise
        else:
            self.discard_temp(temp_path)
            return normalized

    def discard_temp(self, staged: StagedFile | Path) -> None:
        path = staged.temp_path if isinstance(staged, StagedFile) else staged
        try:
            path.unlink(missing_ok=True)
        except OSError:
            pass

    def put_bytes_atomic(
        self,
        object_key: str,
        data: bytes,
        *,
        overwrite: bool = True,
    ) -> tuple[str, str]:
        staged = self.write_temp_bytes(data, prefix="put")
        try:
            committed_key = self.commit_temp(staged, object_key, overwrite=overwrite)
            return committed_key, staged.sha256
        except Exception:
            self.discard_temp(staged)
            raise

    def exists(self, object_key: str) -> bool:
        _, target = self._resolve_target_path(object_key)
        return target.is_file()

    def read_bytes(self, object_key: str) -> bytes:
        target = self.resolve_existing_path(object_key)
        return target.read_bytes()

    def open_read(self, object_key: str) -> BinaryIO:
        target = self.resolve_existing_path(object_key)
        return target.open("rb")

    def resolve_existing_path(self, object_key: str) -> Path:
        normalized, target = self._resolve_target_path(object_key)
        if not target.is_file():
            raise FileNotFoundError(f"Object not found: {normalized}")
        return target

    def delete(self, object_key: str) -> bool:
        _, target = self._resolve_target_path(object_key)
        if not target.is_file():
            return False
        target.unlink()
        self._prune_empty_parents(target.parent)
        return True

    def cleanup_orphan_temps(self, *, max_age_seconds: float = 0.0) -> list[str]:
        """Remove leftover temp files in .tmp/ older than max_age_seconds."""
        if not self._tmp_dir.exists():
            return []
        cutoff = time.time() - max(0.0, max_age_seconds)
        removed: list[str] = []
        for entry in list(self._tmp_dir.iterdir()):
            if not entry.is_file():
                continue
            try:
                stat = entry.stat()
                if max_age_seconds <= 0.0 or stat.st_mtime <= cutoff:
                    entry.unlink(missing_ok=True)
                    removed.append(entry.name)
            except OSError:
                continue
        return sorted(removed)

    def cleanup_unreferenced(
        self,
        referenced_keys: set[str],
        *,
        prefixes: tuple[str, ...] = ALLOWED_KEY_PREFIXES,
        min_age_seconds: float = 0.0,
    ) -> list[str]:
        """Remove files under media/ or artifacts/ that are not referenced in DB."""
        normalized_refs = {validate_object_key(k) for k in referenced_keys}
        cutoff = time.time() - max(0.0, min_age_seconds)
        removed: list[str] = []

        for prefix in prefixes:
            if prefix not in ALLOWED_KEY_PREFIXES:
                raise InvalidObjectKeyError(f"Unsupported cleanup prefix: {prefix!r}")
            base_dir = self._root / prefix.rstrip("/")
            if not base_dir.exists():
                continue
            for file_path in sorted(base_dir.rglob("*")):
                if not file_path.is_file():
                    continue
                rel_key = file_path.relative_to(self._root).as_posix()
                if rel_key in normalized_refs:
                    continue
                try:
                    stat = file_path.stat()
                    if min_age_seconds > 0.0 and stat.st_mtime > cutoff:
                        continue
                    file_path.unlink(missing_ok=True)
                    removed.append(rel_key)
                except OSError:
                    continue
            self._prune_empty_subtrees(base_dir)
        return sorted(removed)

    def _prune_empty_parents(self, directory: Path) -> None:
        protected = {self._root, self._media_dir, self._artifacts_dir, self._tmp_dir}
        current = directory.resolve()
        while current not in protected:
            try:
                current.relative_to(self._root)
            except ValueError:
                break
            try:
                current.rmdir()
            except OSError:
                break
            current = current.parent

    def _prune_empty_subtrees(self, base_dir: Path) -> None:
        if not base_dir.exists():
            return
        dirs = sorted(
            (p for p in base_dir.rglob("*") if p.is_dir()),
            key=lambda p: len(p.parts),
            reverse=True,
        )
        for d in dirs:
            try:
                d.rmdir()
            except OSError:
                continue
