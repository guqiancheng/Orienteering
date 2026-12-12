"""Fixtures for the heavy suite: isolated settings, migrated SQLite and a live uvicorn server.

Every test runs against a real in-process HTTP server on an ephemeral loopback
port with its own temporary DATA_DIR, so the heavy suite never touches the
GATE-3/GATE-4 services, the reserved 18471/15471 ports or any acceptance data.
"""

from __future__ import annotations

import os
import threading
import time
from collections.abc import Generator
from dataclasses import dataclass
from pathlib import Path

import httpx
import pytest
import uvicorn
from alembic import command
from alembic.config import Config
from fastapi import FastAPI
from sqlalchemy import Engine

from app.config import SERVER_DIR, Settings, reset_settings_cache
from app.db import create_db_engine, reset_db_state
from app.main import create_app
from tests.heavy.helpers import ADMIN_PASSWORD


@pytest.fixture
def heavy_settings(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Generator[Settings, None, None]:
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    db_url = f"sqlite:///{(data_dir / 'app.db').as_posix()}"

    monkeypatch.setenv("DATA_DIR", str(data_dir))
    monkeypatch.setenv("DATABASE_URL", db_url)
    monkeypatch.setenv("APP_SECRET_KEY", "heavy-secret-key-for-orienteering-m5-tests")
    monkeypatch.setenv("ADMIN_PASSWORD", ADMIN_PASSWORD)
    monkeypatch.setenv("REVIEW_WINDOW_SECONDS", "120")

    reset_settings_cache()
    reset_db_state()
    yield Settings(
        # Real AMap key is picked up from the environment when provided; an empty
        # key makes the e2e flow fall back to the synthetic basemap seam.
        amap_web_service_key=os.getenv("AMAP_WEB_SERVICE_KEY", "").strip(),
        admin_password=ADMIN_PASSWORD,
        app_secret_key="heavy-secret-key-for-orienteering-m5-tests",
        review_window_seconds=120,
        public_base_url="http://127.0.0.1:18471",
        data_dir=data_dir,
        database_url=db_url,
        cors_origins=("*",),
    )
    reset_db_state()
    reset_settings_cache()


@pytest.fixture
def heavy_engine(heavy_settings: Settings) -> Generator[Engine, None, None]:
    alembic_cfg = Config(str(SERVER_DIR / "alembic.ini"))
    alembic_cfg.set_main_option("script_location", str(SERVER_DIR / "alembic"))
    alembic_cfg.set_main_option("sqlalchemy.url", heavy_settings.database_url)
    command.upgrade(alembic_cfg, "head")
    engine = create_db_engine(heavy_settings.database_url)
    try:
        yield engine
    finally:
        engine.dispose()


@dataclass
class LiveServer:
    base_url: str
    settings: Settings
    engine: Engine
    app: FastAPI


@pytest.fixture
def live_server(heavy_settings: Settings, heavy_engine: Engine) -> Generator[LiveServer, None, None]:
    app = create_app(heavy_settings)
    config = uvicorn.Config(app, host="127.0.0.1", port=0, log_level="warning", lifespan="on")
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 20.0
    while not server.started:
        if not thread.is_alive() or time.monotonic() > deadline:
            raise RuntimeError("live uvicorn server failed to start")
        time.sleep(0.05)
    port = server.servers[0].sockets[0].getsockname()[1]
    try:
        yield LiveServer(f"http://127.0.0.1:{port}", heavy_settings, heavy_engine, app)
    finally:
        server.should_exit = True
        thread.join(timeout=20.0)


@pytest.fixture
def http(live_server: LiveServer) -> Generator[httpx.Client, None, None]:
    with httpx.Client(base_url=live_server.base_url, timeout=60.0) as client:
        yield client


@pytest.fixture
def synthetic_render(monkeypatch: pytest.MonkeyPatch) -> None:
    """Feed the real compositor a synthetic basemap (no AMap key / network needed)."""
    from tests.heavy.helpers import install_synthetic_render

    install_synthetic_render(monkeypatch)
