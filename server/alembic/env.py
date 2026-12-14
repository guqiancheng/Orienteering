"""Alembic migration environment for Orienteering."""

from __future__ import annotations

import os
from logging.config import fileConfig

from alembic import context
from sqlalchemy.engine import Connection

from app import models  # noqa: F401 - register all ORM models on Base.metadata
from app.config import load_settings
from app.db import Base, create_db_engine

config = context.config

if config.config_file_name is not None:
    fileConfig(config.config_file_name)

target_metadata = Base.metadata


def _get_database_url() -> str:
    explicit = config.get_main_option("sqlalchemy.url")
    # Prefer programmatic override passed via Alembic Config attributes or DATABASE_URL env var.
    env_url = os.getenv("DATABASE_URL", "").strip()
    if env_url:
        return env_url
    if explicit and explicit != "sqlite:///data/app.db":
        return explicit
    return load_settings().database_url


def run_migrations_offline() -> None:
    url = _get_database_url()
    context.configure(
        url=url,
        target_metadata=target_metadata,
        literal_binds=True,
        render_as_batch=url.startswith("sqlite"),
        dialect_opts={"paramstyle": "named"},
    )

    with context.begin_transaction():
        context.run_migrations()


def _run_online_migrations(connection: Connection) -> None:
    is_sqlite = connection.dialect.name == "sqlite"
    context.configure(
        connection=connection,
        target_metadata=target_metadata,
        render_as_batch=is_sqlite,
        transactional_ddl=True if is_sqlite else None,
        compare_type=True,
    )
    with context.begin_transaction():
        context.run_migrations()


def _run_sqlite_migrations(connection: Connection) -> None:
    # Batch rebuilds must retain dependent rows when dropping the original tables.
    # SQLite requires changing foreign_keys outside the physical transaction.
    try:
        with connection.begin():
            connection.exec_driver_sql("PRAGMA foreign_keys = OFF")
            # Lock out writers before Alembic reads the revision or 0002 checks the data.
            # The outer transaction also owns Alembic's revision row update.
            connection.exec_driver_sql("BEGIN IMMEDIATE")
            _run_online_migrations(connection)
    finally:
        connection.exec_driver_sql("PRAGMA foreign_keys = ON")


def run_migrations_online() -> None:
    connectable = create_db_engine(_get_database_url())
    try:
        with connectable.connect() as connection:
            if connection.dialect.name == "sqlite":
                _run_sqlite_migrations(connection)
            else:
                _run_online_migrations(connection)
    finally:
        connectable.dispose()


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
