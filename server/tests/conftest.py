"""Shared pytest fixtures for Orienteering backend unit and integration tests."""

from __future__ import annotations

from collections.abc import Generator
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import Engine
from sqlalchemy.orm import Session, sessionmaker

from app.config import SERVER_DIR, Settings, reset_settings_cache
from app.db import create_db_engine, create_session_factory, get_db, reset_db_state
from app.main import create_app
from app.services.storage import LocalDiskStorage


@pytest.fixture
def test_settings(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Generator[Settings, None, None]:
    """Isolated settings backed by a temporary DATA_DIR and SQLite file."""
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    db_url = f"sqlite:///{(data_dir / 'app.db').as_posix()}"

    monkeypatch.setenv("DATA_DIR", str(data_dir))
    monkeypatch.setenv("DATABASE_URL", db_url)
    monkeypatch.setenv("APP_SECRET_KEY", "test-secret-key-for-orienteering-unit-tests")
    monkeypatch.setenv("ADMIN_PASSWORD", "test-admin-password")
    monkeypatch.setenv("REVIEW_WINDOW_SECONDS", "120")

    reset_settings_cache()
    reset_db_state()

    settings = Settings(
        amap_web_service_key="",
        admin_password="test-admin-password",
        app_secret_key="test-secret-key-for-orienteering-unit-tests",
        review_window_seconds=120,
        public_base_url="http://127.0.0.1:8000",
        data_dir=data_dir,
        database_url=db_url,
        cors_origins=("*",),
    )
    yield settings
    reset_db_state()
    reset_settings_cache()


def run_alembic_upgrade(database_url: str, revision: str = "head") -> None:
    alembic_cfg = Config(str(SERVER_DIR / "alembic.ini"))
    alembic_cfg.set_main_option("script_location", str(SERVER_DIR / "alembic"))
    alembic_cfg.set_main_option("sqlalchemy.url", database_url)
    command.upgrade(alembic_cfg, revision)


def run_alembic_downgrade(database_url: str, revision: str = "base") -> None:
    alembic_cfg = Config(str(SERVER_DIR / "alembic.ini"))
    alembic_cfg.set_main_option("script_location", str(SERVER_DIR / "alembic"))
    alembic_cfg.set_main_option("sqlalchemy.url", database_url)
    command.downgrade(alembic_cfg, revision)


@pytest.fixture
def db_engine(test_settings: Settings) -> Generator[Engine, None, None]:
    run_alembic_upgrade(test_settings.database_url, "head")
    engine = create_db_engine(test_settings.database_url)
    try:
        yield engine
    finally:
        engine.dispose()


@pytest.fixture
def db_session(db_engine: Engine) -> Generator[Session, None, None]:
    factory: sessionmaker[Session] = create_session_factory(db_engine)
    session = factory()
    try:
        yield session
    finally:
        session.close()


@pytest.fixture
def storage(test_settings: Settings) -> LocalDiskStorage:
    return LocalDiskStorage(test_settings.data_dir)


@pytest.fixture
def client(test_settings: Settings, db_engine: Engine) -> Generator[TestClient, None, None]:
    app = create_app(test_settings)
    factory = create_session_factory(db_engine)

    def _override_get_db() -> Generator[Session, None, None]:
        session = factory()
        try:
            yield session
        finally:
            session.close()

    app.dependency_overrides[get_db] = _override_get_db
    with TestClient(app) as test_client:
        yield test_client
