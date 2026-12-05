"""
Auth routes: real bcrypt verify against users.hashed_password, real JWT issuance.

Replaces the previous demo-dict implementation. See docs/USERS_AND_ROLES.md
§7 (Phase 1.5) for the design and `docs/ISSUES.md` ISS-002 / ISS-003 for what
this change fixes.
"""
from __future__ import annotations

import asyncio
import logging
import secrets
from datetime import datetime

import uuid
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, EmailStr
from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from src import config
from src.database import get_db
from src.email_utils import send_temp_password_email
from src.models import AuditLog, User, UserAccountStatus, apply_account_status, account_status_value
from src.security import (
    create_access_token,
    hash_password_async,
    require_user,
    user_with_permissions,
    verify_password_async,
)
from src.services.audit_service import build_audit_entry

try:
    import resend
except ImportError:  # pragma: no cover - optional dependency, handled at runtime.
    resend = None

logger = logging.getLogger(__name__)
router = APIRouter()

# Minimum password length enforced on /auth/change-password. Matches the
# starter policy in docs/USERS_AND_ROLES.md §10 Phase 4 ("min 8 characters,
# no other rules"). Bump centrally if the policy changes.
MIN_PASSWORD_LENGTH = 8


class LoginRequest(BaseModel):
    # `email` remains accepted for existing clients; new clients may send an
    # identifier containing either an email address or a generated username.
    identifier: Optional[str] = None
    email: Optional[EmailStr] = None
    password: str


class ChangePasswordRequest(BaseModel):
    old_password: str
    new_password: str


class ForgotPasswordRequest(BaseModel):
    identifier: Optional[str] = None
    email: Optional[EmailStr] = None


def _generate_temp_password() -> str:
    return secrets.token_urlsafe(9)


def _get_settings():
    try:
        return config.get()
    except RuntimeError:
        return config.load()


@router.post("/login")
async def login(data: LoginRequest, request: Request, db: AsyncSession = Depends(get_db)):
    """Verify credentials against `users.hashed_password` (bcrypt) and return
    a real JWT plus the serialized user with their expanded permissions."""
    identifier = (data.identifier or str(data.email or "")).strip().lower()
    user = (await db.execute(
        select(User).where(or_(User.email == identifier, User.username == identifier))
    )).scalar_one_or_none()

    # Constant message regardless of which check fails — don't leak whether
    # the email exists.
    auth_error = HTTPException(status_code=401, detail="Invalid email or password")
    if not user or not user.active:
        raise auth_error
    if not await verify_password_async(data.password, user.hashed_password or ""):
        raise auth_error

    user.last_login = datetime.utcnow()
    await db.commit()
    await db.refresh(user)

    role = user.role.value if hasattr(user.role, "value") else str(user.role)
    payload = build_audit_entry(
        action="User Login",
        module="Auth",
        reference_id=user.id,
        detail=f"Successful login for {user.email or user.username}",
        user_id=user.id,
        user_name=user.name,
        user_role=role,
        ip_address=getattr(request.state, "ip_address", None),
        device_info=getattr(request.state, "device_info", None),
        branch_id=user.branch_id,
        metadata={"email": user.email, "username": user.username, "login_anomaly": False},
    )
    db.add(AuditLog(id=str(uuid.uuid4()), **payload))
    await db.commit()

    return {
        "token": create_access_token(user.id),
        "user": await user_with_permissions(user, db),
    }


@router.post("/logout")
async def logout():
    """Token discard happens client-side (no server-side session state).
    Endpoint exists for symmetry / future audit logging."""
    return {"message": "Logged out"}


@router.get("/me")
async def me(
    user: User = Depends(require_user),
    db: AsyncSession = Depends(get_db),
):
    """Always 401 without a valid token — the frontend uses this on app boot
    to rehydrate the session and on refresh to re-fetch permissions."""
    return await user_with_permissions(user, db)


@router.post("/forgot-password")
async def forgot_password(
    data: ForgotPasswordRequest,
    db: AsyncSession = Depends(get_db),
):
    """Issue a one-time temporary password for an existing active user.

    Email users receive the temporary credential by email. Users created
    without an email address cannot self-reset: only an administrator can
    issue a new temporary password because username does not provide
    sufficiently strong ownership verification.
    """
    identifier = (data.identifier or str(data.email or "")).strip().lower()
    if not identifier:
        raise HTTPException(status_code=400, detail="Enter your email or username")

    user = (
        await db.execute(
            select(User).where(
                or_(User.email == identifier, User.username == identifier)
            )
        )
    ).scalar_one_or_none()

    if not user or not user.active:
        return {
            "message": "If an account exists for that email, a temporary password will be sent.",
        }

    if not user.email:
        return {
            "message": "This account has no recovery email. Please contact your administrator.",
        }

    temp_password = _generate_temp_password()
    user.hashed_password = await hash_password_async(temp_password)
    user.must_change_password = True
    await db.commit()

    normalized_email = user.email.lower()
    try:
        await asyncio.to_thread(
            send_temp_password_email,
            normalized_email,
            temp_password,
            first_name=user.name,
            welcome=False,
        )
    except Exception as exc:  # pragma: no cover - depends on outbound email config.
        logger.exception("Failed to send temporary password email", exc_info=exc)

    return {
        "message": "If an account exists for that email, a temporary password will be sent.",
    }


@router.post("/change-password")
async def change_password(
    data: ChangePasswordRequest,
    user: User = Depends(require_user),
    db: AsyncSession = Depends(get_db),
):
    """Self-serve password change. Requires the current (old) password as
    proof — defends against stolen sessions, and doubles as the input the
    forced-first-login flow needs (user types the temp password as 'old').

    On success: hashes + stores the new password, clears the
    `must_change_password` flag, promotes invited users to active, returns
    200. JWT is intentionally NOT rotated in v1 — see
    docs/USERS_AND_ROLES.md §10 Phase 4 for the token-revocation follow-up.
    """
    if not await verify_password_async(data.old_password, user.hashed_password or ""):
        raise HTTPException(401, "Current password is incorrect")
    if len(data.new_password) < MIN_PASSWORD_LENGTH:
        raise HTTPException(400, f"New password must be at least {MIN_PASSWORD_LENGTH} characters")
    if data.new_password == data.old_password:
        raise HTTPException(400, "New password must be different from the current password")

    user.hashed_password = await hash_password_async(data.new_password)
    user.must_change_password = False
    if account_status_value(user) == UserAccountStatus.invited.value:
        apply_account_status(user, UserAccountStatus.active.value)
    await db.commit()
    return {
        "message": "Password changed",
        "must_change_password": False,
        "status": account_status_value(user),
    }
