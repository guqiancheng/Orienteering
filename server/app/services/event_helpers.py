"""Shared event lookups, draft checks and base-image metadata mapping.

``admin_events.py``, ``admin_image_course.py`` and ``admin_artifacts.py`` all
need the same draft guard, ordered checkpoint query, base-image lookup and
public picture metadata; these live here instead of one API module importing
another's private helpers.
"""

from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.errors import ApiError
from app.models import BaseImage, Checkpoint, Event
from app.schemas import EventStatus, ImageMapMeta


def image_map_meta(event_id: int, image: BaseImage) -> ImageMapMeta:
    """Public metadata of an event's normalised base picture."""

    return ImageMapMeta(
        width_px=image.width_px,
        height_px=image.height_px,
        mime_type=image.mime_type,
        render_mode=image.render_mode,
        image_url=f"/api/v1/events/{event_id}/base-image",
        size_bytes=image.size_bytes,
        sha256=image.content_sha256,
        uploaded_at=image.created_at,
    )


def base_image(db: Session, event_id: int) -> BaseImage | None:
    return db.scalar(select(BaseImage).where(BaseImage.event_id == event_id))


def ordered_checkpoints(db: Session, event_id: int) -> list[Checkpoint]:
    return list(
        db.execute(
            select(Checkpoint).where(Checkpoint.event_id == event_id).order_by(Checkpoint.seq)
        )
        .scalars()
        .all()
    )


def require_draft(event: Event) -> None:
    if event.status != EventStatus.DRAFT:
        raise ApiError(409, "EVENT_NOT_DRAFT", "Only DRAFT events can be modified")
