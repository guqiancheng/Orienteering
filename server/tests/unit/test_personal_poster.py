import io

import pytest
from PIL import Image, ImageDraw

from app.services.poster import (
    MAX_POSTER_HEIGHT,
    POSTER_WIDTH,
    PosterControlRow,
    render_athlete_run_poster,
    render_training_run_poster,
)


@pytest.mark.parametrize("training", [False, True])
@pytest.mark.parametrize("long_text", [False, True])
def test_personal_posters_fit_text_and_decode(monkeypatch, training, long_text):
    boxes = []
    original = ImageDraw.ImageDraw.text

    def record(draw, xy, text, *args, **kwargs):
        if text:
            boxes.append(draw.textbbox(xy, text, font=kwargs.get("font"), anchor=kwargs.get("anchor")))
        return original(draw, xy, text, *args, **kwargs)

    monkeypatch.setattr(ImageDraw.ImageDraw, "text", record)
    long = "非常长的赛事和选手信息" * 20 if long_text else "春季定向赛"
    controls = [PosterControlRow(1, "31", True), PosterControlRow(2, long, False, long)] if long_text else []
    common = dict(
        event_name=long, player_name=long, member_code=long, group_name=long, controls=controls, duration_ms=None
    )
    if training:
        data = render_training_run_poster(**common, clock_anomaly=True)
    else:
        data = render_athlete_run_poster(**common, status="ENDED", bib=long)
    with Image.open(io.BytesIO(data)) as image:
        image.load()
        assert image.format == "PNG"
        assert image.width == POSTER_WIDTH
        assert 1000 < image.height <= MAX_POSTER_HEIGHT
        for left, top, right, bottom in boxes:
            assert 0 <= left <= right <= image.width
            assert 0 <= top <= bottom <= image.height
        for i, (left, top, right, bottom) in enumerate(boxes):
            for other_left, other_top, other_right, other_bottom in boxes[i + 1 :]:
                assert right <= other_left or other_right <= left or bottom <= other_top or other_bottom <= top


@pytest.mark.parametrize("training", [False, True])
def test_personal_posters_cap_many_controls(training):
    controls = [PosterControlRow(i, "31", True) for i in range(200)]
    common = dict(event_name="赛事", player_name="选手", controls=controls, control_count=200, duration_ms=123456)
    data = (
        render_training_run_poster(**common, status="SUBMITTED")
        if training
        else render_athlete_run_poster(**common, status="ENDED", bib="A1", rank=1, outcome="VALID")
    )
    with Image.open(io.BytesIO(data)) as image:
        image.load()
        assert image.format == "PNG"
        assert image.width == POSTER_WIDTH
        assert image.height <= MAX_POSTER_HEIGHT
