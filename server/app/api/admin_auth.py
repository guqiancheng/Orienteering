"""Web admin authentication router (handler replaced in M2-1)."""

from __future__ import annotations

from fastapi import APIRouter

from app.api.errors import COMMON_ERROR_RESPONSES, not_implemented
from app.schemas import AdminLoginRequest, AdminLoginResponse

router = APIRouter(tags=["admin-auth"], responses=COMMON_ERROR_RESPONSES)


@router.post(
    "/admin/login",
    response_model=AdminLoginResponse,
    operation_id="adminLogin",
    summary="Web admin login",
)
def admin_login(payload: AdminLoginRequest) -> AdminLoginResponse:
    del payload
    raise not_implemented("M2-1", "POST /api/v1/admin/login")
