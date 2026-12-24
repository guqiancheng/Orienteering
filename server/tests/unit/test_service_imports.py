"""Check import boundaries without reusing pytest's already-imported app."""

import os
import subprocess
import sys
from pathlib import Path

import pytest

SERVER_DIR = Path(__file__).resolve().parents[2]
SERVICE_MODULES = sorted(
    f"app.services.{path.stem}"
    for path in (SERVER_DIR / "app" / "services").glob("*.py")
    if path.name != "__init__.py"
)


def _run_import_check(code: str, tmp_path: Path, *args: str) -> None:
    result = subprocess.run(
        [sys.executable, "-E", "-B", "-c", code, *args],
        cwd=SERVER_DIR,
        env={
            **os.environ,
            "DATA_DIR": str(tmp_path),
            "DATABASE_URL": f"sqlite:///{(tmp_path / 'app.db').as_posix()}",
            "APP_SECRET_KEY": "test-secret-service-imports",
        },
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.mark.parametrize("module_name", SERVICE_MODULES)
def test_service_import_does_not_load_api(module_name: str, tmp_path: Path) -> None:
    _run_import_check(
        """
import importlib
import sys

importlib.import_module(sys.argv[1])
assert "app.api" not in sys.modules, f"{sys.argv[1]} loaded app.api"
""",
        tmp_path,
        module_name,
    )


@pytest.mark.parametrize(("module_name", "attribute"), [("app.api", "api_v1_router"), ("app.main", "app")])
def test_entrypoint_imports_independently(module_name: str, attribute: str, tmp_path: Path) -> None:
    _run_import_check(
        """
import importlib
import sys

module = importlib.import_module(sys.argv[1])
assert getattr(module, sys.argv[2]).routes
""",
        tmp_path,
        module_name,
        attribute,
    )


def test_api_error_compatibility_export(tmp_path: Path) -> None:
    _run_import_check(
        """
import sys

from app.errors import ApiError

assert "app.api" not in sys.modules
from app.api.errors import ApiError as CompatibilityApiError

assert CompatibilityApiError is ApiError
""",
        tmp_path,
    )
