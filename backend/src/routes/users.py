import asyncio
import uuid
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, EmailStr

from src.email_utils import send_temp_password_email
from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from src.database import get_db
from src.models import Branch, Role, User, UserBranch, UserAccountStatus, apply_account_status
from src.pagination import normalize_limit, normalize_skip, paged_list, pagination_from_page, resolve_sort
from src.routes._serializers import attach_branch_ids, serialize_user
from src.security import hash_password_async, require_perm, current_user, enforce_branch_access
from src.services.audit_service import add_audit_log
from src.user_credentials import generate_temp_password, generate_username, unique_username

router = APIRouter()

# Length of an auto-generated temp password (URL-safe base64 chars ≈ 12 chars
# from 9 bytes ≈ 72 bits of entropy — plenty for a one-use credential that
# expires on first login).
class UserCreate(BaseModel):
    name: str
    # EmailStr enforces RFC-5322-ish syntax + checks deliverability via
    # email-validator. Same type used in LoginRequest so the create + login
    # paths agree on what counts as a valid address. Direct API callers
    # (curl / scripts) sending a malformed email get a 422 from FastAPI
    # before the handler runs.
    email: Optional[EmailStr] = None
    username: Optional[str] = None
    # `role` is the legacy enum string ("cashier", ...). `role_id` is the new
    # FK. Either is accepted on create/update; if both are provided role_id
    # wins. See docs/USERS_AND_ROLES.md §5.2 (role kept as cache for one cycle).
    role: Optional[str] = None
    role_id: Optional[str] = None
    # DEPRECATED for new clients — primary branch is now derived as the first
    # element of `branch_ids`. Still accepted as a single-branch shorthand
    # (older clients) and mirrored into branch_ids on save.
    branch_id: Optional[str] = None
    # Multi-branch assignment (2026-05-18). Empty list + all_branches=False
    # is rejected — caller must either tick all_branches OR pick at least one.
    branch_ids: Optional[List[str]] = None
    all_branches: bool = False
    # If omitted (or empty), the server generates a cryptographically random
    # temp password and returns it in the create response so the admin can
    # share it with the new user. Either way, the user is created as
    # status=invited with must_change_password=True and forced to change
    # on first login — status becomes active only after that password change.
    password: Optional[str] = None


class UserUpdate(BaseModel):
    """Typed update body. Only fields a client is allowed to change end up
    here — `data: dict` + setattr would let a client write `hashed_password`
    or `active` directly via the same endpoint. `password`, `role`/`role_id`
    are accepted and routed through the same hashing / role-resolution paths
    as `create_user`."""
    name: Optional[str] = None
    # Same EmailStr gate as UserCreate when provided. Optional so PATCHes
    # that don't touch the email field still work.
    email: Optional[EmailStr] = None
    role: Optional[str] = None
    role_id: Optional[str] = None
    branch_id: Optional[str] = None
    branch_ids: Optional[List[str]] = None
    all_branches: Optional[bool] = None
    password: Optional[str] = None
    avatar: Optional[str] = None


async def _assign_branches(
    db: AsyncSession,
    user: User,
    *,
    all_branches: bool,
    branch_ids: Optional[List[str]],
    legacy_single_branch_id: Optional[str] = None,
) -> None:
    """Idempotently set a user's branch assignment.

    Resolves three input shapes from the request:
      1. `all_branches=True` → user has access to every branch. `branch_id`
         is cleared, `user_branches` rows are deleted.
      2. `branch_ids=[...]` → explicit multi-branch list. `branch_id` mirrors
         the first item; `user_branches` is replaced.
      3. Only `legacy_single_branch_id` given (older client that doesn't know
         about the multi-select) → treated as a single-element branch_ids list.

    Raises HTTPException(400) if the result would be ambiguous (no branches
    selected AND all_branches=False), or if any referenced branch_id is
    unknown.
    """
    # Coalesce branch_ids from either the new field or the legacy single-id
    # shorthand. Strip falsy + dedupe while preserving order (admin's pick of
    # primary).
    ids: List[str] = []
    seen: set[str] = set()
    for bid in list(branch_ids or []) + ([legacy_single_branch_id] if legacy_single_branch_id else []):
        if not bid or bid in seen:
            continue
        ids.append(bid)
        seen.add(bid)

    if all_branches:
        user.all_branches = True
        rows = (await db.execute(select(Branch.id).order_by(Branch.id))).scalars().all()
        available_ids = list(rows)
        if not available_ids:
            await db.execute(delete(UserBranch).where(UserBranch.user_id == user.id))
            return

        await db.execute(delete(UserBranch).where(UserBranch.user_id == user.id))
        for bid in available_ids:
            db.add(UserBranch(user_id=user.id, branch_id=bid))
        return

    if not ids:
        # NB: the UI no longer exposes the all_branches=True path (removed
        # 2026-05-18 sixth session) — admins always pick an explicit list.
        # The backend still accepts all_branches=True for any older client
        # or direct API consumer, hence the conditional above; this error
        # only fires when neither route was taken.
        raise HTTPException(400, "Pick at least one branch")

    # Validate every id exists. Single round-trip — `branches` is small.
    rows = (await db.execute(select(Branch.id).where(Branch.id.in_(ids)))).scalars().all()
    valid = set(rows)
    missing = [b for b in ids if b not in valid]
    if missing:
        raise HTTPException(400, f"Unknown branch_id(s): {', '.join(missing)}")

    user.all_branches = False
    # Keep the new multi-branch assignment source of truth in user_branches.
    # The legacy users.branch_id column is no longer written for new/updated users.
    # Replace the join rows wholesale (small table, simpler than diffing).
    await db.execute(delete(UserBranch).where(UserBranch.user_id == user.id))
    for bid in ids:
        db.add(UserBranch(user_id=user.id, branch_id=bid))


async def _resolve_role(
    db: AsyncSession, role_id: Optional[str], role_key: Optional[str]
) -> tuple[Optional[str], Optional[str]]:
    """Returns (role_id, legacy_role_key). One or both may be None.

    If role_id is given and the row exists → returns both.
    If only role_key is given → looks up the matching system role's id.
    """
    if role_id:
        role = (await db.execute(select(Role).where(Role.id == role_id))).scalar_one_or_none()
        if not role:
            raise HTTPException(400, f"Unknown role_id: {role_id}")
        return role.id, role.key
    if role_key:
        role = (await db.execute(select(Role).where(Role.key == role_key))).scalar_one_or_none()
        # Accept the legacy key even if no Role row exists yet (pre-seed boot);
        # role_id will simply stay null until the next backfill.
        return (role.id if role else None), role_key
    return None, None


@router.get("/", dependencies=[Depends(require_perm("users.view"))])
async def list_users(
    sort_by: Optional[str] = None,
    sort_order: Optional[str] = "asc",
    page_no: Optional[int] = Query(None, ge=1),
    per_page: Optional[int] = Query(None, ge=1, le=500),
    skip: Optional[int] = Query(None, ge=0),
    limit: Optional[int] = Query(None, ge=1, le=500),
    db: AsyncSession = Depends(get_db),
):
    if page_no is not None or per_page is not None:
        _, pp, sk, lim = pagination_from_page(page_no, per_page)
    else:
        sk = normalize_skip(skip)
        lim = normalize_limit(limit)
    total = int((await db.execute(select(func.count(User.id)))).scalar() or 0)
    sort_expr = resolve_sort(
        sort_by,
        sort_order,
        {
            "name": User.name,
            "email": User.email,
            "role": User.role,
            "branch_id": User.branch_id,
            "active": User.active,
            "status": User.status,
            "created_at": User.created_at,
            "last_login": User.last_login,
        },
        default_key="name",
        default_order="asc",
    )
    result = await db.execute(select(User).order_by(sort_expr).offset(sk).limit(lim))
    users = result.scalars().all()
    items = [serialize_user(u) for u in users]
    await attach_branch_ids(db, items)
    return paged_list(items, total, sk, lim)

@router.post("/", status_code=201, dependencies=[Depends(require_perm("users.create"))])
async def create_user(
    data: UserCreate,
    db: AsyncSession = Depends(get_db),
    request: Request = None,
    user: User = Depends(current_user),
):
    normalized_email = str(data.email).lower() if data.email else None
    if normalized_email:
        existing = (await db.execute(select(User).where(User.email == normalized_email))).scalar_one_or_none()
        if existing:
            raise HTTPException(409, "A user with this email already exists")
    rid, rkey = await _resolve_role(db, data.role_id, data.role)

    # Use admin-supplied password if given, else generate one. The plaintext
    # is included in the response (one-time, post-create) so the admin can
    # share it with the new user out of band.
    username_base = (data.username or "").strip().lower() or generate_username(data.name)

    async def username_exists(candidate: str) -> bool:
        return (await db.execute(select(User.id).where(User.username == candidate))).scalar_one_or_none() is not None

    username = await unique_username(username_base, username_exists)
    temp_password = (data.password or "").strip() or generate_temp_password()

    u = User(
        id=str(uuid.uuid4()),
        name=data.name,
        email=normalized_email,
        username=username,
        hashed_password=await hash_password_async(temp_password),
        role=rkey or "cashier",
        role_id=rid,
        active=True,
        status=UserAccountStatus.invited.value,
        must_change_password=True,
    )
    db.add(u)
    # Validate the admin may assign the requested branches before flushing
    if not data.all_branches:
        if data.branch_ids:
            for bid in data.branch_ids:
                await enforce_branch_access(bid, user=user, db=db)
        elif data.branch_id:
            await enforce_branch_access(data.branch_id, user=user, db=db)

    # Need to flush so the FK in user_branches can reference u.id without
    # committing the half-built record.
    await db.flush()
    await _assign_branches(
        db, u,
        all_branches=data.all_branches,
        branch_ids=data.branch_ids,
        legacy_single_branch_id=data.branch_id,
    )
    await db.commit()
    await db.refresh(u)

    add_audit_log(
        db,
        action="User created",
        module="Settings",
        reference_id=u.id,
        detail=f"Created user {u.name} ({u.email or 'without email'})",
        user=user,
        request=request,
        metadata={
            "name": u.name,
            "email": u.email,
            "created_without_email": u.email is None,
            "username": u.username,
            "role": u.role,
            "role_id": u.role_id,
            "branch_ids": data.branch_ids,
            "all_branches": data.all_branches,
        },
    )
    await db.commit()

    payload = serialize_user(u)
    await attach_branch_ids(db, [payload])

    if normalized_email:
        try:
            await asyncio.to_thread(
                send_temp_password_email,
                normalized_email,
                temp_password,
                first_name=data.name,
                welcome=True,
            )
        except Exception:
            # Don't fail user creation if email sending is temporarily broken.
            pass

    return {
        **payload,
        "username": u.username,
        "temporary_password": temp_password,
        "message": (
            "The new user has been emailed a temporary password."
            if normalized_email
            else "Save these credentials now. They will not be shown again."
        ),
    }


@router.patch("/{user_id}", dependencies=[Depends(require_perm("users.edit"))])
async def update_user(
    user_id: str,
    data: UserUpdate,
    db: AsyncSession = Depends(get_db),
    request: Request = None,
    user: User = Depends(current_user),
):
    result = await db.execute(select(User).where(User.id == user_id))
    u = result.scalar_one_or_none()
    if not u:
        raise HTTPException(404, "User not found")

    payload = data.model_dump(exclude_unset=True)
    # Resolve role_id / role together so they stay consistent.
    if "role_id" in payload or "role" in payload:
        rid, rkey = await _resolve_role(db, payload.pop("role_id", None), payload.pop("role", None))
        if rid is not None or rkey is not None:
            u.role_id = rid
            if rkey is not None:
                u.role = rkey

    if "password" in payload:
        pw = payload.pop("password")
        if pw:
            u.hashed_password = await hash_password_async(pw)

    # Branch assignment touches multiple columns + the join table. Only run
    # if the client actually sent something branch-related (otherwise we'd
    # nuke existing rows on a name-only edit).
    branch_fields_sent = (
        "branch_ids" in payload or "all_branches" in payload or "branch_id" in payload
    )
    if branch_fields_sent:
        # Enforce the operator may assign the requested branches
        all_branches_val = bool(payload.get("all_branches", False))
        branch_ids_val = payload.get("branch_ids", None)
        legacy_branch_id = payload.get("branch_id", None)
        if not all_branches_val:
            if branch_ids_val:
                for bid in branch_ids_val:
                    await enforce_branch_access(bid, user=user, db=db)
            elif legacy_branch_id:
                await enforce_branch_access(legacy_branch_id, user=user, db=db)

        await _assign_branches(
            db, u,
            all_branches=bool(payload.pop("all_branches", False)),
            branch_ids=payload.pop("branch_ids", None),
            legacy_single_branch_id=payload.pop("branch_id", None),
        )

    if "email" in payload:
        payload["email"] = str(payload["email"]).lower() if payload["email"] else None
        if payload["email"]:
            existing = (
                await db.execute(
                    select(User)
                    .where(User.email == payload["email"], User.id != user_id)
                )
            ).scalar_one_or_none()
            if existing:
                raise HTTPException(409, "A user with this email already exists")

    for k, v in payload.items():
        setattr(u, k, v)

    add_audit_log(
        db,
        action="User updated",
        module="Settings",
        reference_id=u.id,
        detail=f"Updated user {u.name} ({u.email})",
        user=user,
        request=request,
        metadata=payload,
    )

    await db.commit()
    return {"message": "Updated"}


@router.post("/{user_id}/reset-password", dependencies=[Depends(require_perm("users.edit"))])
async def reset_user_password(
    user_id: str,
    db: AsyncSession = Depends(get_db),
    request: Request = None,
    user: User = Depends(current_user),
):
    role_key = user.role.value if hasattr(user.role, "value") else str(user.role)
    if role_key != "super_admin" and user.role_id != "role-super-admin":
        raise HTTPException(status_code=403, detail="Only super administrators can reset passwords")

    result = await db.execute(select(User).where(User.id == user_id))
    u = result.scalar_one_or_none()
    if not u:
        raise HTTPException(404, "User not found")

    temp_password = generate_temp_password()
    u.hashed_password = await hash_password_async(temp_password)
    u.must_change_password = True
    apply_account_status(u, UserAccountStatus.invited.value)

    add_audit_log(
        db,
        action="User password reset",
        module="Settings",
        reference_id=u.id,
        detail=f"Administrator reset password for {u.name} ({u.email or u.username})",
        user=user,
        request=request,
        metadata={"reset_without_email": u.email is None, "username": u.username},
    )
    await db.commit()

    return {
        "message": "Password reset. Securely provide the temporary password to the user.",
        "username": u.username,
        "temporary_password": temp_password,
    }


@router.patch("/{user_id}/toggle", dependencies=[Depends(require_perm("users.edit"))])
async def toggle_user(
    user_id: str,
    db: AsyncSession = Depends(get_db),
    request: Request = None,
    user: User = Depends(current_user),
):
    result = await db.execute(select(User).where(User.id == user_id))
    u = result.scalar_one_or_none()
    if not u:
        raise HTTPException(404, "User not found")
    if u.active:
        apply_account_status(u, UserAccountStatus.inactive.value)
    else:
        # Restore invited if they still owe a first password change; otherwise
        # they were a fully-activated user being turned back on.
        next_status = (
            UserAccountStatus.invited.value
            if u.must_change_password
            else UserAccountStatus.active.value
        )
        apply_account_status(u, next_status)
    add_audit_log(
        db,
        action="User status toggled",
        module="Settings",
        reference_id=u.id,
        detail=f"Set user {u.name} ({u.email}) status={u.status} active={u.active}",
        user=user,
        request=request,
        metadata={"active": u.active, "status": u.status},
    )
    await db.commit()
    return {"active": u.active, "status": u.status}
