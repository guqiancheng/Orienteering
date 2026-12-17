"""Shared event response mappings used by more than one admin route module."""

from __future__ import annotations

from app.models import Checkpoint
from app.schemas import CheckpointResponse, ImageMarker


def checkpoint_response(checkpoint: Checkpoint) -> CheckpointResponse:
    marker = None
    if checkpoint.image_x is not None and checkpoint.image_y is not None:
        marker = ImageMarker(
            x=checkpoint.image_x,
            y=checkpoint.image_y,
            label_dx_mm=checkpoint.label_dx_mm,
            label_dy_mm=checkpoint.label_dy_mm,
        )
    return CheckpointResponse(
        id=checkpoint.id,
        event_id=checkpoint.event_id,
        kind=checkpoint.kind,
        seq=checkpoint.seq,
        lng_gcj02=checkpoint.lng_gcj02,
        lat_gcj02=checkpoint.lat_gcj02,
        code=checkpoint.code,
        image_marker=marker,
        bound_survey_point_id=checkpoint.bound_survey_point_id,
    )
