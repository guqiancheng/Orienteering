"""Shared run response projection used by event admin route handlers."""

from __future__ import annotations

from typing import TypeVar

from pydantic import BaseModel

from app.models import Run

_View = TypeVar("_View", bound=BaseModel)


def run_view(model: type[_View], run: Run, **values: object) -> _View:
    """Project the model's explicitly declared run fields, with response-specific overrides."""
    data = {
        name: getattr(run, name) for name in model.model_fields
        if name not in values and name != "run_id"
    }
    return model(run_id=run.id, **data, **values)
