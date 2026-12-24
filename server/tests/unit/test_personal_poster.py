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


@pytest.mark.parametrize("training", [False, True])
@pytest.mark.parametrize(
    "group_name,member_code",
    [("长" * 31, "M108"), ("长" * 31, None), (None, "M108"), (None, None)],
)
def test_personal_poster_identity_fields(monkeypatch, training, group_name, member_code):
    drawn = []
    original = ImageDraw.ImageDraw.text

    def record(draw, xy, text, *args, **kwargs):
        if text:
            drawn.append((text, draw.textbbox(xy, text, font=kwargs.get("font"), anchor=kwargs.get("anchor"))))
        return original(draw, xy, text, *args, **kwargs)

    monkeypatch.setattr(ImageDraw.ImageDraw, "text", record)
    common = dict(event_name="赛事", player_name="选手", group_name=group_name, member_code=member_code)
    if training:
        data = render_training_run_poster(**common)
        expected = ["纸质图 · GPS"]
    else:
        data = render_athlete_run_poster(**common, status="ENDED", bib="12")
        expected = ["#12"]
    if member_code:
        expected.append("队员编号 M108")
    texts = [text for text, _ in drawn]
    assert all(text in texts for text in expected)
    assert ("队员编号 M108" in texts) == bool(member_code)
    if group_name:
        assert any(text.startswith("长") for text in texts)
    for i, (_, (left, top, right, bottom)) in enumerate(drawn):
        for _, (other_left, other_top, other_right, other_bottom) in drawn[i + 1 :]:
            assert right <= other_left or other_right <= left or bottom <= other_top or other_bottom <= top
    with Image.open(io.BytesIO(data)) as image:
        image.load()
        assert image.format == "PNG"


def test_training_poster_distinguishes_members_with_long_group():
    common = dict(event_name="赛事", player_name="选手", group_name="长" * 31)
    first = render_training_run_poster(**common, member_code="M108")
    second = render_training_run_poster(**common, member_code="M109")
    assert first != second


@pytest.mark.parametrize("training", [False, True])
@pytest.mark.parametrize("member_code", ["CLUB-ORIENTEERING-2026-001", "W" * 63 + "1"])
def test_personal_poster_draws_full_long_member_code(monkeypatch, training, member_code):
    drawn = []
    original = ImageDraw.ImageDraw.text

    def record(draw, xy, text, *args, **kwargs):
        if text:
            drawn.append((text, draw.textbbox(xy, text, font=kwargs.get("font"), anchor=kwargs.get("anchor"))))
        return original(draw, xy, text, *args, **kwargs)

    monkeypatch.setattr(ImageDraw.ImageDraw, "text", record)
    common = dict(event_name="赛事", player_name="选手", group_name="长" * 31, member_code=member_code)
    if training:
        data = render_training_run_poster(**common)
        expected_detail = "纸质图 · GPS"
    else:
        data = render_athlete_run_poster(**common, status="ENDED", bib="12")
        expected_detail = "#12"
    texts = [text for text, _ in drawn]
    start = next(i for i, text in enumerate(texts) if text.startswith("队员编号"))
    target = "队员编号" + member_code
    combined = ""
    for text in texts[start:]:
        combined += text.replace(" ", "")
        if len(combined) >= len(target):
            break
    assert combined == target
    assert expected_detail in texts
    with Image.open(io.BytesIO(data)) as image:
        image.load()
        assert image.format == "PNG"
        assert image.width == POSTER_WIDTH and image.height <= MAX_POSTER_HEIGHT
        for left, top, right, bottom in (box for _, box in drawn):
            assert 0 <= left <= right <= image.width
            assert 0 <= top <= bottom <= image.height
    for i, (_, (left, top, right, bottom)) in enumerate(drawn):
        for _, (other_left, other_top, other_right, other_bottom) in drawn[i + 1 :]:
            assert right <= other_left or other_right <= left or bottom <= other_top or other_bottom <= top


@pytest.mark.parametrize("training", [False, True])
def test_personal_poster_long_member_codes_remain_distinct_and_bounded(training):
    common = dict(
        event_name="赛事", player_name="选手", group_name="长" * 31,
        controls=[PosterControlRow(i, "31", True) for i in range(200)], control_count=200,
    )
    render = render_training_run_poster if training else render_athlete_run_poster
    if not training:
        common.update(status="ENDED", bib="12")
    first = render(**common, member_code="W" * 63 + "1")
    second = render(**common, member_code="W" * 63 + "2")
    assert first != second
    for data in (first, second):
        with Image.open(io.BytesIO(data)) as image:
            image.load()
            assert image.format == "PNG"
            assert image.width == POSTER_WIDTH and image.height <= MAX_POSTER_HEIGHT
