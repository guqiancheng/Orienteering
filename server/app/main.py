"""FastAPI application entrypoint: /api/v1 routes, CORS, error mapping, /join, and Web SPA."""

from __future__ import annotations

import html
import logging
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic.json_schema import models_json_schema

from app import schemas as app_schemas
from app.api import api_v1_router, player
from app.api.errors import ApiError
from app.config import Settings, get_settings
from app.schemas import (
    ErrorResponse,
    HealthResponse,
    SurveyCollectionDetailResponse,
    SurveyCollectionListResponse,
    SurveyCollectionUploadRequest,
    SurveyCollectionUploadResponse,
)
from app.services.server_identity import get_server_instance_id

logger = logging.getLogger(__name__)

#: DTOs of the offline survey contract whose routes arrive in IMG-2–IMG-4.
#: FastAPI only publishes schemas referenced by a mounted route, so IMG-1
#: registers them explicitly to keep ``/openapi.json`` and the generated
#: ``schema.d.ts`` complete before those endpoints exist.
_SHARED_SURVEY_SCHEMAS = (
    SurveyCollectionUploadRequest,
    SurveyCollectionUploadResponse,
    SurveyCollectionListResponse,
    SurveyCollectionDetailResponse,
)

#: DTOs of the v2.3 contract (P1–P6) whose routes arrive in later tasks. They
#: are registered explicitly so ``/openapi.json`` and the generated
#: ``schema.d.ts`` freeze the shared contract before those endpoints exist.
_SHARED_V2_SCHEMAS = (
    # P1: history, media purge, poster and training setting
    app_schemas.HistoryRunItem,
    app_schemas.ControlStatItem,
    app_schemas.LegStatItem,
    app_schemas.PurgeMediaResponse,
    app_schemas.UpdateTrainingSettingRequest,
    app_schemas.TrainingSettingResponse,
    app_schemas.EventPosterRequest,
    # P2: member accounts, login, CSV import and personal history
    app_schemas.AthleteLoginRequest,
    app_schemas.AthleteLoginResponse,
    app_schemas.AthleteResponse,
    app_schemas.AthleteAdminResponse,
    app_schemas.AthleteListResponse,
    app_schemas.CreateAthleteRequest,
    app_schemas.UpdateAthleteRequest,
    app_schemas.AthleteImportRow,
    app_schemas.AthleteImportResponse,
    app_schemas.DeleteAthleteTracksResponse,
    app_schemas.AthleteRunSummary,
    app_schemas.AthleteRunListResponse,
    app_schemas.AthleteRunDetailResponse,
    app_schemas.AthleteHistoryResponse,
    # P4/P5: training courses, prepare/finish and segment uploads
    app_schemas.TrainingCourseItem,
    app_schemas.TrainingCourseListResponse,
    app_schemas.PrepareTrainingRunRequest,
    app_schemas.PrepareTrainingRunResponse,
    app_schemas.TrainingPunchInput,
    app_schemas.TrainingFinishRequest,
    app_schemas.TrainingPunchAttemptResult,
    app_schemas.TrainingPunchResultItem,
    app_schemas.TrainingRunResponse,
    app_schemas.TrainingFinishResponse,
    app_schemas.TrackPoint,
    app_schemas.TrackUploadRequest,
    app_schemas.TrackUploadResponse,
    app_schemas.TrackSegmentSummary,
    app_schemas.TrackSegmentDetail,
    app_schemas.TrackSegmentsResponse,
    # P6: coach analysis and arbitration track reference
    app_schemas.HeatmapGrid,
    app_schemas.ImageRegistrationResult,
    app_schemas.LegDetourStat,
    app_schemas.StopHotspot,
    app_schemas.TrackPreview,
    app_schemas.EventAnalysisResponse,
    app_schemas.TrackReferenceResponse,
)


def _register_shared_components(app: FastAPI) -> None:
    base_openapi = app.openapi

    def openapi_with_shared_v2_schemas() -> dict[str, Any]:
        if app.openapi_schema:
            return app.openapi_schema
        schema = base_openapi()
        # Survey DTOs keep the original validation-mode registration; the v2
        # DTOs are registered in serialization mode so nullable fields stay
        # optional in the generated TypeScript (no default:null forcing them
        # to be required when constructing request bodies or mocks).
        shared_models = [
            *((model, "validation") for model in _SHARED_SURVEY_SCHEMAS),
            *((model, "serialization") for model in _SHARED_V2_SCHEMAS),
        ]
        _, definitions = models_json_schema(
            shared_models,
            ref_template="#/components/schemas/{model}",
        )
        components = schema.setdefault("components", {}).setdefault("schemas", {})
        for name, definition in definitions.get("$defs", {}).items():
            # FastAPI's route-generated schemas omit ``default: null``; mirror
            # that for explicitly registered DTOs so nullable fields stay
            # optional in the generated TypeScript instead of being forced on
            # every request body / mock object.
            for prop in definition.get("properties", {}).values():
                if isinstance(prop, dict) and "default" in prop and prop["default"] is None:
                    prop.pop("default")
            components.setdefault(name, definition)
        app.openapi_schema = schema
        return schema

    app.openapi = openapi_with_shared_v2_schemas


def _http_status_to_error_code(status_code: int) -> str:
    mapping = {
        400: "BAD_REQUEST",
        401: "UNAUTHORIZED",
        403: "FORBIDDEN",
        404: "NOT_FOUND",
        405: "METHOD_NOT_ALLOWED",
        409: "CONFLICT",
        410: "GONE",
        422: "VALIDATION_ERROR",
        429: "TOO_MANY_REQUESTS",
        501: "NOT_IMPLEMENTED",
    }
    return mapping.get(status_code, f"HTTP_{status_code}")


def create_app(settings: Settings | None = None) -> FastAPI:
    cfg = settings or get_settings()

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        # M3-1A wiring: bounded verification dispatcher plus startup recovery
        # of unfinished verification and arbitration OCR work.
        player.start_background_verifier(cfg)
        try:
            player.run_startup_recovery()
        except Exception:
            # Storage or a single corrupt record must not block the app; the
            # periodic sweep picks persisted work up again.
            logger.exception("Startup recovery failed; continuing with the sweep only")
        try:
            yield
        finally:
            player.stop_background_verifier()

    app = FastAPI(
        title="Orienteering API",
        version="0.1.0",
        description="Campus orienteering course mapping, mobile punching, OCR verification, and race management API.",
        lifespan=lifespan,
    )
    app.state.settings = cfg

    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(cfg.cors_origins),
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.exception_handler(ApiError)
    async def handle_api_error(_request: Request, exc: ApiError) -> JSONResponse:
        body = ErrorResponse(code=exc.code, message=exc.message, details=exc.details)
        return JSONResponse(status_code=exc.status_code, content=body.model_dump())

    @app.exception_handler(HTTPException)
    async def handle_http_exception(_request: Request, exc: HTTPException) -> JSONResponse:
        if isinstance(exc.detail, dict) and "code" in exc.detail and "message" in exc.detail:
            body = ErrorResponse(
                code=str(exc.detail.get("code")),
                message=str(exc.detail.get("message")),
                details=exc.detail.get("details") if isinstance(exc.detail.get("details"), dict) else {},
            )
        else:
            body = ErrorResponse(
                code=_http_status_to_error_code(exc.status_code),
                message=str(exc.detail) if exc.detail else "Request failed",
                details={},
            )
        return JSONResponse(status_code=exc.status_code, content=body.model_dump())

    @app.exception_handler(RequestValidationError)
    async def handle_validation_error(
        _request: Request,
        exc: RequestValidationError,
    ) -> JSONResponse:
        body = ErrorResponse(
            code="VALIDATION_ERROR",
            message="Request validation failed",
            details={"errors": exc.errors()},
        )
        return JSONResponse(status_code=422, content=body.model_dump())

    app.include_router(api_v1_router)
    _register_shared_components(app)

    def _health_response() -> HealthResponse:
        return HealthResponse(
            status="ok",
            server_instance_id=get_server_instance_id(cfg.data_dir),
        )

    @app.get("/health", response_model=HealthResponse, tags=["system"], operation_id="healthCheck")
    def health_check() -> HealthResponse:
        return _health_response()

    @app.get(
        "/api/v1/health",
        response_model=HealthResponse,
        tags=["system"],
        operation_id="healthCheckV1",
        summary="Get server health and the stable server_instance_id",
    )
    def health_check_v1() -> HealthResponse:
        return _health_response()

    @app.get("/join", response_class=HTMLResponse, include_in_schema=False)
    def join_qr_landing(code: str = Query(default="")) -> HTMLResponse:
        safe_code = html.escape(code.strip().upper())
        code_block = (
            f'<p style="font-size:28px;font-weight:700;letter-spacing:0.18em;margin:16px 0;">{safe_code}</p>'
            if safe_code
            else ""
        )
        content = f"""<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>请使用定向越野 App 扫码参赛</title>
</head>
<body style="font-family:system-ui,-apple-system,sans-serif;max-width:480px;margin:48px auto;padding:0 20px;color:#0f172a;text-align:center;">
  <h1 style="font-size:22px;margin-bottom:12px;">请使用定向越野 Android App 扫码</h1>
  <p style="color:#475569;line-height:1.6;">此二维码用于校园定向越野赛事报到。请打开已安装的 Android App 扫描该二维码，或手动输入下方 6 位赛事码。</p>
  {code_block}
</body>
</html>"""
        return HTMLResponse(content=content)

    _mount_web_spa_if_built(app, cfg.web_dist_dir)
    return app


def _mount_web_spa_if_built(app: FastAPI, web_dist_dir: Path) -> None:
    index_html = web_dist_dir / "index.html"
    if not index_html.is_file():
        return

    assets_dir = web_dist_dir / "assets"
    if assets_dir.is_dir():
        app.mount("/assets", StaticFiles(directory=assets_dir), name="web-assets")

    reserved_prefixes = ("api/", "docs", "redoc", "openapi.json", "health", "join")
    resolved_dist = web_dist_dir.resolve()

    @app.get("/{full_path:path}", include_in_schema=False)
    def serve_web_spa(full_path: str) -> FileResponse:
        cleaned = full_path.lstrip("/")
        if cleaned == "api" or any(cleaned.startswith(prefix) for prefix in reserved_prefixes):
            raise ApiError(
                status_code=404,
                code="NOT_FOUND",
                message=f"Route /{cleaned} not found",
            )
        if cleaned:
            candidate = (resolved_dist / cleaned).resolve()
            try:
                candidate.relative_to(resolved_dist)
            except ValueError:
                candidate = index_html
            if candidate.is_file():
                return FileResponse(candidate)
        return FileResponse(index_html)


app = create_app()
