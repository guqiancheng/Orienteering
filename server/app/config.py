"""Application configuration loaded from environment variables and root .env."""

from __future__ import annotations

import os
import secrets
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

from dotenv import load_dotenv

SERVER_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = SERVER_DIR.parent
ASSETS_DIR = Path(__file__).resolve().parent / "assets"
FONTS_DIR = ASSETS_DIR / "fonts"
BUNDLED_FONT_BOLD_PATH = FONTS_DIR / "DejaVuSans-Bold.ttf"
WEB_DIST_DIR = REPO_ROOT / "client" / "dist-web"

_SECRET_FILE_NAME = ".app_secret_key"


def _resolve_data_dir(raw_value: str | None) -> Path:
    raw = (raw_value or "").strip()
    if not raw:
        return (REPO_ROOT / "server" / "data").resolve()
    candidate = Path(raw)
    if candidate.is_absolute():
        return candidate.resolve()
    return (REPO_ROOT / candidate).resolve()


def _load_or_create_dev_secret(data_dir: Path) -> str:
    data_dir.mkdir(parents=True, exist_ok=True)
    secret_path = data_dir / _SECRET_FILE_NAME
    if secret_path.is_file():
        existing = secret_path.read_text(encoding="utf-8").strip()
        if existing:
            return existing
    generated = secrets.token_urlsafe(48)
    tmp_path = data_dir / f"{_SECRET_FILE_NAME}.{secrets.token_hex(6)}.tmp"
    try:
        tmp_path.write_text(generated, encoding="utf-8")
        try:
            os.replace(tmp_path, secret_path)
        except OSError:
            if secret_path.is_file():
                existing = secret_path.read_text(encoding="utf-8").strip()
                if existing:
                    return existing
            raise
    finally:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
    return generated


def _parse_positive_int(raw_value: str | None, default: int, name: str) -> int:
    raw = (raw_value or "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError as exc:
        raise ValueError(f"{name} must be a positive integer, got {raw!r}") from exc
    if value <= 0:
        raise ValueError(f"{name} must be > 0, got {value}")
    return value


def _parse_cors_origins(raw_value: str | None) -> tuple[str, ...]:
    raw = (raw_value or "").strip()
    if not raw:
        return ("*",)
    origins = tuple(item.strip() for item in raw.split(",") if item.strip())
    return origins or ("*",)


@dataclass(frozen=True)
class Settings:
    amap_web_service_key: str
    admin_password: str
    app_secret_key: str
    review_window_seconds: int
    public_base_url: str
    data_dir: Path
    database_url: str
    cors_origins: tuple[str, ...]
    web_dist_dir: Path = WEB_DIST_DIR
    bundled_font_bold_path: Path = BUNDLED_FONT_BOLD_PATH

    @property
    def db_path(self) -> Path:
        return self.data_dir / "app.db"


def load_settings(*, load_dotenv_file: bool = True) -> Settings:
    """Load settings from process environment (optionally populating from repo .env)."""
    if load_dotenv_file:
        env_path = REPO_ROOT / ".env"
        if env_path.is_file():
            load_dotenv(env_path, override=False)

    data_dir = _resolve_data_dir(os.getenv("DATA_DIR"))
    explicit_secret = os.getenv("APP_SECRET_KEY", "").strip()
    app_secret_key = explicit_secret or _load_or_create_dev_secret(data_dir)
    review_window_seconds = _parse_positive_int(
        os.getenv("REVIEW_WINDOW_SECONDS"),
        default=120,
        name="REVIEW_WINDOW_SECONDS",
    )
    database_url = os.getenv("DATABASE_URL", "").strip()
    if not database_url:
        data_dir.mkdir(parents=True, exist_ok=True)
        database_url = f"sqlite:///{(data_dir / 'app.db').as_posix()}"

    return Settings(
        amap_web_service_key=os.getenv("AMAP_WEB_SERVICE_KEY", "").strip(),
        admin_password=os.getenv("ADMIN_PASSWORD", "").strip(),
        app_secret_key=app_secret_key,
        review_window_seconds=review_window_seconds,
        public_base_url=os.getenv("PUBLIC_BASE_URL", "").strip().rstrip("/"),
        data_dir=data_dir,
        database_url=database_url,
        cors_origins=_parse_cors_origins(os.getenv("CORS_ORIGINS")),
    )


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return load_settings()


def reset_settings_cache() -> None:
    get_settings.cache_clear()
