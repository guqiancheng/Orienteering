"""Track segment parsing, cleaning and status helpers (v2 P4).

All expensive work (base64/gzip bounds, NDJSON parsing, point cleaning and
haversine distance) runs outside the short DB write transaction so concurrent
uploads only hold the SQLite write lock for the insert/update itself.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import zlib
from collections.abc import Sequence
from dataclasses import dataclass

from pydantic import ValidationError

from app.domain.geo import route_distance_m
from app.schemas import TrackPoint

#: Compressed payload bound (2 MiB) and decompressed / point-count bounds.
MAX_TRACK_COMPRESSED_BYTES = 2 * 1024 * 1024
MAX_TRACK_DECOMPRESSED_BYTES = 10 * 1024 * 1024
MAX_TRACK_POINTS = 30_000

#: Standard base64 never needs more than this many characters for 2 MiB.
_MAX_TRACK_BASE64_CHARS = 4 * ((MAX_TRACK_COMPRESSED_BYTES + 2) // 3)


class TrackPayloadTooLargeError(ValueError):
    """Raised when compressed/decompressed size or point count exceeds limits."""


class TrackPayloadValidationError(ValueError):
    """Raised when the payload is not valid base64/gzip/NDJSON or point schema."""


@dataclass(frozen=True)
class ParsedTrackSegment:
    """Validated, cleaned segment ready for the short write transaction."""

    compressed_bytes: bytes
    content_sha256: str
    points: tuple[TrackPoint, ...]
    cleaned_points: tuple[TrackPoint, ...]
    total_distance_m: float

    @property
    def point_count(self) -> int:
        return len(self.points)

    @property
    def cleaned_point_count(self) -> int:
        return len(self.cleaned_points)


def _decode_base64(encoded: str) -> bytes:
    cleaned = encoded.strip()
    if not cleaned:
        raise TrackPayloadValidationError("points_gzip_base64 must not be empty")
    if len(cleaned) > _MAX_TRACK_BASE64_CHARS:
        raise TrackPayloadTooLargeError("compressed track segment exceeds 2 MiB")
    try:
        compressed = base64.b64decode(cleaned, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise TrackPayloadValidationError("points_gzip_base64 is not valid base64") from exc
    if len(compressed) > MAX_TRACK_COMPRESSED_BYTES:
        raise TrackPayloadTooLargeError("compressed track segment exceeds 2 MiB")
    return compressed


def _decompress_gzip(compressed: bytes) -> bytes:
    decompressor = zlib.decompressobj(16 + zlib.MAX_WBITS)
    try:
        data = decompressor.decompress(compressed, MAX_TRACK_DECOMPRESSED_BYTES + 1)
        if len(data) > MAX_TRACK_DECOMPRESSED_BYTES or decompressor.unconsumed_tail:
            raise TrackPayloadTooLargeError("decompressed track segment exceeds 10 MiB")
        tail = decompressor.flush()
    except zlib.error as exc:
        raise TrackPayloadValidationError("points_gzip_base64 is not valid gzip data") from exc
    if len(data) + len(tail) > MAX_TRACK_DECOMPRESSED_BYTES:
        raise TrackPayloadTooLargeError("decompressed track segment exceeds 10 MiB")
    data += tail
    if not decompressor.eof:
        raise TrackPayloadValidationError("points_gzip_base64 is a truncated gzip stream")
    if decompressor.unused_data:
        raise TrackPayloadValidationError("points_gzip_base64 must contain one gzip stream")
    return data


def _parse_ndjson_points(raw: bytes) -> list[TrackPoint]:
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise TrackPayloadValidationError("track NDJSON payload is not valid UTF-8") from exc

    points: list[TrackPoint] = []
    for line_number, line in enumerate(text.splitlines(), start=1):
        if not line.strip():
            continue
        try:
            payload = json.loads(line)
        except json.JSONDecodeError as exc:
            raise TrackPayloadValidationError(
                f"track NDJSON line {line_number} is not valid JSON"
            ) from exc
        if not isinstance(payload, dict):
            raise TrackPayloadValidationError(
                f"track NDJSON line {line_number} must be a JSON object"
            )
        try:
            point = TrackPoint.model_validate(payload)
        except ValidationError as exc:
            raise TrackPayloadValidationError(
                f"track NDJSON line {line_number} is not a valid track point"
            ) from exc
        points.append(point)
        if len(points) > MAX_TRACK_POINTS:
            raise TrackPayloadTooLargeError("track segment exceeds 30000 points")
    if not points:
        raise TrackPayloadValidationError("track segment contains no points")
    return points


def clean_track_points(points: Sequence[TrackPoint]) -> list[TrackPoint]:
    """Drop consecutive duplicate samples with identical clock and coordinates."""

    cleaned: list[TrackPoint] = []
    for point in points:
        if cleaned:
            previous = cleaned[-1]
            if (
                point.elapsed_ms == previous.elapsed_ms
                and point.lng_wgs84 == previous.lng_wgs84
                and point.lat_wgs84 == previous.lat_wgs84
            ):
                continue
        cleaned.append(point)
    return cleaned


def parse_track_segment(points_gzip_base64: str) -> ParsedTrackSegment:
    """Decode, validate, clean and measure one gzip/base64 NDJSON segment."""

    compressed = _decode_base64(points_gzip_base64)
    raw = _decompress_gzip(compressed)
    points = _parse_ndjson_points(raw)
    cleaned = clean_track_points(points)
    total_distance_m = route_distance_m(
        [(point.lng_wgs84, point.lat_wgs84) for point in cleaned]
    )
    return ParsedTrackSegment(
        compressed_bytes=compressed,
        content_sha256=hashlib.sha256(raw).hexdigest(),
        points=tuple(points),
        cleaned_points=tuple(cleaned),
        total_distance_m=total_distance_m,
    )


def expected_lists_match(left: Sequence[str] | None, right: Sequence[str] | None) -> bool:
    """Compare two sealed segment-key lists regardless of submission order."""

    left_list = list(left or [])
    right_list = list(right or [])
    return len(left_list) == len(right_list) and set(left_list) == set(right_list)


def missing_expected_keys(
    expected: Sequence[str] | None, uploaded_keys: Sequence[str] | set[str]
) -> list[str]:
    uploaded = set(uploaded_keys)
    return [key for key in (expected or []) if key not in uploaded]


def merge_expected_keys(
    payload_keys: Sequence[str] | None,
    uploaded_ordered_keys: Sequence[str],
    existing: Sequence[str] | None = None,
) -> list[str]:
    """Merge a sealed manifest with already uploaded runtime segment keys.

    Runtime uploads happen before the finish manifest exists; keeping those
    uploaded keys in the manifest guarantees a takeover device's manifest never
    drops the segments the old device already delivered.
    """

    merged: list[str] = []
    seen: set[str] = set()
    for source in (existing or [], uploaded_ordered_keys, payload_keys or []):
        for key in source:
            if key not in seen:
                seen.add(key)
                merged.append(key)
    return merged


def evaluate_track_status(
    expected: Sequence[str] | None, uploaded_keys: Sequence[str] | set[str]
) -> str | None:
    """Derive the next track_status, or ``None`` to keep the current value.

    - sealed expected list: all received -> UPLOADED, some received -> PARTIAL,
      none received yet -> keep the current status. An empty sealed manifest
      with uploaded runtime segments is complete; with nothing uploaded it
      keeps the current status.
    - no sealed list: a single uploaded segment completes the track; more than
      one uploaded segment without a manifest stays PARTIAL.
    """

    uploaded = set(uploaded_keys)
    expected_list = list(expected or [])
    if expected is not None:
        if all(key in uploaded for key in expected_list):
            if expected_list or uploaded:
                return "UPLOADED"
            return None
        if uploaded.intersection(expected_list):
            return "PARTIAL"
        return None
    if len(uploaded) == 1:
        return "UPLOADED"
    if len(uploaded) > 1:
        return "PARTIAL"
    return None


@dataclass(frozen=True)
class TrackGapAnnotation:
    """One ordered segment plus whether a boot/device gap precedes it."""

    segment: object
    break_before: bool
    break_reason: str | None


def segment_device_id(segment_key: str) -> str:
    """Device prefix of a ``<device_id>:<boot_seq>:<seg_index>`` key."""

    return segment_key.split(":", 1)[0]


def annotate_track_gaps(segments: Sequence[object]) -> list[TrackGapAnnotation]:
    """Order segments for stitching and mark cross-device/cross-boot gaps.

    Upload assigns ``segment_seq`` in arrival order, so a takeover device always
    has a later sequence. Segments are ordered by device epoch (first arrival),
    then boot and start clock; ``break_reason`` is ``DEVICE_CHANGE`` or
    ``BOOT_CHANGE`` whenever the consecutive segment comes from another device
    or boot cycle.
    """

    def field(segment: object, name: str) -> object:
        if isinstance(segment, dict):
            return segment.get(name)
        return getattr(segment, name)

    rows = list(segments)
    device_epoch: dict[str, int] = {}
    for row in rows:
        device = segment_device_id(str(field(row, "segment_key")))
        seq = int(field(row, "segment_seq") or 0)
        if device not in device_epoch or seq < device_epoch[device]:
            device_epoch[device] = seq

    def sort_key(row: object) -> tuple[int, str, int, int]:
        key = str(field(row, "segment_key"))
        device = segment_device_id(key)
        return (
            device_epoch.get(device, 0),
            str(field(row, "start_boot_id") or ""),
            int(field(row, "start_elapsed_ms") or 0),
            int(field(row, "segment_seq") or 0),
        )

    ordered = sorted(rows, key=sort_key)
    annotations: list[TrackGapAnnotation] = []
    previous_device: str | None = None
    previous_boot: str | None = None
    for row in ordered:
        device = segment_device_id(str(field(row, "segment_key")))
        boot = str(field(row, "start_boot_id") or "")
        reason: str | None = None
        if previous_device is not None:
            if device != previous_device:
                reason = "DEVICE_CHANGE"
            elif boot != previous_boot:
                reason = "BOOT_CHANGE"
        annotations.append(
            TrackGapAnnotation(segment=row, break_before=reason is not None, break_reason=reason)
        )
        previous_device = device
        previous_boot = boot
    return annotations
