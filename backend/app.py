"""Yulya Studio API. User projects are stored as inert browser assets and executed only on the isolated play origin."""
from __future__ import annotations

import asyncio
import base64
import copy
import hashlib
import hmac
import html as html_lib
import json
import logging
import math
import os
import re
import secrets
import shutil
import tempfile
import time
import uuid
import weakref
import zipfile
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Literal
from urllib.parse import quote
from xml.sax.saxutils import escape as xml_escape

import httpx
from argon2 import PasswordHasher
from argon2.exceptions import VerifyMismatchError
from cryptography.fernet import InvalidToken
from dotenv import load_dotenv
from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, StreamingResponse
from pydantic import BaseModel, Field, field_validator
from pymongo import AsyncMongoClient, ReturnDocument
from pymongo.errors import DuplicateKeyError
from starlette.background import BackgroundTask
from starlette.middleware.trustedhost import TrustedHostMiddleware

from backend.ai_tools import (
    DEFAULT_WATERFALL_MODELS,
    analyze_project_diagnostics,
    apply_search_replace,
    build_thinking_config,
    extract_project_outline,
    fetch_all_chat_models,
    generate_image_nano_banana,
    generate_tts_gemini,
    normalize_model_id,
    normalize_waterfall,
    parse_data_url_image,
    pick_best_chat_model,
    safe_url_fetch,
    vision_broker,
)
from backend.ai_prompts import build_studio_system_prompt
from backend.ai_providers import (
    ACTIVE_PROVIDER_IDS,
    DEFAULT_ANTHROPIC_API_BASE,
    DEFAULT_ANTHROPIC_API_VERSION,
    DEFAULT_OPENAI_API_BASE,
    NON_LEGACY_FINGERPRINT_PROVIDERS,
    SUPPORTED_PROVIDERS,
    anthropic_headers,
    anthropic_history_supports_thinking,
    build_available_agents_catalog,
    build_claude_thinking_config,
    build_openai_reasoning_config,
    canonical_history_to_anthropic,
    canonical_history_to_gemini,
    canonical_history_to_openai,
    claude_safe_max_tokens,
    default_model_for_provider,
    default_waterfall_for_connected_providers,
    execute_delegated_agent_task,
    fetch_all_anthropic_models,
    fetch_all_connected_models,
    fetch_all_openai_models,
    format_tools_for_provider,
    gemini_declarations_to_canonical,
    generate_audio_openai,
    generate_image_openai,
    get_connected_providers_map,
    is_openai_reasoning_model,
    list_providers_summary,
    openai_headers,
    openai_safe_max_output_tokens,
    parse_provider_model,
    perform_openai_web_search,
    pick_best_multi_provider_model,
    provider_display_name,
    resolve_user_provider_key,
)
from backend.security import (
    ALLOWED_EXTENSIONS,
    BINARY_ASSET_EXTENSIONS,
    TEXT_EXTENSIONS,
    KeyCipher,
    allowed_trusted_hosts,
    app_security_headers,
    build_sandbox_bridge_html,
    client_ip,
    extract_hostname,
    game_security_headers,
    request_host,
    resolve_play_origin,
    safe_relative_path,
    verify_google_credential_local,
)
from backend.templates_data import build_template_files, get_templates_catalog

if os.getenv("YULYA_SKIP_DOTENV", "").lower() != "true":
    load_dotenv()

APP_ENV = (os.getenv("APP_ENV", "development") or "development").strip().lower()
IS_DEV_OR_TEST = APP_ENV in {"development", "test"}
IS_PRODUCTION = not IS_DEV_OR_TEST
APP_ORIGIN = os.getenv("APP_ORIGIN", "http://localhost:5173").rstrip("/")
API_ORIGIN = os.getenv("API_ORIGIN", "http://localhost:8000").rstrip("/")
PLAY_ORIGIN = resolve_play_origin(APP_ENV, APP_ORIGIN, os.getenv("PLAY_ORIGIN", ""))
APP_HOST = extract_hostname(APP_ORIGIN)
API_HOST = extract_hostname(API_ORIGIN)
PLAY_HOST = extract_hostname(PLAY_ORIGIN)
IS_SEPARATE_PLAY_ORIGIN = bool(PLAY_HOST and PLAY_HOST != APP_HOST and PLAY_HOST != API_HOST)

COOKIE_SECURE = os.getenv("COOKIE_SECURE", "true" if IS_PRODUCTION else "false").lower() == "true"
COOKIE_NAME = "__Host-yulya_session" if COOKIE_SECURE else "yulya_session"
LEGACY_COOKIE_NAME = "yulya_session"

SESSION_SECRET = os.getenv("SESSION_SECRET", "")
KEY_ENCRYPTION_SECRET = os.getenv("API_KEY_ENCRYPTION_SECRET", "") or os.getenv("FERNET_KEY", "")
KEY_ENCRYPTION_SECRET_PREVIOUS = os.getenv("API_KEY_ENCRYPTION_SECRET_PREVIOUS", "")
KEY_HMAC_SECRET = os.getenv("API_KEY_HMAC_SECRET", "")
PREVIEW_TOKEN_SECRET = os.getenv("PREVIEW_TOKEN_SECRET", "")
if IS_DEV_OR_TEST:
    SESSION_SECRET = SESSION_SECRET or secrets.token_urlsafe(48)
    KEY_ENCRYPTION_SECRET = KEY_ENCRYPTION_SECRET or base64.urlsafe_b64encode(hashlib.sha256(b"yulya-local-development-key").digest()).decode()
    KEY_HMAC_SECRET = KEY_HMAC_SECRET or "yulya-local-development-hmac"
    PREVIEW_TOKEN_SECRET = PREVIEW_TOKEN_SECRET or "yulya-local-development-preview"

MONGODB_URI = os.getenv("MONGODB_URI", "")
DATABASE_NAME = os.getenv("MONGODB_DATABASE", "") or os.getenv("DB_NAME", "") or "yulya_studio"
GEMINI_API_BASE = os.getenv("GEMINI_API_BASE", "https://generativelanguage.googleapis.com/v1beta").rstrip("/")
ANTHROPIC_API_BASE = os.getenv("ANTHROPIC_API_BASE", DEFAULT_ANTHROPIC_API_BASE).rstrip("/")
ANTHROPIC_API_VERSION = os.getenv("ANTHROPIC_API_VERSION", DEFAULT_ANTHROPIC_API_VERSION)
OPENAI_API_BASE = os.getenv("OPENAI_API_BASE", DEFAULT_OPENAI_API_BASE).rstrip("/")
GOOGLE_CLIENT_ID = os.getenv("GOOGLE_CLIENT_ID", "317604926106-n8ktfn1aplm9tkfuoe9fgdlgre18frab.apps.googleusercontent.com")
MAX_PROJECTS_PER_USER = max(1, int(os.getenv("MAX_PROJECTS_PER_USER", "25")))
MAX_PROJECT_STORAGE_BYTES = 50 * 1024 * 1024
MAX_SINGLE_FILE_BYTES = 5 * 1024 * 1024

RESERVED_NAMES = {
    "api", "auth", "studio", "profile", "settings", "assets", "static", "play", "og",
    "admin", "health", "setup-profile", "docs", "terms", "privacy", "legal",
    "arcade", "templates", "login", "register", "verify-email", "reset-password", "not-found",
}
USERNAME_RE = re.compile(r"^[a-z0-9_]{3,24}$")
SLUG_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$")
PH = PasswordHasher()
_ARGON_SEM = asyncio.Semaphore(2)
_DUMMY_PASSWORD_HASH = PH.hash("yulya-dummy-timing-shield-2026")
logger = logging.getLogger("yulya.api")
key_cipher = KeyCipher(KEY_ENCRYPTION_SECRET, KEY_ENCRYPTION_SECRET_PREVIOUS)


async def _hash_password(password: str) -> str:
    """Offload CPU/memory-heavy Argon2id hashing off the asyncio event loop with bounded concurrency."""
    async with _ARGON_SEM:
        return await asyncio.to_thread(PH.hash, password)


async def _verify_password(hashed: str, password: str) -> bool:
    """Offload Argon2id verification off the event loop with bounded concurrency."""
    async with _ARGON_SEM:
        try:
            await asyncio.to_thread(PH.verify, hashed, password)
            return True
        except VerifyMismatchError:
            return False
        except Exception:
            return False


if IS_PRODUCTION:
    for env_name, value in (
        ("SESSION_SECRET", SESSION_SECRET),
        ("API_KEY_ENCRYPTION_SECRET", KEY_ENCRYPTION_SECRET),
        ("API_KEY_HMAC_SECRET", KEY_HMAC_SECRET),
        ("PREVIEW_TOKEN_SECRET", PREVIEW_TOKEN_SECRET),
        ("MONGODB_URI", MONGODB_URI),
    ):
        if not value or "replace-with" in value.lower() or "placeholder" in value.lower() or (env_name.endswith("SECRET") and len(value) < 32):
            raise RuntimeError(f"{env_name} must be configured with a production secret/value")
    for env_name in ("APP_ORIGIN", "API_ORIGIN"):
        val = os.getenv(env_name, "")
        if not val:
            raise RuntimeError(f"{env_name} must be configured for production")
        if "localhost" in val.lower() or "example.com" in val.lower():
            raise RuntimeError(f"{env_name} must use the configured production origin")
    if not COOKIE_SECURE:
        raise RuntimeError("COOKIE_SECURE must be true in production")
    if not IS_SEPARATE_PLAY_ORIGIN:
        raise RuntimeError("PLAY_ORIGIN must be a distinct sandbox origin from APP_ORIGIN/API_ORIGIN in production")


COLLECTIONS = (
    "users",
    "sessions",
    "projects",
    "files",
    "email_codes",
    "password_resets",
    "conversations",
    "conversation_turns",
    "rate_limits",
    "game_likes",
    "game_comments",
    "game_scores",
    "abuse_reports",
)


class DeleteResultStub:
    def __init__(self, deleted_count: int) -> None:
        self.deleted_count = deleted_count


class Store:
    def __init__(self) -> None:
        self.mongo: AsyncMongoClient | None = None
        self.db: Any = None
        self.memory: dict[str, dict[str, dict[str, Any]]] = {n: {} for n in COLLECTIONS}

    async def _migrate_partial_unique_indexes(self) -> None:
        """Replace legacy sparse=True unique indexes with partialFilterExpression so absent/null fields never collide (SEC-02)."""
        assert self.db is not None
        users_col = self.db.users
        # Clean ONLY explicit BSON null values (never touch docs simply missing the field!)
        await users_col.update_many({"username": {"$type": "null"}}, {"$unset": {"username": ""}})
        await users_col.update_many({"api_key_fingerprint": {"$type": "null"}}, {"$unset": {"api_key_fingerprint": ""}})
        await users_col.update_many({"google_id": {"$type": "null"}}, {"$unset": {"google_id": ""}})
        provider_fp_fields = tuple(f"provider_keys.{pid}.fingerprint" for pid in NON_LEGACY_FINGERPRINT_PROVIDERS)
        for pfield in provider_fp_fields:
            await users_col.update_many({pfield: {"$type": "null"}}, {"$unset": {pfield: ""}})
        existing = await users_col.index_information()
        for field in ("email_norm", "username", "google_id", "api_key_fingerprint", *provider_fp_fields):
            idx_name = f"{field}_1"
            desired_pfe = {field: {"$type": "string"}}
            info = existing.get(idx_name)
            if info and (info.get("sparse") or info.get("partialFilterExpression") != desired_pfe):
                try:
                    await users_col.drop_index(idx_name)
                    logger.info("Dropped legacy/mismatched index users.%s", idx_name)
                except Exception as exc:
                    logger.warning("Could not drop legacy index users.%s: %s", idx_name, exc)
            await users_col.create_index(
                field,
                unique=True,
                partialFilterExpression=desired_pfe,
            )

    async def start(self) -> None:
        if MONGODB_URI:
            self.mongo = AsyncMongoClient(MONGODB_URI, serverSelectionTimeoutMS=6000)
            await self.mongo.admin.command("ping")
            self.db = self.mongo[DATABASE_NAME]
            await self._migrate_partial_unique_indexes()
            await self.db.users.create_index("id", unique=True)
            await self.db.sessions.create_index("token_hash", unique=True)
            await self.db.sessions.create_index("expires_at", expireAfterSeconds=0)
            await self.db.sessions.create_index("user_id")
            await self.db.projects.create_index("id", unique=True)
            await self.db.projects.create_index([("username", 1), ("slug", 1)], unique=True)
            await self.db.projects.create_index([("visibility", 1), ("updated_at", -1)])
            await self.db.projects.create_index([("owner_id", 1), ("updated_at", -1)])
            await self.db.projects.create_index([("username", 1), ("visibility", 1), ("plays", -1)])
            await self.db.projects.create_index("owner_id")
            # Backfill lightweight has_thumbnail flag so list/gallery/profile queries never fetch base64 blobs
            await self.db.projects.update_many(
                {"has_thumbnail": {"$exists": False}, "thumbnail": {"$type": "string", "$ne": ""}},
                {"$set": {"has_thumbnail": True}},
            )
            await self.db.projects.update_many(
                {"has_thumbnail": {"$exists": False}},
                {"$set": {"has_thumbnail": False}},
            )
            await self.db.files.create_index([("project_id", 1), ("path", 1)], unique=True)
            await self.db.files.create_index([("owner_id", 1), ("project_id", 1)])
            await self.db.email_codes.create_index("email_norm")
            await self.db.email_codes.create_index("expires_at", expireAfterSeconds=0)
            await self.db.password_resets.create_index("email_norm")
            await self.db.password_resets.create_index("expires_at", expireAfterSeconds=0)
            await self.db.conversations.create_index([("project_id", 1), ("created_at", -1)])
            await self.db.conversations.create_index([("owner_id", 1), ("project_id", 1)])
            await self.db.conversation_turns.create_index([("owner_id", 1), ("project_id", 1), ("created_at", -1)])
            await self.db.conversation_turns.create_index("id")
            await self.db.rate_limits.create_index("expires_at", expireAfterSeconds=0)
            await self.db.game_likes.create_index([("project_id", 1), ("user_id", 1)], unique=True)
            await self.db.game_likes.create_index("user_id")
            await self.db.game_comments.create_index([("project_id", 1), ("created_at", -1)])
            await self.db.game_comments.create_index("id")
            await self.db.game_comments.create_index("user_id")
            await self.db.game_scores.create_index([("project_id", 1), ("score", -1)])
            await self.db.game_scores.create_index("user_id")
            await self.db.abuse_reports.create_index([("project_id", 1), ("created_at", -1)])
            await self.db.abuse_reports.create_index("reporter_id")

    async def close(self) -> None:
        if self.mongo:
            await self.mongo.close()

    def collection(self, name: str):
        if name not in self.memory:
            self.memory[name] = {}
        return self.db[name] if self.db is not None else MemoryCollection(self.memory[name], name=name)


class MemoryCollection:
    """Async in-memory collection adapter matching PyMongo semantics for local dev & tests."""

    _TTL_COLLECTIONS = {"sessions", "email_codes", "password_resets", "rate_limits"}

    def __init__(self, data: dict[str, dict[str, Any]], name: str = "") -> None:
        self.data = data
        self.name = name

    def _prune_expired(self) -> None:
        if self.name not in self._TTL_COLLECTIONS or not self.data:
            return
        now = datetime.now(timezone.utc)
        expired_keys = [
            k for k, v in self.data.items()
            if isinstance(v.get("expires_at"), datetime) and v["expires_at"] <= now
        ]
        for k in expired_keys:
            self.data.pop(k, None)

    async def find_one(self, query: dict[str, Any], projection: dict[str, int] | None = None) -> dict[str, Any] | None:
        self._prune_expired()
        row = next((copy.deepcopy(v) for v in self.data.values() if _matches(v, query)), None)
        if row and projection:
            row = _apply_projection(row, projection)
        return row

    async def insert_one(self, doc: dict[str, Any]) -> None:
        self._prune_expired()
        stored = copy.deepcopy(doc)
        key = str(stored.get("_id") or uuid.uuid4())
        stored["_id"] = key
        # Partial unique emulation matching PyMongo indexes
        if self.name == "users":
            provider_fp_fields = tuple(f"provider_keys.{pid}.fingerprint" for pid in NON_LEGACY_FINGERPRINT_PROVIDERS)
            for field in ("id", "email_norm", "username", "google_id", "api_key_fingerprint", *provider_fp_fields):
                val = _get_nested(stored, field)
                if isinstance(val, str) and any(_get_nested(other, field) == val for other in self.data.values()):
                    raise DuplicateKeyError(f"duplicate value for {field}")
        elif self.name == "projects":
            u, s = stored.get("username"), stored.get("slug")
            if u and s and any(other.get("username") == u and other.get("slug") == s for other in self.data.values()):
                raise DuplicateKeyError("duplicate (username, slug)")
        elif self.name == "files":
            pid, p = stored.get("project_id"), stored.get("path")
            if pid and p and any(other.get("project_id") == pid and other.get("path") == p for other in self.data.values()):
                raise DuplicateKeyError("duplicate (project_id, path)")
        elif self.name == "game_likes":
            pid, uid = stored.get("project_id"), stored.get("user_id")
            if pid and uid and any(other.get("project_id") == pid and other.get("user_id") == uid for other in self.data.values()):
                raise DuplicateKeyError("duplicate (project_id, user_id)")
        self.data[key] = stored

    async def update_one(self, query: dict[str, Any], update: dict[str, Any], upsert: bool = False) -> None:
        self._prune_expired()
        doc = next((v for v in self.data.values() if _matches(v, query)), None)
        if doc is None and upsert:
            doc = {k: copy.deepcopy(v) for k, v in query.items() if not k.startswith("$") and not isinstance(v, dict)}
            doc["_id"] = str(doc.get("_id") or uuid.uuid4())
            self.data[doc["_id"]] = doc
        if doc is not None:
            _apply_update(doc, update, self.data, self.name)

    async def update_many(self, query: dict[str, Any], update: dict[str, Any]) -> None:
        self._prune_expired()
        for doc in list(self.data.values()):
            if _matches(doc, query):
                _apply_update(doc, update, self.data, self.name)

    async def find_one_and_update(
        self,
        query: dict[str, Any],
        update: dict[str, Any],
        upsert: bool = False,
        return_document: Any = None,
        projection: dict[str, int] | None = None,
        sort: list[tuple[str, int]] | None = None,
    ) -> dict[str, Any] | None:
        self._prune_expired()
        matches = [v for v in self.data.values() if _matches(v, query)]
        if sort and len(matches) > 1:
            for k, d in reversed(sort):
                matches.sort(key=lambda x: MemoryCursor._sort_key(x, k), reverse=d < 0)
        doc = matches[0] if matches else None
        if doc is None and not upsert:
            return None
        if doc is None and upsert:
            doc = {k: copy.deepcopy(v) for k, v in query.items() if not k.startswith("$") and not isinstance(v, dict)}
            doc["_id"] = str(doc.get("_id") or uuid.uuid4())
            self.data[doc["_id"]] = doc
        before = copy.deepcopy(doc)
        _apply_update(doc, update, self.data, self.name)
        result = copy.deepcopy(doc) if return_document == ReturnDocument.AFTER else before
        return _apply_projection(result, projection) if (result is not None and projection) else result

    async def delete_one(self, query: dict[str, Any]) -> DeleteResultStub:
        self._prune_expired()
        key = next((k for k, v in self.data.items() if _matches(v, query)), None)
        if key is not None:
            self.data.pop(key, None)
            return DeleteResultStub(1)
        return DeleteResultStub(0)

    async def delete_many(self, query: dict[str, Any]) -> DeleteResultStub:
        self._prune_expired()
        keys = [k for k, v in self.data.items() if _matches(v, query)]
        for key in keys:
            self.data.pop(key, None)
        return DeleteResultStub(len(keys))

    def find(self, query: dict[str, Any], projection: dict[str, int] | None = None):
        self._prune_expired()
        rows = [copy.deepcopy(v) for v in self.data.values() if _matches(v, query)]
        if projection:
            rows = [_apply_projection(r, projection) for r in rows]
        return MemoryCursor(rows)

    async def count_documents(self, query: dict[str, Any]) -> int:
        self._prune_expired()
        return sum(1 for v in self.data.values() if _matches(v, query))


def _get_nested(doc: dict[str, Any], key: str) -> Any:
    if "." not in key:
        return doc.get(key)
    cur: Any = doc
    for part in key.split("."):
        if not isinstance(cur, dict) or part not in cur:
            return None
        cur = cur[part]
    return cur


def _has_nested(doc: dict[str, Any], key: str) -> bool:
    if "." not in key:
        return key in doc
    cur: Any = doc
    for part in key.split("."):
        if not isinstance(cur, dict) or part not in cur:
            return False
        cur = cur[part]
    return True


def _set_nested(doc: dict[str, Any], key: str, value: Any) -> None:
    if "." not in key:
        doc[key] = value
        return
    parts = key.split(".")
    target = doc
    for p in parts[:-1]:
        if not isinstance(target.get(p), dict):
            target[p] = {}
        target = target[p]
    target[parts[-1]] = value


def _unset_nested(doc: dict[str, Any], key: str) -> None:
    if "." not in key:
        doc.pop(key, None)
        return
    parts = key.split(".")
    target = doc
    for p in parts[:-1]:
        if not isinstance(target.get(p), dict):
            return
        target = target[p]
    target.pop(parts[-1], None)


def _apply_update(doc: dict[str, Any], update: dict[str, Any], all_docs: dict[str, dict[str, Any]], collection_name: str = "") -> None:
    updates = update.get("$set", {})
    if collection_name == "users":
        provider_fp_fields = tuple(f"provider_keys.{pid}.fingerprint" for pid in NON_LEGACY_FINGERPRINT_PROVIDERS)
        for field in ("email_norm", "username", "google_id", "api_key_fingerprint", *provider_fp_fields):
            value = updates.get(field)
            if value is None and "." in field:
                # Also detect nested dict assignment like {"$set": {"provider_keys.anthropic": {"fingerprint": ...}}}
                parts = field.split(".")
                parent_key = ".".join(parts[:-1])
                parent_val = updates.get(parent_key)
                if isinstance(parent_val, dict):
                    value = parent_val.get(parts[-1])
            if isinstance(value, str) and any(other is not doc and _get_nested(other, field) == value for other in all_docs.values()):
                raise DuplicateKeyError(f"duplicate value for {field}")
    for k, v in updates.items():
        _set_nested(doc, k, v)
    for k in update.get("$unset", {}):
        _unset_nested(doc, k)
    for k, v in update.get("$inc", {}).items():
        if "." in k:
            parts = k.split(".")
            target = doc
            for p in parts[:-1]:
                if not isinstance(target.get(p), dict):
                    target[p] = {}
                target = target[p]
            target[parts[-1]] = target.get(parts[-1], 0) + v
        else:
            doc[k] = doc.get(k, 0) + v
    for k, v in update.get("$max", {}).items():
        if "." in k:
            parts = k.split(".")
            target = doc
            for p in parts[:-1]:
                if not isinstance(target.get(p), dict):
                    target[p] = {}
                target = target[p]
            target[parts[-1]] = max(target.get(parts[-1], 0), v)
        else:
            doc[k] = max(doc.get(k, 0), v)


def _apply_projection(doc: dict[str, Any], projection: dict[str, int]) -> dict[str, Any]:
    include_keys = {k for k, v in projection.items() if v == 1}
    exclude_keys = {k for k, v in projection.items() if v == 0}
    if include_keys:
        out = {k: v for k, v in doc.items() if k in include_keys or (k == "_id" and "_id" not in exclude_keys)}
        return out
    return {k: v for k, v in doc.items() if k not in exclude_keys}


class MemoryCursor:
    def __init__(self, rows: list[dict[str, Any]]) -> None:
        self.rows = rows

    @staticmethod
    def _sort_key(doc: dict[str, Any], field: str):
        val = doc.get(field)
        if val is None:
            return (0, 0, "")
        if isinstance(val, (int, float)):
            return (1, float(val), "")
        return (2, 0.0, str(val))

    def sort(self, key: Any, direction: int = 1):
        if isinstance(key, list):
            for k, d in reversed(key):
                self.rows.sort(key=lambda x: self._sort_key(x, k), reverse=d < 0)
        else:
            self.rows.sort(key=lambda x: self._sort_key(x, key), reverse=direction < 0)
        return self

    def skip(self, n: int):
        self.rows = self.rows[n:]
        return self

    def limit(self, n: int):
        self.rows = self.rows[:n]
        return self

    async def to_list(self, length: int):
        return self.rows[:length]


def _matches(doc: dict[str, Any], query: dict[str, Any]) -> bool:
    for key, value in query.items():
        if key == "$or" and isinstance(value, list):
            if not any(_matches(doc, clause) for clause in value):
                return False
            continue
        cur_val = _get_nested(doc, key)
        if isinstance(value, dict):
            if "$gt" in value and not (cur_val is not None and cur_val > value["$gt"]):
                return False
            if "$lt" in value and not (cur_val is not None and cur_val < value["$lt"]):
                return False
            if "$ne" in value and cur_val == value["$ne"]:
                return False
            if "$exists" in value:
                exists = _has_nested(doc, key)
                if bool(value["$exists"]) != exists:
                    return False
            if "$in" in value and cur_val not in value["$in"]:
                return False
            if "$type" in value:
                want_t = value["$type"]
                type_map = {
                    "null": cur_val is None and _has_nested(doc, key),
                    "string": isinstance(cur_val, str),
                    "bool": isinstance(cur_val, bool),
                    "int": isinstance(cur_val, int) and not isinstance(cur_val, bool),
                    "object": isinstance(cur_val, dict),
                    "array": isinstance(cur_val, list),
                }
                if not type_map.get(want_t, False):
                    return False
        elif cur_val != value:
            return False
    return True


store = Store()


class ProjectStorage:
    def __init__(self) -> None:
        self.endpoint = os.getenv("R2_ENDPOINT_URL", "")
        self.private_bucket = os.getenv("R2_PRIVATE_BUCKET", "yulya-private")
        self.public_bucket = os.getenv("R2_PUBLIC_BUCKET", "yulya-public")
        self.local_root = Path(os.getenv("LOCAL_STORAGE_DIR", ".local-data")).resolve()
        self.s3 = None
        if self.endpoint:
            import boto3  # Lazy-loaded only when R2 is configured (~50 MB RAM saved on Render Free)

            self.s3 = boto3.client(
                "s3",
                endpoint_url=self.endpoint,
                aws_access_key_id=os.getenv("R2_ACCESS_KEY_ID"),
                aws_secret_access_key=os.getenv("R2_SECRET_ACCESS_KEY"),
                region_name="auto",
            )

    @staticmethod
    def _relative(path: str) -> str:
        return safe_relative_path(path)

    def _key(self, project: dict[str, Any], path: str) -> str:
        if project["visibility"] == "public":
            return f"{project['username']}/{project['slug']}/{path}"
        return f"{project['owner_id']}/{project['id']}/{path}"

    def _bucket(self, project: dict[str, Any]) -> str:
        return self.public_bucket if project["visibility"] == "public" else self.private_bucket

    def get(self, project: dict[str, Any], path: str) -> bytes:
        rel = self._relative(path)
        bucket, key = self._bucket(project), self._key(project, rel)
        if self.s3:
            try:
                return self.s3.get_object(Bucket=bucket, Key=key)["Body"].read()
            except self.s3.exceptions.NoSuchKey:
                raise HTTPException(404, "File not found")
        target = (self.local_root / bucket / key).resolve()
        target.relative_to(self.local_root)
        if not target.is_file():
            raise HTTPException(404, "File not found")
        return target.read_bytes()

    def delete(self, project: dict[str, Any], path: str) -> None:
        rel = self._relative(path)
        bucket, key = self._bucket(project), self._key(project, rel)
        if self.s3:
            self.s3.delete_object(Bucket=bucket, Key=key)
        else:
            target = (self.local_root / bucket / key).resolve()
            target.relative_to(self.local_root)
            if target.is_file():
                target.unlink()

    def delete_project(self, project: dict[str, Any], files: list[dict[str, Any]]) -> None:
        for file in files:
            try:
                self.delete(project, file["path"])
            except Exception:
                pass
        if not self.s3:
            for b in (self.private_bucket, self.public_bucket):
                try:
                    dir1 = (self.local_root / b / project["owner_id"] / project["id"]).resolve()
                    dir1.relative_to(self.local_root)
                    if dir1.exists() and dir1.is_dir():
                        shutil.rmtree(dir1, ignore_errors=True)
                    if project.get("username") and project.get("slug"):
                        dir2 = (self.local_root / b / project["username"] / project["slug"]).resolve()
                        dir2.relative_to(self.local_root)
                        if dir2.exists() and dir2.is_dir():
                            shutil.rmtree(dir2, ignore_errors=True)
                except Exception:
                    pass


files_store = ProjectStorage()
# Bounded weak-ref lock maps so unused project/user locks are automatically GC'd (SEC-08)
_project_file_locks: weakref.WeakValueDictionary[str, asyncio.Lock] = weakref.WeakValueDictionary()
_user_op_locks: weakref.WeakValueDictionary[str, asyncio.Lock] = weakref.WeakValueDictionary()


def _project_file_lock(project_id: str) -> asyncio.Lock:
    lock = _project_file_locks.get(project_id)
    if lock is None:
        lock = asyncio.Lock()
        _project_file_locks[project_id] = lock
    return lock


def _user_op_lock(user_id: str) -> asyncio.Lock:
    lock = _user_op_locks.get(user_id)
    if lock is None:
        lock = asyncio.Lock()
        _user_op_locks[user_id] = lock
    return lock


async def persist_project_file(
    project: dict[str, Any],
    path: str,
    content: bytes,
    expected_etag: str | None = None,
    enforce_etag: bool = False,
    require_new: bool = False,
) -> str:
    project_id = project["id"]
    if len(content) > MAX_SINGLE_FILE_BYTES:
        raise HTTPException(413, "Maximum file size is 5 MiB")
    async with _project_file_lock(project_id):
        if not await store.collection("projects").find_one({"id": project_id}, {"id": 1}):
            raise HTTPException(404, "Project not found or was deleted")
        existing = await store.collection("files").find_one({"project_id": project_id, "path": path})
        if require_new and existing:
            raise HTTPException(409, f"File '{path}' already exists; use edit_file or write_file to update it.")
        if enforce_etag and (existing or {}).get("etag") != expected_etag:
            raise HTTPException(409, "This file changed while the edit was in progress. Reload before saving.")
        rows = await file_index(project_id)
        total = sum(row.get("size", 0) for row in rows)
        if not existing and len(rows) >= 200:
            raise HTTPException(413, "Project file limit reached (200 files)")
        if total - (existing or {}).get("size", 0) + len(content) > MAX_PROJECT_STORAGE_BYTES:
            raise HTTPException(413, "Project storage limit is 50 MiB")
        etag = hashlib.sha256(content).hexdigest()
        await store.collection("files").update_one(
            {"project_id": project_id, "path": path},
            {
                "$set": {
                    "owner_id": project["owner_id"],
                    "project_id": project_id,
                    "path": path,
                    "content": content,
                    "size": len(content),
                    "etag": etag,
                    "updated_at": _now(),
                }
            },
            upsert=True,
        )
        await store.collection("projects").update_one({"id": project_id}, {"$set": {"updated_at": _now()}})
        return etag


async def remove_project_file(
    project: dict[str, Any],
    path: str,
    expected_etag: str | None = None,
    enforce_etag: bool = False,
) -> None:
    project_id = project["id"]
    async with _project_file_lock(project_id):
        if not await store.collection("projects").find_one({"id": project_id}, {"id": 1}):
            raise HTTPException(404, "Project not found or was deleted")
        existing = await store.collection("files").find_one({"project_id": project_id, "path": path})
        if enforce_etag and (existing or {}).get("etag") != expected_etag:
            raise HTTPException(409, "This file changed while the edit was in progress. Reload before saving.")
        await store.collection("files").delete_one({"project_id": project_id, "path": path})
        await store.collection("projects").update_one({"id": project_id}, {"$set": {"updated_at": _now()}})


def _mime(path: str) -> str:
    ext = Path(path).suffix.lower()
    return {
        ".html": "text/html; charset=utf-8",
        ".htm": "text/html; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".js": "text/javascript; charset=utf-8",
        ".mjs": "text/javascript; charset=utf-8",
        ".cjs": "text/javascript; charset=utf-8",
        ".ts": "text/plain; charset=utf-8",
        ".tsx": "text/plain; charset=utf-8",
        ".jsx": "text/plain; charset=utf-8",
        ".md": "text/markdown; charset=utf-8",
        ".glsl": "text/plain; charset=utf-8",
        ".vert": "text/plain; charset=utf-8",
        ".frag": "text/plain; charset=utf-8",
        ".json": "application/json",
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".webp": "image/webp",
        ".gif": "image/gif",
        ".svg": "image/svg+xml",
        ".ico": "image/x-icon",
        ".mp3": "audio/mpeg",
        ".wav": "audio/wav",
        ".ogg": "audio/ogg",
        ".m4a": "audio/mp4",
        ".mp4": "video/mp4",
        ".webm": "video/webm",
        ".woff": "font/woff",
        ".woff2": "font/woff2",
        ".ttf": "font/ttf",
        ".otf": "font/otf",
        ".txt": "text/plain; charset=utf-8",
        ".csv": "text/csv; charset=utf-8",
        ".tsv": "text/tab-separated-values; charset=utf-8",
        ".atlas": "text/plain; charset=utf-8",
        ".fnt": "text/plain; charset=utf-8",
        ".glb": "model/gltf-binary",
        ".gltf": "model/gltf+json",
        ".obj": "text/plain; charset=utf-8",
        ".mtl": "text/plain; charset=utf-8",
    }.get(ext, "application/octet-stream")


def _fingerprint(value: str) -> str:
    if not KEY_HMAC_SECRET:
        raise HTTPException(503, "API key fingerprinting is not configured")
    return hmac.new(KEY_HMAC_SECRET.encode(), value.encode(), hashlib.sha256).hexdigest()


def _legacy_token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def _token_hash(token: str) -> str:
    if SESSION_SECRET:
        return hmac.new(SESSION_SECRET.encode(), token.encode(), hashlib.sha256).hexdigest()
    return _legacy_token_hash(token)


def _token_hash_candidates(token: str) -> list[str]:
    primary = _token_hash(token)
    legacy = _legacy_token_hash(token)
    return [primary] if primary == legacy else [primary, legacy]


def _now() -> int:
    return int(time.time())


def _expires(seconds: int) -> datetime:
    return datetime.now(timezone.utc) + timedelta(seconds=seconds)


def _default_waterfall_for_user(doc: dict[str, Any]) -> list[str]:
    saved = doc.get("waterfall")
    if saved:
        return normalize_waterfall(saved)
    return default_waterfall_for_connected_providers(get_connected_providers_map(doc))


def _public_user(doc: dict[str, Any]) -> dict[str, Any]:
    connected = get_connected_providers_map(doc)
    return {
        "id": doc["id"],
        "username": doc.get("username"),
        "display_name": doc.get("display_name"),
        "bio": doc.get("bio", ""),
        "created_at": doc.get("created_at"),
        "email": doc.get("email"),
        "avatar": doc.get("avatar"),
        "auth_provider": doc.get("auth_provider", "email"),
        "has_api_key": any(connected.values()),
        "connected_providers": connected,
        "waterfall": _default_waterfall_for_user(doc),
        "tokens": doc.get("tokens")
        or {
            "total_tokens": 0,
            "input_tokens": 0,
            "output_tokens": 0,
            "max_single_turn_tokens": 0,
            "turns_count": 0,
        },
    }


_NO_THUMB_PROJ = {"thumbnail": 0}


def _serialize_project(p: dict[str, Any], include_owner: bool = False) -> dict[str, Any]:
    """Serialize project without inline base64 thumbnail bloat (SEC-08)."""
    out = {k: v for k, v in p.items() if k not in {"_id", "thumbnail"} and (include_owner or k != "owner_id")}
    has_thumb = bool(p.get("has_thumbnail")) if "has_thumbnail" in p else bool(p.get("thumbnail"))
    out["has_thumbnail"] = has_thumb
    thumb_v = p.get("thumb_v") or p.get("updated_at", 0)
    out["thumbnail_url"] = f"/api/projects/{p['id']}/thumbnail?v={thumb_v}" if has_thumb else None
    # Keep thumbnail key pointing to cached URL for frontend compatibility without 500 KB inline base64
    out["thumbnail"] = out["thumbnail_url"]
    out["allow_remix"] = bool(p.get("allow_remix", False))
    out["likes_count"] = int(p.get("likes_count", 0))
    if p.get("visibility") == "public" and p.get("username") and p.get("slug"):
        out["play_url"] = f"{PLAY_ORIGIN}/api/games/{p['username']}/{p['slug']}/index.html"
        out["share_url"] = f"{APP_ORIGIN}/{p['username']}/{p['slug']}"
    return out


def _get_session_cookie(request: Request) -> str | None:
    # Strictly read ONLY COOKIE_NAME (__Host-yulya_session when COOKIE_SECURE=True) so play.yulya.me
    # can never toss a parent-domain yulya_session cookie to perform cross-origin session fixation.
    return request.cookies.get(COOKIE_NAME)


def _clear_session_cookies(response: Response) -> None:
    """Clear session cookies with matching RFC 6265bis attributes (Secure is mandatory for __Host- deletion)."""
    response.delete_cookie(
        COOKIE_NAME,
        path="/",
        httponly=True,
        secure=COOKIE_SECURE,
        samesite="lax",
    )
    if LEGACY_COOKIE_NAME != COOKIE_NAME:
        response.delete_cookie(
            LEGACY_COOKIE_NAME,
            path="/",
            httponly=True,
            secure=COOKIE_SECURE,
            samesite="lax",
        )


async def current_user(request: Request) -> dict[str, Any]:
    token = _get_session_cookie(request)
    if not token:
        raise HTTPException(401, "Sign in required")
    session = await store.collection("sessions").find_one(
        {"token_hash": {"$in": _token_hash_candidates(token)}, "expires_at": {"$gt": datetime.now(timezone.utc)}}
    )
    if not session:
        raise HTTPException(401, "Session expired")
    user = await store.collection("users").find_one({"id": session["user_id"]})
    if not user:
        raise HTTPException(401, "Account not found")
    request.state.csrf = session["csrf"]
    request.state.session_id = session.get("session_id") or session.get("token_hash", "")[:12]
    request.state.token_hash = session["token_hash"]
    return user


async def optional_user(request: Request) -> dict[str, Any] | None:
    try:
        return await current_user(request)
    except HTTPException:
        return None


async def mutating_user(
    request: Request,
    user: dict[str, Any] = Depends(current_user),
    x_csrf_token: str | None = Header(None),
) -> dict[str, Any]:
    origin = request.headers.get("origin", "")
    if origin and origin.rstrip("/") != APP_ORIGIN:
        raise HTTPException(403, "Untrusted request origin")
    if not x_csrf_token or not hmac.compare_digest(x_csrf_token, request.state.csrf):
        raise HTTPException(403, "CSRF token missing or invalid")
    return user


async def issue_session(user: dict[str, Any], response: Response, request: Request | None = None) -> str:
    token = secrets.token_urlsafe(40)
    csrf = secrets.token_urlsafe(28)
    ua = (request.headers.get("user-agent", "") if request else "")[:140]
    ip = client_ip(request) if request else "unknown"
    await store.collection("sessions").insert_one(
        {
            "session_id": uuid.uuid4().hex[:16],
            "token_hash": _token_hash(token),
            "user_id": user["id"],
            "csrf": csrf,
            "created_at": _now(),
            "user_agent": ua,
            "ip_hint": ip[:45],
            "expires_at": _expires(60 * 60 * 24 * 14),
        }
    )
    # __Host- prefix requires Secure=True, Path="/", and NO Domain attribute
    response.set_cookie(
        COOKIE_NAME,
        token,
        httponly=True,
        secure=COOKIE_SECURE,
        samesite="lax",
        max_age=60 * 60 * 24 * 14,
        path="/",
    )
    if COOKIE_SECURE and LEGACY_COOKIE_NAME != COOKIE_NAME:
        response.delete_cookie(LEGACY_COOKIE_NAME, path="/", httponly=True, secure=True, samesite="lax")
    return csrf


async def rate_limit(scope: str, identity: str, max_requests: int, window: int = 60) -> None:
    col = store.collection("rate_limits")
    bucket = f"{scope}:{identity}:{_now() // window}"
    row = await col.find_one_and_update(
        {"_id": bucket},
        {"$inc": {"count": 1}, "$set": {"expires_at": _expires(window * 2)}},
        upsert=True,
        return_document=ReturnDocument.AFTER,
    )
    if row and row.get("count", 0) > max_requests:
        raise HTTPException(429, "Rate limit reached. Try again shortly.")


async def send_email_via_resend(to_email: str, subject: str, text_body: str) -> bool:
    resend_api_key = os.getenv("RESEND_API_KEY", "").strip()
    email_from = (os.getenv("EMAIL_FROM", "") or os.getenv("RESEND_FROM", "")).strip()
    if not resend_api_key or not email_from:
        return False
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            delivery = await client.post(
                "https://api.resend.com/emails",
                headers={"Authorization": f"Bearer {resend_api_key}"},
                json={"from": email_from, "to": [to_email], "subject": subject, "text": text_body},
            )
        if delivery.status_code >= 400:
            raise HTTPException(502, "Email delivery failed; try again later")
        return True
    except httpx.HTTPError:
        raise HTTPException(502, "Email delivery failed; try again later") from None


# --------------------------------------------------------------------------- Request Models


class RegisterBody(BaseModel):
    email: str = Field(min_length=5, max_length=254)
    password: str = Field(min_length=10, max_length=128)


class LoginBody(BaseModel):
    email: str = Field(min_length=3, max_length=254)
    password: str = Field(min_length=1, max_length=128)


class GoogleAuthBody(BaseModel):
    credential: str = Field(min_length=10, max_length=4096)


class VerifyBody(BaseModel):
    email: str = Field(min_length=3, max_length=254)
    code: str = Field(min_length=6, max_length=6)


class ForgotPasswordBody(BaseModel):
    email: str = Field(min_length=5, max_length=254)


class ResetPasswordBody(BaseModel):
    email: str = Field(min_length=5, max_length=254)
    code: str = Field(min_length=6, max_length=6)
    new_password: str = Field(min_length=10, max_length=128)


class ChangePasswordBody(BaseModel):
    current_password: str = Field(min_length=1, max_length=128)
    new_password: str = Field(min_length=10, max_length=128)
    revoke_other_sessions: bool = True


class DeleteAccountBody(BaseModel):
    confirm_username: str | None = Field(default=None, max_length=254)
    password: str | None = Field(default=None, max_length=128)


class UsernameBody(BaseModel):
    username: str = Field(min_length=1, max_length=40)
    display_name: str | None = Field(default=None, max_length=80)


class ProfileUpdateBody(BaseModel):
    display_name: str | None = Field(default=None, max_length=80)
    bio: str | None = Field(default=None, max_length=400)


class KeyBody(BaseModel):
    api_key: str = Field(min_length=12, max_length=256)


class ProjectBody(BaseModel):
    title: str = Field(min_length=1, max_length=60)
    visibility: str = "private"
    template_id: str = "blank"


class ProjectDetailsBody(BaseModel):
    title: str = Field(min_length=1, max_length=100)
    description: str = Field(default="", max_length=500)
    genre: str = Field(default="ARCADE", max_length=40)
    allow_remix: bool | None = None


class ProjectThumbnailBody(BaseModel):
    thumbnail: str = Field(max_length=500000)


class VisibilityBody(BaseModel):
    visibility: str = Field(min_length=1, max_length=16)


class FileBody(BaseModel):
    content: str = Field(max_length=MAX_SINGLE_FILE_BYTES)


class RenameFileBody(BaseModel):
    old_path: str = Field(min_length=1, max_length=240)
    new_path: str = Field(min_length=1, max_length=240)
    is_folder: bool = False


class ChatBody(BaseModel):
    prompt: str = Field(min_length=1, max_length=12000)
    model: str | None = Field(default=None, max_length=128)
    antigravity: bool | None = False
    waterfall: bool | None = True
    mode: Literal["build", "plan"] = "build"
    images: list[str] = Field(default_factory=list, max_length=4)

    @field_validator("images")
    @classmethod
    def _cap_images(cls, items: list[str]) -> list[str]:
        for item in items:
            if not isinstance(item, str) or len(item) > 2_800_000:
                raise ValueError("Each attached image must be under ~2 MiB")
        return items


class ToolResultBody(BaseModel):
    dataUrl: str = Field(default="", max_length=2_800_000)
    width: int = 1280
    height: int = 720
    consoleErrors: list[dict[str, Any]] = Field(default_factory=list, max_length=40)
    consoleLogs: list[dict[str, Any]] = Field(default_factory=list, max_length=50)
    domElements: list[dict[str, Any]] = Field(default_factory=list, max_length=50)
    canvases: list[dict[str, Any]] = Field(default_factory=list, max_length=20)
    title: str = Field(default="", max_length=300)
    textSnippet: str = Field(default="", max_length=2000)
    executedActions: int = 0
    ok: bool = True
    output: str = Field(default="", max_length=20000)


class GenerateImageBody(BaseModel):
    prompt: str = Field(min_length=3, max_length=1500)
    filename: str = Field(default="assets/sprite.png", max_length=160)
    set_as_thumbnail: bool = False
    model: str = Field(default="gemini-nano-banana-3", max_length=100)


class GenerateAudioBody(BaseModel):
    text: str = Field(min_length=1, max_length=1000)
    voice: str = Field(default="Kore", max_length=40)
    style: str = Field(default="clear and expressive", max_length=120)
    filename: str = Field(default="assets/audio/voice.wav", max_length=160)
    model: str = Field(default="gemini-3.8-flash-tts", max_length=100)


class WaterfallBody(BaseModel):
    models: list[str] = Field(min_length=1, max_length=25)


class CommentBody(BaseModel):
    body: str = Field(min_length=1, max_length=600)


class ReportBody(BaseModel):
    reason: Literal["phishing", "malware", "harassment", "copyright", "inappropriate", "other"] = "other"
    details: str = Field(default="", max_length=500)


class ScoreBody(BaseModel):
    score: float
    player_name: str | None = Field(default=None, max_length=32)


# --------------------------------------------------------------------------- App Lifecycle & Middleware


@asynccontextmanager
async def lifespan(_: FastAPI):
    await store.start()
    if store.db is not None and os.getenv("RUN_LEGACY_FILE_MIGRATION", "").strip().lower() in {"1", "true", "yes"}:
        legacy_files = await store.collection("files").find({"content": {"$exists": False}}, {"project_id": 1, "path": 1}).to_list(10000)
        for row in legacy_files:
            project = await store.collection("projects").find_one({"id": row.get("project_id")}, _NO_THUMB_PROJ)
            if not project:
                continue
            try:
                content = await asyncio.to_thread(files_store.get, project, row["path"])
                await store.collection("files").update_one(
                    {"project_id": row["project_id"], "path": row["path"], "content": {"$exists": False}},
                    {
                        "$set": {
                            "owner_id": project["owner_id"],
                            "content": content,
                            "size": len(content),
                            "etag": hashlib.sha256(content).hexdigest(),
                            "updated_at": _now(),
                        }
                    },
                )
            except Exception:
                logger.warning("Legacy file migration skipped (project_id=%s, path=%s)", row.get("project_id"), row.get("path"))
    try:
        yield
    finally:
        await store.close()


class MaxBodySizeMiddleware:
    """Pure ASGI body-size cap preventing multi-hundred-MB JSON OOM kills before Pydantic parses bodies."""

    _LARGE_PATH_TOKENS = ("/files/", "/assets/", "/ai/stream", "/ai/tool-result/", "/thumbnail")

    def __init__(self, app_asgi: Any, default_max: int = 1_048_576, large_max: int = 11_534_336) -> None:
        self.app_asgi = app_asgi
        self.default_max = default_max
        self.large_max = large_max

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope.get("type") != "http":
            await self.app_asgi(scope, receive, send)
            return
        method = (scope.get("method") or "GET").upper()
        if method not in {"POST", "PUT", "PATCH", "DELETE"}:
            await self.app_asgi(scope, receive, send)
            return
        path = scope.get("path") or ""
        limit = self.large_max if any(tok in path for tok in self._LARGE_PATH_TOKENS) else self.default_max
        for raw_k, raw_v in scope.get("headers") or ():
            if raw_k.lower() == b"content-length":
                try:
                    if int(raw_v.decode("ascii", "ignore").strip()) > limit:
                        resp = JSONResponse(status_code=413, content={"error": {"message": "Request payload is too large"}})
                        await resp(scope, receive, send)
                        return
                except ValueError:
                    resp = JSONResponse(status_code=400, content={"error": {"message": "Invalid Content-Length header"}})
                    await resp(scope, receive, send)
                    return
                break

        seen_bytes = 0
        too_large = False
        response_started = False

        async def guarded_receive() -> dict[str, Any]:
            nonlocal seen_bytes, too_large
            message = await receive()
            if message.get("type") == "http.request":
                body = message.get("body") or b""
                seen_bytes += len(body)
                if seen_bytes > limit:
                    too_large = True
                    raise _PayloadTooLargeError()
            return message

        async def guarded_send(message: dict[str, Any]) -> None:
            nonlocal response_started
            # If FastAPI caught _PayloadTooLargeError internally and tried to reply 400, suppress it so we send clean 413
            if too_large:
                return
            if message.get("type") == "http.response.start":
                response_started = True
            await send(message)

        try:
            await self.app_asgi(scope, guarded_receive, guarded_send)
        except _PayloadTooLargeError:
            pass
        if too_large and not response_started:
            resp = JSONResponse(status_code=413, content={"error": {"message": "Request payload is too large"}})
            await resp(scope, receive, send)


class _PayloadTooLargeError(Exception):
    pass


app = FastAPI(
    title="Yulya Studio API",
    version="3.0.0",
    lifespan=lifespan,
    docs_url="/api/docs" if IS_DEV_OR_TEST else None,
    redoc_url=None,
    openapi_url="/api/openapi.json" if IS_DEV_OR_TEST else None,
)


def _is_play_host_request(request: Request) -> bool:
    if not IS_SEPARATE_PLAY_ORIGIN:
        return False
    return request_host(request) == PLAY_HOST


def _is_https_request(request: Request) -> bool:
    proto = (request.headers.get("x-forwarded-proto") or request.url.scheme or "").lower()
    return proto == "https" or IS_PRODUCTION


@app.middleware("http")
async def origin_isolation_and_security_headers(request: Request, call_next):
    path = request.url.path
    on_play_host = _is_play_host_request(request)
    is_https = _is_https_request(request)

    if on_play_host:
        # Isolated Sandbox Origin (play.yulya.me): NEVER expose auth, project APIs, or Studio SPA
        if request.method not in ("GET", "HEAD", "OPTIONS"):
            return JSONResponse(status_code=405, content={"error": {"message": "Method not allowed on sandbox origin"}}, headers={"Allow": "GET, HEAD", "Cache-Control": "no-store"})
        if path == "/robots.txt":
            return Response(content="User-agent: *\nDisallow: /\n", media_type="text/plain", headers={"Cache-Control": "public, max-age=3600"})
        allowed_play_prefix = (
            path in ("/health", "/api/health")
            or path.startswith("/__preview/")
            or path.startswith("/api/worker/private/")
            or path.startswith("/api/games/")
        )
        # Allow clean /{username}/{slug}/... paths on play origin (excluding reserved app routes and /edit SPA route)
        if not allowed_play_prefix:
            segs = [s for s in path.split("/") if s]
            is_edit_route = len(segs) == 3 and segs[2].lower() == "edit"
            if len(segs) >= 2 and not is_edit_route and segs[0].lower() not in RESERVED_NAMES and USERNAME_RE.fullmatch(segs[0].lower()):
                allowed_play_prefix = True
        if not allowed_play_prefix:
            return JSONResponse(status_code=404, content={"error": {"message": "Not found on sandbox origin"}}, headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})
        response = await call_next(request)
        # Guarantee sandbox origin never sets cookies
        if "set-cookie" in response.headers:
            del response.headers["set-cookie"]
        return response

    # Strict allowlist: block raw user game/preview execution on ALL non-play hosts (studio.yulya.me, *.onrender.com, etc.)
    if IS_SEPARATE_PLAY_ORIGIN and not on_play_host:
        if path.startswith("/api/worker/private/") or path.startswith("/__preview/"):
            return JSONResponse(
                status_code=403,
                content={"error": {"message": "Private previews are served exclusively from the isolated sandbox origin."}},
                headers={"Cache-Control": "no-store"},
            )
        # Allow POST /api/games/{u}/{s}/play|like|comments|remix|report|scores, block raw GET game HTML/JS/SVG on non-play hosts
        if path.startswith("/api/games/") and request.method in ("GET", "HEAD"):
            parts = [p for p in path.split("/") if p]
            # Keep exact JSON sub-resources (/api/games/{u}/{s}/comments|scores) on studio API; block all other paths
            if not (len(parts) == 5 and parts[4] in ("comments", "scores")):
                return JSONResponse(
                    status_code=403,
                    content={"error": {"message": "User game files are served exclusively from the isolated sandbox origin."}},
                    headers={"Cache-Control": "no-store"},
                )

    response = await call_next(request)
    # Apply app-level security headers if not already set (e.g., by game response in local single-host fallback)
    if "content-security-policy" not in response.headers:
        for k, v in app_security_headers(APP_ORIGIN, PLAY_ORIGIN, is_https).items():
            response.headers.setdefault(k, v)
    return response


# Starlette applies middleware in LIFO order (last registered = outermost).
# Order from outermost to innermost: TrustedHost -> CORS -> MaxBodySize -> origin_isolation_and_security_headers -> Routes.
app.add_middleware(MaxBodySizeMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[APP_ORIGIN],
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["Content-Type", "X-CSRF-Token", "If-Match"],
)
app.add_middleware(
    TrustedHostMiddleware,
    allowed_hosts=allowed_trusted_hosts(APP_ORIGIN, API_ORIGIN, PLAY_ORIGIN, app_env=APP_ENV),
)


@app.exception_handler(HTTPException)
async def api_error(_: Request, exc: HTTPException):
    return JSONResponse(status_code=exc.status_code, content={"error": {"message": exc.detail}})


@app.api_route("/api/health", methods=["GET", "HEAD"])
@app.api_route("/health", methods=["GET", "HEAD"], include_in_schema=False)
async def health():
    return {
        "ok": True,
        "storage": "mongodb-files" if store.db is not None else "memory-development",
        "database": "mongodb" if store.db is not None else "memory-development",
        "play_origin": PLAY_ORIGIN,
        "isolated_sandbox": IS_SEPARATE_PLAY_ORIGIN,
    }


# --------------------------------------------------------------------------- Authentication & Account Security


@app.post("/api/auth/register")
async def register(body: RegisterBody, request: Request):
    ip = client_ip(request)
    email = body.email.strip().lower()
    await rate_limit("register-ip", ip, 10, window=600)
    await rate_limit("register-email", email, 5, window=60)
    existing_user = await store.collection("users").find_one({"email_norm": email})
    if existing_user:
        if existing_user.get("auth_provider") == "google" or (existing_user.get("google_id") and not existing_user.get("password_hash")):
            raise HTTPException(409, "This email is registered with Google. Please use Continue with Google.")
        raise HTTPException(409, "An account already exists for this email")
    code = f"{secrets.randbelow(1_000_000):06d}"
    salt = secrets.token_hex(12)
    await store.collection("email_codes").update_one(
        {"email_norm": email},
        {
            "$set": {
                "email_norm": email,
                "password_hash": await _hash_password(body.password),
                "code_hash": hashlib.sha256((salt + code).encode()).hexdigest(),
                "salt": salt,
                "expires_at": _expires(600),
                "attempts": 0,
                "issued_at": time.time(),
            }
        },
        upsert=True,
    )
    sent = await send_email_via_resend(
        email,
        "Your Yulya Studio verification code",
        f"Your verification code is {code}. It expires in 10 minutes.",
    )
    if sent:
        return {"verification_required": True, "message": "Check your email for a verification code."}
    if IS_DEV_OR_TEST:
        return {
            "verification_required": True,
            "development_code": code,
            "message": "Configure the email API for delivery; the development code is shown for local testing.",
        }
    raise HTTPException(503, "Email verification is not configured")


@app.post("/api/auth/verify-email")
async def verify_email(body: VerifyBody, response: Response, request: Request):
    ip = client_ip(request)
    email = body.email.strip().lower()
    await rate_limit("verify-ip", ip, 15, window=600)
    await rate_limit("verify-email", email, 10, window=600)
    # Atomic attempt reservation prevents race-condition brute force (SEC-07)
    pending = await store.collection("email_codes").find_one_and_update(
        {"email_norm": email, "expires_at": {"$gt": datetime.now(timezone.utc)}, "attempts": {"$lt": 5}},
        {"$inc": {"attempts": 1}},
        return_document=ReturnDocument.AFTER,
        sort=[("issued_at", -1)],
    )
    if not pending or not hmac.compare_digest(pending["code_hash"], hashlib.sha256((pending["salt"] + body.code).encode()).hexdigest()):
        raise HTTPException(400, "Verification code is invalid or expired")
    # Omit 'username' instead of setting None so MongoDB partial unique index works cleanly (SEC-02)
    user = {
        "id": uuid.uuid4().hex,
        "email": email,
        "email_norm": email,
        "password_hash": pending["password_hash"],
        "auth_provider": "email",
        "created_at": _now(),
    }
    try:
        await store.collection("users").insert_one(user)
    except DuplicateKeyError:
        raise HTTPException(409, "An account already exists for this email")
    await store.collection("email_codes").delete_many({"email_norm": email})
    csrf = await issue_session(user, response, request)
    return {"user": _public_user(user), "csrf_token": csrf, "needs_username": True, "play_origin": PLAY_ORIGIN}


@app.post("/api/auth/login")
async def login(body: LoginBody, response: Response, request: Request):
    ip = client_ip(request)
    email = body.email.strip().lower()
    await rate_limit("login-ip", ip, 25, window=60)
    await rate_limit("login-email", email, 10, window=60)
    user = await store.collection("users").find_one({"email_norm": email})
    if user and (user.get("auth_provider") == "google" or (user.get("google_id") and not user.get("password_hash"))):
        raise HTTPException(400, "This account uses Google Sign-In. Please click Continue with Google.")
    if not user or not user.get("password_hash"):
        await _verify_password(_DUMMY_PASSWORD_HASH, body.password)
        raise HTTPException(401, "Email or password is incorrect")
    if not await _verify_password(user["password_hash"], body.password):
        raise HTTPException(401, "Email or password is incorrect")
    csrf = await issue_session(user, response, request)
    return {"user": _public_user(user), "csrf_token": csrf, "needs_username": not bool(user.get("username")), "play_origin": PLAY_ORIGIN}


@app.post("/api/auth/google")
async def google_auth(body: GoogleAuthBody, response: Response, request: Request):
    await rate_limit("google-ip", client_ip(request), 20, window=60)
    origin = request.headers.get("origin", "")
    if origin and origin.rstrip("/") != APP_ORIGIN:
        raise HTTPException(403, "Untrusted request origin")
    credential = body.credential.strip()
    if not credential:
        raise HTTPException(400, "Google credential required")

    # Local cryptographic JWKS verification + email_verified enforcement (SEC-06)
    payload = await verify_google_credential_local(credential, GOOGLE_CLIENT_ID)

    email = (payload.get("email") or "").strip().lower()
    if not email:
        raise HTTPException(400, "Google account does not provide an email address")

    google_id = payload.get("sub")
    if not google_id:
        raise HTTPException(401, "Google token missing subject identifier")
    picture = payload.get("picture")
    display_name = payload.get("name")

    user = await store.collection("users").find_one({"google_id": google_id})
    if not user:
        email_user = await store.collection("users").find_one({"email_norm": email})
        if email_user and (email_user.get("password_hash") or email_user.get("auth_provider") == "email"):
            raise HTTPException(409, "An account with this email was registered using email and password. Please log in with your password.")
        # Google cryptographically verified mailbox ownership (email_verified=True); clear any stale/unverified signup codes
        await store.collection("email_codes").delete_many({"email_norm": email})

        # Omit 'username' instead of None (SEC-02)
        user = {
            "id": uuid.uuid4().hex,
            "email": email,
            "email_norm": email,
            "google_id": google_id,
            "avatar": picture,
            "display_name": display_name,
            "auth_provider": "google",
            "created_at": _now(),
        }
        try:
            await store.collection("users").insert_one(user)
        except DuplicateKeyError:
            raise HTTPException(409, "An account already exists for this email")
    else:
        updates: dict[str, Any] = {}
        if picture and not user.get("avatar"):
            updates["avatar"] = picture
        if display_name and not user.get("display_name"):
            updates["display_name"] = display_name
        if updates:
            await store.collection("users").update_one({"id": user["id"]}, {"$set": updates})
            user.update(updates)

    csrf = await issue_session(user, response, request)
    return {
        "user": _public_user(user),
        "csrf_token": csrf,
        "needs_username": not bool(user.get("username")),
        "play_origin": PLAY_ORIGIN,
    }


@app.post("/api/auth/forgot-password")
async def forgot_password(body: ForgotPasswordBody, request: Request):
    ip = client_ip(request)
    email = body.email.strip().lower()
    await rate_limit("forgot-ip", ip, 6, window=600)
    await rate_limit("forgot-email", email, 3, window=600)
    user = await store.collection("users").find_one({"email_norm": email})
    dev_code: str | None = None
    if user and user.get("password_hash"):
        code = f"{secrets.randbelow(1_000_000):06d}"
        salt = secrets.token_hex(12)
        await store.collection("password_resets").update_one(
            {"email_norm": email},
            {
                "$set": {
                    "email_norm": email,
                    "user_id": user["id"],
                    "code_hash": hashlib.sha256((salt + code).encode()).hexdigest(),
                    "salt": salt,
                    "expires_at": _expires(900),
                    "attempts": 0,
                    "issued_at": time.time(),
                }
            },
            upsert=True,
        )
        sent = await send_email_via_resend(
            email,
            "Reset your Yulya Studio password",
            f"Your password reset code is {code}. It expires in 15 minutes. If you did not request this, ignore this email.",
        )
        if not sent and IS_DEV_OR_TEST:
            dev_code = code
    resp: dict[str, Any] = {"ok": True, "message": "If an email/password account exists for that address, a 6-digit reset code has been sent."}
    if dev_code:
        resp["development_code"] = dev_code
    return resp


@app.post("/api/auth/reset-password")
async def reset_password(body: ResetPasswordBody, request: Request):
    ip = client_ip(request)
    email = body.email.strip().lower()
    await rate_limit("reset-ip", ip, 10, window=600)
    await rate_limit("reset-email", email, 10, window=600)
    pending = await store.collection("password_resets").find_one_and_update(
        {"email_norm": email, "expires_at": {"$gt": datetime.now(timezone.utc)}, "attempts": {"$lt": 5}},
        {"$inc": {"attempts": 1}},
        return_document=ReturnDocument.AFTER,
        sort=[("issued_at", -1)],
    )
    if not pending or not hmac.compare_digest(pending["code_hash"], hashlib.sha256((pending["salt"] + body.code).encode()).hexdigest()):
        raise HTTPException(400, "Reset code is invalid or expired")
    await store.collection("users").update_one(
        {"id": pending["user_id"]},
        {"$set": {"password_hash": await _hash_password(body.new_password), "updated_at": _now()}},
    )
    await store.collection("password_resets").delete_many({"email_norm": email})
    # Revoke all existing sessions after password reset
    await store.collection("sessions").delete_many({"user_id": pending["user_id"]})
    return {"ok": True, "message": "Password reset successfully. Please sign in with your new password."}


@app.post("/api/auth/change-password")
async def change_password(body: ChangePasswordBody, request: Request, user: dict[str, Any] = Depends(mutating_user)):
    await rate_limit("change-pw", user["id"], 6, window=600)
    if not user.get("password_hash"):
        raise HTTPException(400, "Google-authenticated accounts manage passwords through Google")
    if not await _verify_password(user["password_hash"], body.current_password):
        raise HTTPException(401, "Current password is incorrect")
    await store.collection("users").update_one(
        {"id": user["id"]},
        {"$set": {"password_hash": await _hash_password(body.new_password), "updated_at": _now()}},
    )
    # Invalidate any previously issued password reset codes so a leaked code cannot revert the new password
    if user.get("email_norm"):
        await store.collection("password_resets").delete_many({"email_norm": user["email_norm"]})
    await store.collection("password_resets").delete_many({"user_id": user["id"]})
    if body.revoke_other_sessions:
        await store.collection("sessions").delete_many({"user_id": user["id"], "token_hash": {"$ne": request.state.token_hash}})
    return {"ok": True, "message": "Password updated."}


@app.get("/api/auth/sessions")
async def list_sessions(request: Request, user: dict[str, Any] = Depends(current_user)):
    rows = await store.collection("sessions").find({"user_id": user["id"]}).sort("created_at", -1).limit(30).to_list(30)
    cur_hash = request.state.token_hash
    return {
        "sessions": [
            {
                "id": r.get("session_id") or r.get("token_hash", "")[:12],
                "created_at": r.get("created_at", 0),
                "user_agent": r.get("user_agent", "Browser session"),
                "ip_hint": r.get("ip_hint", ""),
                "current": r.get("token_hash") == cur_hash,
            }
            for r in rows
        ]
    }


@app.post("/api/auth/logout-all")
async def logout_all_sessions(request: Request, user: dict[str, Any] = Depends(mutating_user)):
    res = await store.collection("sessions").delete_many({"user_id": user["id"], "token_hash": {"$ne": request.state.token_hash}})
    return {"ok": True, "revoked": getattr(res, "deleted_count", 0)}


@app.delete("/api/account")
async def delete_account(body: DeleteAccountBody, response: Response, user: dict[str, Any] = Depends(mutating_user)):
    """GDPR Art. 17 self-service permanent account & data deletion."""
    await rate_limit("delete-account", user["id"], 5, window=600)
    if user.get("password_hash"):
        if not body.password:
            raise HTTPException(400, "Enter your current password to confirm permanent deletion")
        if not await _verify_password(user["password_hash"], body.password):
            raise HTTPException(401, "Password is incorrect")
    else:
        expected = (user.get("username") or user.get("email") or "").lower()
        if not body.confirm_username or body.confirm_username.strip().lower().lstrip("@") != expected:
            raise HTTPException(400, "Type your exact username to confirm permanent deletion")

    uid = user["id"]
    while True:
        user_projects = await store.collection("projects").find({"owner_id": uid}, _NO_THUMB_PROJ).limit(200).to_list(200)
        if not user_projects:
            break
        for proj in user_projects:
            pid = proj["id"]
            async with _project_file_lock(pid):
                await store.collection("projects").delete_one({"id": pid})
                try:
                    pfiles = await file_index(pid)
                    await asyncio.to_thread(files_store.delete_project, proj, pfiles)
                except Exception:
                    pass
                await store.collection("files").delete_many({"project_id": pid})
                await store.collection("conversations").delete_many({"project_id": pid})
                await store.collection("conversation_turns").delete_many({"project_id": pid})
                await store.collection("game_likes").delete_many({"project_id": pid})
                await store.collection("game_comments").delete_many({"project_id": pid})
                await store.collection("game_scores").delete_many({"project_id": pid})

    await store.collection("projects").delete_many({"owner_id": uid})
    while True:
        liked_rows = await store.collection("game_likes").find({"user_id": uid}).limit(500).to_list(500)
        if not liked_rows:
            break
        for lr in liked_rows:
            liked_pid = lr.get("project_id")
            if liked_pid:
                updated_liked = await store.collection("projects").find_one_and_update(
                    {"id": liked_pid},
                    {"$inc": {"likes_count": -1}},
                    return_document=ReturnDocument.AFTER,
                )
                if updated_liked and (updated_liked.get("likes_count") or 0) < 0:
                    await store.collection("projects").update_one({"id": liked_pid}, {"$set": {"likes_count": 0}})
        batch_ids = [lr["_id"] for lr in liked_rows if "_id" in lr]
        if batch_ids:
            await store.collection("game_likes").delete_many({"_id": {"$in": batch_ids}})
        else:
            break
    await store.collection("game_likes").delete_many({"user_id": uid})
    await store.collection("game_comments").delete_many({"user_id": uid})
    await store.collection("game_scores").delete_many({"user_id": uid})
    await store.collection("abuse_reports").update_many({"reporter_id": uid}, {"$set": {"reporter_id": None, "reporter_ip": "deleted"}})
    if user.get("email_norm"):
        await store.collection("email_codes").delete_many({"email_norm": user["email_norm"]})
        await store.collection("password_resets").delete_many({"email_norm": user["email_norm"]})
    await store.collection("sessions").delete_many({"user_id": uid})
    await store.collection("users").delete_one({"id": uid})
    _evict_live_models_cache(uid)
    _clear_session_cookies(response)
    return {"deleted": True}


@app.get("/api/auth/me")
async def me(request: Request, user: dict[str, Any] = Depends(current_user)):
    user_doc = await store.collection("users").find_one({"id": user["id"]}) or user
    return {
        "user": _public_user(user_doc),
        "csrf_token": request.state.csrf,
        "needs_username": not bool(user_doc.get("username")),
        "play_origin": PLAY_ORIGIN,
    }


@app.post("/api/auth/logout")
async def logout(response: Response, request: Request, user: dict[str, Any] = Depends(mutating_user)):
    token = _get_session_cookie(request)
    if token:
        await store.collection("sessions").delete_one({"token_hash": {"$in": _token_hash_candidates(token)}})
    _clear_session_cookies(response)
    return {"ok": True}


@app.post("/api/auth/dev-login")
async def dev_login(response: Response, request: Request):
    if APP_ENV != "development" or os.getenv("DEV_AUTH_ENABLED", "false").lower() != "true":
        raise HTTPException(404, "Not found")
    user = await store.collection("users").find_one({"email_norm": "creator@example.test"})
    if not user:
        user = {
            "id": "local-creator",
            "email": "creator@example.test",
            "email_norm": "creator@example.test",
            "username": "creator",
            "display_name": "Local Creator",
            "auth_provider": "email",
            "created_at": _now(),
        }
        await store.collection("users").insert_one(user)
    csrf = await issue_session(user, response, request)
    return {"user": _public_user(user), "csrf_token": csrf, "needs_username": False, "play_origin": PLAY_ORIGIN}


# --------------------------------------------------------------------------- Profile & API Keys


@app.put("/api/profile/username")
async def set_username(body: UsernameBody, user: dict[str, Any] = Depends(mutating_user)):
    await rate_limit("set-username", user["id"], 10, window=600)
    username = body.username.strip().lower().lstrip("@")
    if not USERNAME_RE.fullmatch(username) or username in RESERVED_NAMES:
        raise HTTPException(400, "Use 3–24 lowercase letters, numbers, or underscores")
    if user.get("username") and user["username"] != username:
        raise HTTPException(409, "Usernames are immutable once chosen")
    update_fields: dict[str, Any] = {"username": username}
    if body.display_name:
        disp = body.display_name.strip()[:60]
        if disp:
            update_fields["display_name"] = disp
    try:
        updated = await store.collection("users").find_one_and_update(
            {"id": user["id"], "$or": [{"username": {"$exists": False}}, {"username": username}]},
            {"$set": update_fields},
            return_document=ReturnDocument.AFTER,
        )
    except DuplicateKeyError:
        raise HTTPException(409, "That username is already taken")
    if not updated:
        raise HTTPException(409, "Usernames are immutable once chosen")
    return {"username": username, "display_name": update_fields.get("display_name", updated.get("display_name"))}


@app.put("/api/profile")
async def update_profile(body: ProfileUpdateBody, user: dict[str, Any] = Depends(mutating_user)):
    updates: dict[str, Any] = {}
    if body.display_name is not None:
        updates["display_name"] = body.display_name.strip()[:60]
    if body.bio is not None:
        updates["bio"] = body.bio.strip()[:280]
    if updates:
        await store.collection("users").update_one({"id": user["id"]}, {"$set": updates})
        user.update(updates)
    return {"user": _public_user(user)}


@app.get("/api/profile/waterfall")
async def get_user_waterfall(user: dict[str, Any] = Depends(current_user)):
    user_doc = await store.collection("users").find_one({"id": user["id"]}) or user
    return {"waterfall": _default_waterfall_for_user(user_doc)}


@app.put("/api/profile/waterfall")
async def update_user_waterfall(body: WaterfallBody, user: dict[str, Any] = Depends(mutating_user)):
    cleaned = [normalize_model_id(m) for m in body.models if isinstance(m, str) and m.strip()]
    deduped = list(dict.fromkeys(cleaned))
    if not deduped:
        raise HTTPException(400, "Waterfall must contain at least one model")
    if len(deduped) > 15:
        raise HTTPException(400, "Waterfall cannot exceed 15 models")
    for m in deduped:
        wf_prov, wf_id = parse_provider_model(m)
        if wf_prov not in SUPPORTED_PROVIDERS or not wf_id or ".." in wf_id or not re.fullmatch(r"[a-zA-Z0-9._:-]{2,100}", wf_id):
            raise HTTPException(400, f"Invalid model identifier in waterfall: {m}")
    await store.collection("users").update_one({"id": user["id"]}, {"$set": {"waterfall": deduped, "updated_at": _now()}})
    return {"waterfall": deduped}


@app.post("/api/keys/gemini")
async def set_gemini_key(body: KeyBody, user: dict[str, Any] = Depends(mutating_user)):
    await rate_limit("key-check", user["id"], 5)
    key = body.api_key.strip()
    if len(key) < 12 or not key.isascii() or any(ord(c) < 33 or ord(c) > 126 for c in key):
        raise HTTPException(400, "Enter a valid Gemini API key containing only printable ASCII characters")
    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            try:
                available = await fetch_all_chat_models(key, GEMINI_API_BASE, client=client)
            except HTTPException as exc:
                if exc.status_code == 429:
                    raise HTTPException(429, "Gemini rate limit reached while checking this key")
                raise HTTPException(400, exc.detail)
            if not available:
                raise HTTPException(400, "This key has no chat/text generation model available for a test request")
            best_id = pick_best_chat_model(available) or available[0]["id"]
            gemma = next((m for m in available if m["id"].lower().startswith("gemma-")), None)
            test_model_id = best_id
            test = await client.post(
                f"{GEMINI_API_BASE}/models/{test_model_id}:generateContent",
                headers={"x-goog-api-key": key},
                json={"contents": [{"parts": [{"text": "Reply with OK"}]}], "generationConfig": {"maxOutputTokens": 4}},
            )
            fallback_used = bool(gemma and test_model_id == gemma["id"])
            if test.status_code != 200 and gemma and gemma["id"] != test_model_id:
                fallback_test = await client.post(
                    f"{GEMINI_API_BASE}/models/{gemma['id']}:generateContent",
                    headers={"x-goog-api-key": key},
                    json={"contents": [{"parts": [{"text": "Reply with OK"}]}], "generationConfig": {"maxOutputTokens": 4}},
                )
                if fallback_test.status_code == 200:
                    test = fallback_test
                    test_model_id = gemma["id"]
                    fallback_used = True
    except HTTPException:
        raise
    except httpx.TimeoutException:
        raise HTTPException(504, "Timed out while verifying this key with Google Gemini. Please retry.")
    except httpx.HTTPError:
        raise HTTPException(502, "Could not reach Google Gemini to verify this key. Please retry.")
    if test.status_code != 200:
        err_msg = ""
        try:
            err_msg = test.json().get("error", {}).get("message", "")
        except Exception:
            pass
        if test.status_code == 429:
            raise HTTPException(429, f"Google accepted the key, but quota exceeded (429): {err_msg}" if err_msg else "Google accepted the key, but the verification model is out of quota.")
        raise HTTPException(400, f"Google accepted the key, but verification failed (HTTP {test.status_code}): {err_msg}" if err_msg else f"Verification failed (HTTP {test.status_code}).")
    fingerprint = _fingerprint(key)
    existing = await store.collection("users").find_one({"api_key_fingerprint": fingerprint})
    if existing and existing["id"] != user["id"]:
        raise HTTPException(409, "This API key is already connected to another account")
    # Encrypt with versioned AES-256-GCM bound to BOTH user_id and provider via v3 AAD (SEC-10)
    ciphertext = key_cipher.encrypt(key, user["id"], "gemini")
    try:
        await store.collection("users").update_one(
            {"id": user["id"]},
            {"$set": {"api_key_fingerprint": fingerprint, "api_key_ciphertext": ciphertext}},
        )
    except DuplicateKeyError:
        raise HTTPException(409, "This API key is already connected to another account")
    _evict_live_models_cache(user["id"])
    updated = await store.collection("users").find_one({"id": user["id"]}) or user
    return {
        "connected": True,
        "provider": "gemini",
        "verified_model": test_model_id,
        "fallback_used": fallback_used,
        "connected_providers": get_connected_providers_map(updated),
        "waterfall": _default_waterfall_for_user(updated),
    }


@app.delete("/api/keys/gemini")
async def delete_gemini_key(user: dict[str, Any] = Depends(mutating_user)):
    # Use $unset instead of setting None so partial unique index never collides (SEC-02)
    await store.collection("users").update_one(
        {"id": user["id"]},
        {"$unset": {"api_key_ciphertext": "", "api_key_fingerprint": "", "provider_keys.gemini": ""}},
    )
    _evict_live_models_cache(user["id"])
    updated = await store.collection("users").find_one({"id": user["id"]}) or user
    return {
        "connected": False,
        "provider": "gemini",
        "connected_providers": get_connected_providers_map(updated),
        "waterfall": _default_waterfall_for_user(updated),
    }


@app.post("/api/keys/anthropic")
async def set_anthropic_key(body: KeyBody, user: dict[str, Any] = Depends(mutating_user)):
    await rate_limit("key-check", user["id"], 5)
    key = body.api_key.strip()
    if len(key) < 16 or not key.isascii() or any(ord(c) < 33 or ord(c) > 126 for c in key):
        raise HTTPException(400, "Enter a valid Anthropic Claude API key containing only printable ASCII characters")
    try:
        async with httpx.AsyncClient(timeout=20.0) as client:
            try:
                available = await fetch_all_anthropic_models(key, ANTHROPIC_API_BASE, ANTHROPIC_API_VERSION, client=client)
            except HTTPException as exc:
                if exc.status_code == 429:
                    raise HTTPException(429, "Anthropic rate limit reached while checking this key")
                raise HTTPException(400, exc.detail)
            if not available:
                raise HTTPException(400, "This Anthropic key has no available Claude chat models")
            # Pick the cheapest/fastest Haiku or Sonnet model first for low-cost 1-token verification ping
            haiku = next((m for m in available if "haiku" in m["id"].lower()), None)
            sonnet = next((m for m in available if "sonnet" in m["id"].lower()), None)
            verify_candidates = list(dict.fromkeys([c["id"] for c in (haiku, sonnet, available[0]) if c]))
            test_model_id = verify_candidates[0]
            test: httpx.Response | None = None
            for cand_id in verify_candidates[:2]:
                test_model_id = cand_id
                test = await client.post(
                    f"{ANTHROPIC_API_BASE}/messages",
                    headers=anthropic_headers(key, ANTHROPIC_API_VERSION),
                    json={
                        "model": cand_id,
                        "max_tokens": 4,
                        "messages": [{"role": "user", "content": "Reply with OK"}],
                    },
                )
                if test.status_code == 200:
                    break
                if test.status_code in {401, 403, 429}:
                    break
    except HTTPException:
        raise
    except httpx.TimeoutException:
        raise HTTPException(504, "Timed out while verifying this key with Anthropic. Please retry.")
    except httpx.HTTPError:
        raise HTTPException(502, "Could not reach Anthropic to verify this key. Please retry.")
    assert test is not None
    if test.status_code != 200:
        err_msg = ""
        try:
            err_msg = test.json().get("error", {}).get("message", "")
        except Exception:
            pass
        if test.status_code == 429:
            raise HTTPException(429, f"Anthropic accepted the key, but rate limit exceeded (429): {err_msg}" if err_msg else "Anthropic rate limit reached.")
        raise HTTPException(400, f"Anthropic verification failed (HTTP {test.status_code}): {err_msg}" if err_msg else f"Anthropic verification failed (HTTP {test.status_code}).")

    fingerprint = _fingerprint(key)
    existing = await store.collection("users").find_one({"provider_keys.anthropic.fingerprint": fingerprint})
    if existing and existing["id"] != user["id"]:
        raise HTTPException(409, "This Anthropic API key is already connected to another account")
    ciphertext = key_cipher.encrypt(key, user["id"], "anthropic")
    try:
        await store.collection("users").update_one(
            {"id": user["id"]},
            {
                "$set": {
                    "provider_keys.anthropic": {
                        "ciphertext": ciphertext,
                        "fingerprint": fingerprint,
                        "connected_at": _now(),
                    }
                }
            },
        )
    except DuplicateKeyError:
        raise HTTPException(409, "This Anthropic API key is already connected to another account")
    _evict_live_models_cache(user["id"])
    updated = await store.collection("users").find_one({"id": user["id"]}) or user
    return {
        "connected": True,
        "provider": "anthropic",
        "verified_model": test_model_id,
        "total_models": len(available),
        "connected_providers": get_connected_providers_map(updated),
        "waterfall": _default_waterfall_for_user(updated),
    }


@app.delete("/api/keys/anthropic")
async def delete_anthropic_key(user: dict[str, Any] = Depends(mutating_user)):
    await store.collection("users").update_one(
        {"id": user["id"]},
        {"$unset": {"provider_keys.anthropic": ""}},
    )
    _evict_live_models_cache(user["id"])
    updated = await store.collection("users").find_one({"id": user["id"]}) or user
    return {
        "connected": False,
        "provider": "anthropic",
        "connected_providers": get_connected_providers_map(updated),
        "waterfall": _default_waterfall_for_user(updated),
    }


@app.post("/api/keys/openai")
async def set_openai_key(body: KeyBody, user: dict[str, Any] = Depends(mutating_user)):
    await rate_limit("key-check", user["id"], 5)
    key = body.api_key.strip()
    if len(key) < 20 or not key.isascii() or any(ord(c) < 33 or ord(c) > 126 for c in key):
        raise HTTPException(400, "Enter a valid OpenAI API key containing only printable ASCII characters")
    try:
        async with httpx.AsyncClient(timeout=20.0) as client:
            try:
                available = await fetch_all_openai_models(key, OPENAI_API_BASE, client=client)
            except HTTPException as exc:
                if exc.status_code == 429:
                    raise HTTPException(429, "OpenAI rate limit reached while checking this key")
                raise HTTPException(400, exc.detail)
            if not available:
                raise HTTPException(400, "This OpenAI key has no available GPT chat models")
            # Pick the cheapest/fastest model first for a minimal Responses API verification ping
            fast_model = next((m for m in available if any(t in m["id"].lower() for t in ("luna", "mini", "nano", "terra"))), None)
            sol_model = next((m for m in available if "sol" in m["id"].lower() or "4.1" in m["id"].lower() or "4o" in m["id"].lower()), None)
            verify_candidates = list(dict.fromkeys([c["id"] for c in (fast_model, sol_model, available[0]) if c]))
            test_model_id = verify_candidates[0]
            test: httpx.Response | None = None
            for cand_id in verify_candidates[:3]:
                test_model_id = cand_id
                ping_body: dict[str, Any] = {
                    "model": cand_id,
                    "store": False,
                    "max_output_tokens": 32,
                    "input": "Reply with OK",
                }
                if is_openai_reasoning_model(cand_id):
                    ping_body["reasoning"] = {"effort": "low"}
                test = await client.post(
                    f"{OPENAI_API_BASE}/responses",
                    headers=openai_headers(key),
                    json=ping_body,
                )
                if test.status_code == 400 and "reasoning" in ping_body:
                    ping_body.pop("reasoning", None)
                    test = await client.post(
                        f"{OPENAI_API_BASE}/responses",
                        headers=openai_headers(key),
                        json=ping_body,
                    )
                if test.status_code == 200:
                    break
                if test.status_code in {401, 403, 429}:
                    break
    except HTTPException:
        raise
    except httpx.TimeoutException:
        raise HTTPException(504, "Timed out while verifying this key with OpenAI. Please retry.")
    except httpx.HTTPError:
        raise HTTPException(502, "Could not reach OpenAI to verify this key. Please retry.")
    assert test is not None
    if test.status_code != 200:
        err_msg = ""
        try:
            err_msg = test.json().get("error", {}).get("message", "")
        except Exception:
            pass
        if test.status_code == 429:
            raise HTTPException(429, f"OpenAI accepted the key, but quota or rate limit exceeded (429): {err_msg}" if err_msg else "OpenAI quota or rate limit reached.")
        raise HTTPException(400, f"OpenAI verification failed (HTTP {test.status_code}): {err_msg}" if err_msg else f"OpenAI verification failed (HTTP {test.status_code}).")

    fingerprint = _fingerprint(key)
    existing = await store.collection("users").find_one({"provider_keys.openai.fingerprint": fingerprint})
    if existing and existing["id"] != user["id"]:
        raise HTTPException(409, "This OpenAI API key is already connected to another account")
    ciphertext = key_cipher.encrypt(key, user["id"], "openai")
    try:
        await store.collection("users").update_one(
            {"id": user["id"]},
            {
                "$set": {
                    "provider_keys.openai": {
                        "ciphertext": ciphertext,
                        "fingerprint": fingerprint,
                        "connected_at": _now(),
                    }
                }
            },
        )
    except DuplicateKeyError:
        raise HTTPException(409, "This OpenAI API key is already connected to another account")
    _evict_live_models_cache(user["id"])
    updated = await store.collection("users").find_one({"id": user["id"]}) or user
    return {
        "connected": True,
        "provider": "openai",
        "verified_model": test_model_id,
        "total_models": len(available),
        "connected_providers": get_connected_providers_map(updated),
        "waterfall": _default_waterfall_for_user(updated),
    }


@app.delete("/api/keys/openai")
async def delete_openai_key(user: dict[str, Any] = Depends(mutating_user)):
    await store.collection("users").update_one(
        {"id": user["id"]},
        {"$unset": {"provider_keys.openai": ""}},
    )
    _evict_live_models_cache(user["id"])
    updated = await store.collection("users").find_one({"id": user["id"]}) or user
    return {
        "connected": False,
        "provider": "openai",
        "connected_providers": get_connected_providers_map(updated),
        "waterfall": _default_waterfall_for_user(updated),
    }


async def gemini_key(user: dict[str, Any]) -> str:
    key = resolve_user_provider_key(user, "gemini", key_cipher.decrypt)
    if not key:
        if user.get("api_key_ciphertext") or ((user.get("provider_keys") or {}).get("gemini") or {}).get("ciphertext"):
            raise HTTPException(428, "Stored Gemini API key could not be decrypted. Please reconnect your key.")
        raise HTTPException(428, "Connect a valid Gemini API key first")
    return key


_LIVE_MODELS_TTL_CACHE: dict[str, tuple[float, list[dict[str, Any]]]] = {}
_ACTIVE_USER_STREAMS: dict[str, int] = {}
_REGEX_SCAN_EXECUTOR = ThreadPoolExecutor(max_workers=2, thread_name_prefix="yulya-regex")
_UNSAFE_REGEX_RE = re.compile(
    r"(\([^()]*[*+?][^()]*\)\s*[*+?{]"  # nested quantifiers like (a+)+, (a*)*, (a+){2,}
    r"|\\[1-9]"                          # backreferences
    r"|\(\?[<!=])"                       # lookaheads / lookbehinds
)


def _live_models_cache_key(user: dict[str, Any]) -> str:
    pk = user.get("provider_keys") if isinstance(user.get("provider_keys"), dict) else {}
    fp_parts = [str(user.get("id", ""))]
    for pid in SUPPORTED_PROVIDERS:
        if pid == "gemini":
            fp = str(user.get("api_key_fingerprint") or (pk.get("gemini") or {}).get("fingerprint") or "")[:16]
        else:
            fp = str((pk.get(pid) or {}).get("fingerprint") or "")[:16]
        fp_parts.append(fp)
    return ":".join(fp_parts)


def _get_cached_live_models(user: dict[str, Any]) -> list[dict[str, Any]]:
    key = _live_models_cache_key(user)
    entry = _LIVE_MODELS_TTL_CACHE.get(key)
    if entry and (time.time() - entry[0]) < 300.0:
        return list(entry[1])
    return []


def _set_cached_live_models(user: dict[str, Any], rows: list[dict[str, Any]]) -> None:
    if len(_LIVE_MODELS_TTL_CACHE) > 256:
        now_t = time.time()
        stale = [k for k, (ts, _) in _LIVE_MODELS_TTL_CACHE.items() if now_t - ts > 300.0]
        for k in stale:
            _LIVE_MODELS_TTL_CACHE.pop(k, None)
        if len(_LIVE_MODELS_TTL_CACHE) > 256:
            _LIVE_MODELS_TTL_CACHE.clear()
    _LIVE_MODELS_TTL_CACHE[_live_models_cache_key(user)] = (time.time(), list(rows))


def _evict_live_models_cache(user_id: str) -> None:
    prefix = f"{user_id}:"
    for k in [key for key in _LIVE_MODELS_TTL_CACHE if key.startswith(prefix)]:
        _LIVE_MODELS_TTL_CACHE.pop(k, None)


async def _iter_lines_with_keepalive(resp: Any, interval: float = 15.0):
    """Yield upstream SSE lines, or None every `interval` seconds while upstream thinks silently."""
    line_iter = resp.aiter_lines()
    pending: asyncio.Task[str] | None = None
    try:
        while True:
            if pending is None:
                pending = asyncio.create_task(line_iter.__anext__())
            done, _ = await asyncio.wait({pending}, timeout=interval)
            if not done:
                yield None
                continue
            task = pending
            pending = None
            try:
                yield task.result()
            except StopAsyncIteration:
                break
    finally:
        if pending is not None and not pending.done():
            pending.cancel()
            try:
                await pending
            except BaseException:
                pass


def _prune_canonical_history_images_inplace(history: list[dict[str, Any]], keep_recent: int = 2) -> None:
    """Drop stale base64 images from older in-memory history turns so multi-step vision runs never balloon Render RAM."""
    seen = 0
    for msg in reversed(history):
        for blk in reversed(msg.get("blocks") or []):
            if blk.get("type") == "image" and blk.get("data"):
                seen += 1
                if seen > keep_recent:
                    blk.pop("data", None)
                    blk["type"] = "text"
                    blk["text"] = "[Earlier user image omitted from context]"
            elif blk.get("type") == "tool_result" and blk.get("images"):
                kept: list[tuple[str, str]] = []
                dropped = 0
                for pair in reversed(blk["images"]):
                    seen += 1
                    if seen <= keep_recent:
                        kept.append(pair)
                    else:
                        dropped += 1
                kept.reverse()
                blk["images"] = kept
                if dropped:
                    blk["omitted_images_note"] = "[Earlier preview screenshot omitted to stay within memory/vision budget]"


@app.get("/api/models")
async def models(response: Response, user: dict[str, Any] = Depends(current_user)):
    response.headers["Cache-Control"] = "no-store"
    connected_map = get_connected_providers_map(user)
    if not any(connected_map.values()):
        return {
            "models": [],
            "connected": False,
            "connected_providers": connected_map,
            "providers": list_providers_summary(user),
            "total_chat_models": 0,
        }
    async with httpx.AsyncClient(timeout=15.0) as client:
        rows = await fetch_all_connected_models(
            user,
            key_cipher.decrypt,
            GEMINI_API_BASE,
            ANTHROPIC_API_BASE,
            ANTHROPIC_API_VERSION,
            OPENAI_API_BASE,
            client=client,
        )
    if rows:
        _set_cached_live_models(user, rows)
    best_live = pick_best_multi_provider_model(rows)
    best_row = next((r for r in rows if r["id"] == best_live), None)
    best_label = (best_row or {}).get("display_name") or best_live or "Best Available"
    first_connected_provider = next((pid for pid in ACTIVE_PROVIDER_IDS if connected_map.get(pid)), "gemini")
    best_provider = (best_row or {}).get("provider") or first_connected_provider
    auto_option = {
        "id": "antigravity-auto",
        "provider": best_provider,
        "display_name": f"✦ Antigravity Auto ({best_label})",
        "description": "Automatically selects the newest flagship chat model across your connected API key(s) with full Antigravity tools, deep reasoning, and cross-AI delegation.",
        "input_token_limit": (best_row or {}).get("input_token_limit") or 200000,
        "output_token_limit": (best_row or {}).get("output_token_limit"),
        "thinking": True,
        "dynamic": True,
        "resolved_model": best_live,
    }
    return {
        "models": [auto_option] + rows,
        "connected": True,
        "connected_providers": connected_map,
        "total_chat_models": len(rows),
        "providers": list_providers_summary(user),
    }


@app.get("/api/ai/providers")
async def ai_providers(user: dict[str, Any] = Depends(current_user)):
    """List supported AI providers (Google Gemini, Anthropic Claude, OpenAI GPT, and extensible BYOK slots)."""
    return {"providers": list_providers_summary(user)}


@app.get("/api/ai/agents")
async def ai_agents(user: dict[str, Any] = Depends(current_user)):
    """List available specialist sub-agents, connected providers, and live chat models across ALL connected providers."""
    live_rows: list[dict[str, Any]] = []
    if any(get_connected_providers_map(user).values()):
        try:
            async with httpx.AsyncClient(timeout=14.0) as client:
                live_rows = await fetch_all_connected_models(
                    user,
                    key_cipher.decrypt,
                    GEMINI_API_BASE,
                    ANTHROPIC_API_BASE,
                    ANTHROPIC_API_VERSION,
                    OPENAI_API_BASE,
                    client=client,
                )
        except Exception as exc:
            logger.warning("Could not fetch live models for /api/ai/agents: %s", exc)
    return build_available_agents_catalog(user, live_rows)


# --------------------------------------------------------------------------- Templates & Projects


@app.get("/api/templates")
async def list_templates():
    return {"templates": get_templates_catalog()}


async def owned_project(user: dict[str, Any], project_id: str) -> dict[str, Any]:
    project = await store.collection("projects").find_one(
        {"$or": [{"id": project_id}, {"slug": project_id.lower()}], "owner_id": user["id"]},
        _NO_THUMB_PROJ,
    )
    if not project:
        raise HTTPException(404, "Project not found")
    return project


async def file_index(project_id: str) -> list[dict[str, Any]]:
    return await store.collection("files").find({"project_id": project_id}, {"content": 0}).to_list(500)


async def project_file_content(project: dict[str, Any], path: str) -> bytes:
    row = await store.collection("files").find_one({"owner_id": project["owner_id"], "project_id": project["id"], "path": path})
    if not row or not isinstance(row.get("content"), (bytes, bytearray)):
        raise HTTPException(404, "File not found")
    return bytes(row["content"])


@app.get("/api/projects")
async def list_projects(user: dict[str, Any] = Depends(current_user)):
    rows = await store.collection("projects").find({"owner_id": user["id"]}, _NO_THUMB_PROJ).sort("updated_at", -1).to_list(100)
    return {"projects": [_serialize_project(p, include_owner=True) for p in rows]}


@app.post("/api/projects")
async def create_project(body: ProjectBody, user: dict[str, Any] = Depends(mutating_user)):
    if not user.get("username"):
        raise HTTPException(409, "Choose a username first")
    slug = re.sub(r"[^a-z0-9-]+", "-", body.title.lower()).strip("-")[:48]
    if not SLUG_RE.fullmatch(slug) or slug in RESERVED_NAMES:
        raise HTTPException(400, "Project name must form a valid URL slug")
    if body.visibility not in {"private", "public"}:
        raise HTTPException(400, "Visibility must be private or public")
    await rate_limit("create-project", user["id"], 8)
    async with _user_op_lock(user["id"]):
        count = await store.collection("projects").count_documents({"owner_id": user["id"]})
        if count >= MAX_PROJECTS_PER_USER:
            raise HTTPException(413, f"Maximum project limit ({MAX_PROJECTS_PER_USER}) reached. Delete an unused project first.")
        if await store.collection("projects").find_one({"username": user["username"], "slug": slug}, {"id": 1}):
            raise HTTPException(409, "A project with that URL already exists")

        catalog = {t["id"]: t for t in get_templates_catalog()}
        tpl = catalog.get(body.template_id, catalog["blank"])
        project = {
            "id": uuid.uuid4().hex,
            "owner_id": user["id"],
            "username": user["username"],
            "slug": slug,
            "title": body.title.strip(),
            "visibility": body.visibility,
            "genre": tpl.get("genre", "ARCADE"),
            "template_id": tpl["id"],
            "allow_remix": False,
            "has_thumbnail": False,
            "likes_count": 0,
            "created_at": _now(),
            "updated_at": _now(),
            "description": "",
            "plays": 0,
        }
        try:
            await store.collection("projects").insert_one(project)
        except DuplicateKeyError:
            raise HTTPException(409, "A project with that URL already exists")
        for path, content in build_template_files(tpl["id"], project["title"]).items():
            encoded = content.encode("utf-8")
            await store.collection("files").insert_one(
                {
                    "owner_id": project["owner_id"],
                    "project_id": project["id"],
                    "path": path,
                    "content": encoded,
                    "size": len(encoded),
                    "etag": hashlib.sha256(encoded).hexdigest(),
                    "updated_at": _now(),
                }
            )
    return {"project": _serialize_project(project, include_owner=True)}


@app.get("/api/projects/{project_id}/bundle")
async def project_bundle(project_id: str, request: Request, user: dict[str, Any] = Depends(current_user)):
    await rate_limit("bundle", user["id"], 60)
    project = await owned_project(user, project_id)
    pid = project["id"]
    # Fetch metadata first so binary assets (images/audio/3D) are NEVER loaded across the MongoDB wire or into RAM!
    meta_rows = await file_index(pid)
    files_data = []
    text_budget = 8 * 1024 * 1024  # Cap inline text bundle at 8 MiB to protect Render Free 512 MB RAM
    used_text_bytes = 0
    for f in meta_rows[:200]:
        path = f["path"]
        is_text = path.lower().endswith(TEXT_EXTENSIONS)
        size = int(f.get("size", 0) or 0)
        content_str = None
        if is_text and size <= 1_048_576 and (used_text_bytes + size) <= text_budget:
            try:
                content_bytes = await project_file_content(project, path)
                content_str = content_bytes.decode("utf-8")
                used_text_bytes += len(content_bytes)
            except Exception:
                content_str = None
        files_data.append(
            {
                "path": path,
                "size": size,
                "etag": f.get("etag", ""),
                "content": content_str,
                "is_binary": not is_text,
            }
        )
    preview_url = ""
    if project.get("visibility") == "public":
        preview_url = f"{PLAY_ORIGIN}/api/games/{project['username']}/{project['slug']}/index.html"
    elif PREVIEW_TOKEN_SECRET:
        token = preview_token(project, ttl=86400)
        preview_url = f"{PLAY_ORIGIN}/api/worker/private/{project['owner_id']}/{pid}/{token}/index.html"
    return {
        "project": _serialize_project(project, include_owner=True),
        "files": files_data,
        "preview_url": preview_url,
        "play_origin": PLAY_ORIGIN,
    }


@app.get("/api/projects/{project_id}/files")
async def list_project_files(project_id: str, user: dict[str, Any] = Depends(current_user)):
    project = await owned_project(user, project_id)
    pid = project["id"]
    rows = await file_index(pid)
    return {"project": _serialize_project(project, include_owner=True), "files": [{"path": f["path"], "size": f["size"]} for f in rows]}


@app.get("/api/projects/{project_id}/files/{file_path:path}")
async def read_project_file(project_id: str, file_path: str, user: dict[str, Any] = Depends(current_user)):
    await rate_limit("read-file", user["id"], 240)
    project = await owned_project(user, project_id)
    pid = project["id"]
    rel = files_store._relative(file_path)
    row = await store.collection("files").find_one({"owner_id": project["owner_id"], "project_id": pid, "path": rel})
    if not row or not isinstance(row.get("content"), (bytes, bytearray)):
        raise HTTPException(404, "File not found")
    # Never allow active HTML/XML/SVG script execution on the authenticated Studio origin (S0-01 XSS defense)
    low = rel.lower()
    safe_media = "text/plain; charset=utf-8" if low.endswith((".html", ".htm", ".xhtml", ".xml")) else _mime(rel)
    headers = {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "ETag": row.get("etag", ""),
    }
    return Response(bytes(row["content"]), media_type=safe_media, headers=headers)


@app.put("/api/projects/{project_id}/files/{file_path:path}")
async def write_project_file(
    project_id: str,
    file_path: str,
    body: FileBody,
    user: dict[str, Any] = Depends(mutating_user),
    if_match: str | None = Header(None),
):
    project = await owned_project(user, project_id)
    pid = project["id"]
    rel = files_store._relative(file_path)
    if not rel.lower().endswith(TEXT_EXTENSIONS):
        raise HTTPException(415, "Binary assets cannot be overwritten as UTF-8 text; use the asset upload endpoint")
    encoded = body.content.encode("utf-8")
    if len(encoded) > MAX_SINGLE_FILE_BYTES:
        raise HTTPException(413, "Maximum file size is 5 MiB")
    await rate_limit("write-file", f"{user['id']}:{pid}", 240)
    etag = await persist_project_file(project, rel, encoded, if_match or None, enforce_etag=bool(if_match))
    return {"path": rel, "etag": etag, "saved_at": _now()}


@app.put("/api/projects/{project_id}/assets/{asset_path:path}")
async def upload_project_asset(
    project_id: str,
    asset_path: str,
    request: Request,
    user: dict[str, Any] = Depends(mutating_user),
    if_match: str | None = Header(None),
):
    project = await owned_project(user, project_id)
    pid = project["id"]
    await rate_limit("write-file", f"{user['id']}:{pid}", 240)
    rel = files_store._relative(asset_path)
    if Path(rel).suffix.lower() not in BINARY_ASSET_EXTENSIONS:
        raise HTTPException(415, "Upload only image, audio/video, 3D model, or web font assets")
    try:
        declared_size = int(request.headers.get("content-length", "0") or 0)
    except ValueError:
        raise HTTPException(400, "Invalid content length")
    if declared_size > MAX_SINGLE_FILE_BYTES:
        raise HTTPException(413, "Maximum asset size is 5 MiB")
    # Stream chunks so oversized bodies are rejected before filling Render Free's 512 MB RAM (SEC-08)
    buf = bytearray()
    async for chunk in request.stream():
        buf.extend(chunk)
        if len(buf) > MAX_SINGLE_FILE_BYTES:
            raise HTTPException(413, "Maximum asset size is 5 MiB")
    content = bytes(buf)
    etag = await persist_project_file(project, rel, content, if_match or None, enforce_etag=bool(if_match))
    return {"path": rel, "etag": etag, "size": len(content)}


@app.delete("/api/projects/{project_id}/files/{file_path:path}")
async def delete_project_file(project_id: str, file_path: str, user: dict[str, Any] = Depends(mutating_user)):
    project = await owned_project(user, project_id)
    rel = files_store._relative(file_path)
    if rel == "index.html":
        raise HTTPException(400, "A project must keep its index.html entrypoint")
    await remove_project_file(project, rel)
    return {"deleted": rel}


def _safe_folder_prefix(raw_folder: str) -> str:
    cleaned = (raw_folder or "").replace("\\", "/").strip("/")
    if not cleaned:
        return ""
    if len(cleaned) > 200 or "\0" in cleaned:
        raise HTTPException(400, "Invalid folder path")
    parts: list[str] = []
    for seg in cleaned.split("/"):
        if not seg or seg == ".":
            continue
        if seg == ".." or seg.startswith(".") or len(seg) > 120:
            raise HTTPException(400, "Invalid folder path segment")
        if not re.fullmatch(r"[A-Za-z0-9._\- ()+\[\]]+", seg):
            raise HTTPException(400, "Folder path contains unsupported characters")
        parts.append(seg)
    return "/".join(parts)


@app.post("/api/projects/{project_id}/files/rename")
async def rename_project_path(
    project_id: str,
    body: RenameFileBody,
    user: dict[str, Any] = Depends(mutating_user),
):
    """Atomically rename or move a file (text or binary) or an entire folder without losing binary bytes."""
    project = await owned_project(user, project_id)
    pid = project["id"]
    await rate_limit("write-file", f"{user['id']}:{pid}", 240)

    if not body.is_folder:
        old_rel = files_store._relative(body.old_path)
        new_rel = files_store._relative(body.new_path)
        if old_rel == "index.html":
            raise HTTPException(400, "index.html is required at the project root and cannot be renamed or moved")
        if old_rel == new_rel:
            existing = await store.collection("files").find_one({"project_id": pid, "path": old_rel}, {"etag": 1})
            return {"renamed": [{"old_path": old_rel, "new_path": new_rel, "etag": (existing or {}).get("etag", "")}]}
        async with _project_file_lock(pid):
            src_doc = await store.collection("files").find_one({"owner_id": project["owner_id"], "project_id": pid, "path": old_rel})
            if not src_doc or not isinstance(src_doc.get("content"), (bytes, bytearray)):
                raise HTTPException(404, "Source file not found")
            dst_exists = await store.collection("files").find_one({"project_id": pid, "path": new_rel}, {"path": 1})
            if dst_exists:
                raise HTTPException(409, f"File '{new_rel}' already exists")
            raw_bytes = bytes(src_doc["content"])
            etag = src_doc.get("etag") or hashlib.sha256(raw_bytes).hexdigest()
            now = _now()
            await store.collection("files").update_one(
                {"project_id": pid, "path": new_rel},
                {
                    "$set": {
                        "owner_id": project["owner_id"],
                        "project_id": pid,
                        "path": new_rel,
                        "content": raw_bytes,
                        "size": len(raw_bytes),
                        "etag": etag,
                        "updated_at": now,
                    }
                },
                upsert=True,
            )
            await store.collection("files").delete_one({"project_id": pid, "path": old_rel})
            await store.collection("projects").update_one({"id": pid}, {"$set": {"updated_at": now}})
            return {"renamed": [{"old_path": old_rel, "new_path": new_rel, "etag": etag}]}

    # Folder rename / move
    old_prefix = _safe_folder_prefix(body.old_path)
    new_prefix = _safe_folder_prefix(body.new_path)
    if not old_prefix:
        raise HTTPException(400, "Source folder path cannot be empty")
    if old_prefix == new_prefix:
        return {"renamed": []}
    if new_prefix == old_prefix or new_prefix.startswith(f"{old_prefix}/"):
        raise HTTPException(400, "Cannot move a folder into itself or its own subfolder")

    async with _project_file_lock(pid):
        # Load paths only first (no 50 MiB memory spike on Render Free), then copy files one-by-one
        all_rows = await store.collection("files").find({"owner_id": project["owner_id"], "project_id": pid}, {"content": 0}).to_list(500)
        to_move = [row for row in all_rows if row.get("path", "").startswith(f"{old_prefix}/")]
        existing_paths = {row.get("path", "") for row in all_rows}
        moving_old_paths = {row["path"] for row in to_move}
        plan: list[tuple[str, str]] = []
        for row in to_move:
            old_p = row["path"]
            if old_p == "index.html":
                raise HTTPException(400, "Cannot move index.html")
            rel_suffix = old_p[len(old_prefix) + 1 :]
            target_p = files_store._relative(f"{new_prefix}/{rel_suffix}" if new_prefix else rel_suffix)
            if target_p in existing_paths and target_p not in moving_old_paths:
                raise HTTPException(409, f"Destination file '{target_p}' already exists")
            plan.append((old_p, target_p))
        now = _now()
        moved_out: list[dict[str, str]] = []
        for old_p, target_p in plan:
            src_doc = await store.collection("files").find_one({"owner_id": project["owner_id"], "project_id": pid, "path": old_p})
            raw_bytes = bytes((src_doc or {}).get("content") or b"")
            etag = (src_doc or {}).get("etag") or hashlib.sha256(raw_bytes).hexdigest()
            await store.collection("files").update_one(
                {"project_id": pid, "path": target_p},
                {
                    "$set": {
                        "owner_id": project["owner_id"],
                        "project_id": pid,
                        "path": target_p,
                        "content": raw_bytes,
                        "size": len(raw_bytes),
                        "etag": etag,
                        "updated_at": now,
                    }
                },
                upsert=True,
            )
            moved_out.append({"old_path": old_p, "new_path": target_p, "etag": etag})
        new_targets = {target_p for _, target_p in plan}
        for old_p, _ in plan:
            if old_p not in new_targets:
                await store.collection("files").delete_one({"project_id": pid, "path": old_p})
        if plan:
            await store.collection("projects").update_one({"id": pid}, {"$set": {"updated_at": now}})
        return {"renamed": moved_out}


@app.patch("/api/projects/{project_id}/visibility")
async def set_visibility(project_id: str, body: VisibilityBody, user: dict[str, Any] = Depends(mutating_user)):
    if body.visibility not in {"private", "public"}:
        raise HTTPException(400, "Visibility must be private or public")
    project = await owned_project(user, project_id)
    pid = project["id"]
    if body.visibility == project["visibility"]:
        return {
            "visibility": project["visibility"],
            "url": f"{APP_ORIGIN}/{project['username']}/{project['slug']}" if body.visibility == "public" else None,
            "play_url": f"{PLAY_ORIGIN}/api/games/{project['username']}/{project['slug']}/index.html" if body.visibility == "public" else None,
        }
    rows = await file_index(pid)
    if body.visibility == "public" and not any(x["path"] == "index.html" for x in rows):
        raise HTTPException(400, "Add index.html before making this project public")
    await store.collection("projects").update_one({"id": pid}, {"$set": {"visibility": body.visibility, "updated_at": _now()}})
    return {
        "visibility": body.visibility,
        "url": f"{APP_ORIGIN}/{project['username']}/{project['slug']}" if body.visibility == "public" else None,
        "play_url": f"{PLAY_ORIGIN}/api/games/{project['username']}/{project['slug']}/index.html" if body.visibility == "public" else None,
    }


@app.patch("/api/projects/{project_id}/details")
async def update_project_details(project_id: str, body: ProjectDetailsBody, user: dict[str, Any] = Depends(mutating_user)):
    project = await owned_project(user, project_id)
    update_data: dict[str, Any] = {
        "title": body.title.strip(),
        "description": body.description.strip(),
        "genre": body.genre.strip().upper() or "ARCADE",
        "updated_at": _now(),
    }
    if body.allow_remix is not None:
        update_data["allow_remix"] = bool(body.allow_remix)
    await store.collection("projects").update_one({"id": project["id"]}, {"$set": update_data})
    updated = {**project, **update_data}
    return {"project": _serialize_project(updated, include_owner=True)}


@app.post("/api/projects/{project_id}/thumbnail")
async def update_project_thumbnail(project_id: str, body: ProjectThumbnailBody, user: dict[str, Any] = Depends(mutating_user)):
    await rate_limit("thumbnail", user["id"], 20)
    project = await owned_project(user, project_id)
    thumb = body.thumbnail.strip()
    parsed = parse_data_url_image(thumb, max_bytes=360_000)
    if not parsed:
        raise HTTPException(400, "Invalid thumbnail format or size exceeds 350 KiB (WebP, JPEG, or PNG data URL required).")
    now = _now()
    thumb_v = int(time.time() * 1000)
    await store.collection("projects").update_one(
        {"id": project["id"]},
        {"$set": {"thumbnail": thumb, "has_thumbnail": True, "thumb_v": thumb_v, "updated_at": now}},
    )
    return {"success": True, "thumbnail": f"/api/projects/{project['id']}/thumbnail?v={thumb_v}"}


@app.api_route("/api/projects/{project_id}/thumbnail", methods=["GET", "HEAD"])
async def get_project_thumbnail(
    project_id: str,
    request: Request,
    user: dict[str, Any] | None = Depends(optional_user),
):
    """Serve cached binary thumbnail instead of 30 MB inline base64 gallery payloads (SEC-08)."""
    await rate_limit("thumb-ip", client_ip(request), 240)
    project = await store.collection("projects").find_one({"id": project_id})
    if not project:
        raise HTTPException(404, "Thumbnail not found")
    if project.get("visibility") != "public" and (not user or user["id"] != project.get("owner_id")):
        raise HTTPException(404, "Thumbnail not found")
    thumb = project.get("thumbnail")
    if not thumb or not isinstance(thumb, str):
        raise HTTPException(404, "Thumbnail not set")
    parsed = parse_data_url_image(thumb, max_bytes=500_000)
    if not parsed:
        raise HTTPException(404, "Invalid thumbnail")
    mime_type, b64 = parsed
    raw = base64.b64decode(b64)
    etag = f'"{hashlib.sha256(raw).hexdigest()[:20]}"'
    cache_ctrl = "public, max-age=86400" if project.get("visibility") == "public" else "private, max-age=300"
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers={"ETag": etag, "Cache-Control": cache_ctrl})
    return Response(raw, media_type=mime_type, headers={"ETag": etag, "Cache-Control": cache_ctrl, "X-Content-Type-Options": "nosniff"})


@app.delete("/api/projects/{project_id}/thumbnail")
async def delete_project_thumbnail(project_id: str, user: dict[str, Any] = Depends(mutating_user)):
    project = await owned_project(user, project_id)
    await store.collection("projects").update_one(
        {"id": project["id"]},
        {"$unset": {"thumbnail": "", "thumb_v": ""}, "$set": {"has_thumbnail": False, "updated_at": _now()}},
    )
    return {"success": True}


@app.get("/api/projects/{project_id}/export")
async def export_project_zip(project_id: str, user: dict[str, Any] = Depends(current_user)):
    await rate_limit("export-zip", user["id"], 10)
    project = await owned_project(user, project_id)
    pid = project["id"]
    meta_rows = await file_index(pid)
    if not meta_rows:
        raise HTTPException(404, "No files found for this project")

    # SpooledTemporaryFile + one-by-one file fetch + offloaded zip compression prevents OOM & event-loop stalls
    tmp = tempfile.SpooledTemporaryFile(max_size=2 * 1024 * 1024)
    try:
        zf = zipfile.ZipFile(tmp, mode="w", compression=zipfile.ZIP_DEFLATED)
        try:
            for f in meta_rows[:500]:
                path = f["path"].lstrip("/")
                try:
                    content_bytes = await project_file_content(project, path)
                except Exception:
                    content_bytes = b""
                await asyncio.to_thread(zf.writestr, path, content_bytes)
        finally:
            await asyncio.to_thread(zf.close)
        tmp.seek(0)
    except Exception:
        tmp.close()
        raise
    safe_slug = re.sub(r"[^a-zA-Z0-9_-]+", "-", project.get("slug") or project.get("title") or "game").strip("-") or "project"

    def _stream_zip():
        try:
            while True:
                chunk = tmp.read(65536)
                if not chunk:
                    break
                yield chunk
        finally:
            tmp.close()

    return StreamingResponse(
        _stream_zip(),
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{safe_slug}.zip"', "Cache-Control": "no-cache"},
    )


@app.delete("/api/projects/{project_id}")
async def delete_project(project_id: str, user: dict[str, Any] = Depends(mutating_user)):
    project = await owned_project(user, project_id)
    pid = project["id"]
    async with _project_file_lock(pid):
        await store.collection("projects").delete_one({"id": pid})
        try:
            files = await file_index(pid)
            await asyncio.to_thread(files_store.delete_project, project, files)
        except Exception as exc:
            logger.warning("Storage file deletion warning for %s: %s", pid, exc)
        del_files = await store.collection("files").delete_many({"project_id": pid})
        del_chats = await store.collection("conversations").delete_many({"project_id": pid})
        await store.collection("conversation_turns").delete_many({"project_id": pid})
        await store.collection("game_likes").delete_many({"project_id": pid})
        await store.collection("game_comments").delete_many({"project_id": pid})
        await store.collection("game_scores").delete_many({"project_id": pid})
    return {
        "deleted": True,
        "project_id": pid,
        "files_purged": getattr(del_files, "deleted_count", 0),
        "conversations_purged": getattr(del_chats, "deleted_count", 0),
    }


# --------------------------------------------------------------------------- Gallery, Profiles & Community Arcade


@app.get("/api/gallery")
async def gallery(request: Request, limit: int = 24, skip: int = 0):
    await rate_limit("gallery-ip", client_ip(request), 90)
    limit = max(1, min(limit, 60))
    skip = max(0, min(skip, 5000))
    rows = (
        await store.collection("projects")
        .find({"visibility": "public"}, _NO_THUMB_PROJ)
        .sort("updated_at", -1)
        .skip(skip)
        .limit(limit)
        .to_list(limit)
    )
    return {"projects": [_serialize_project(p) for p in rows]}


@app.get("/api/profiles/{username}")
async def profile(username: str, request: Request):
    await rate_limit("profile-ip", client_ip(request), 90)
    # Strip optional leading '@' so /@username links resolve cleanly (BUG-02)
    clean_username = username.strip().lstrip("@").lower()
    user = await store.collection("users").find_one({"username": clean_username})
    if not user:
        raise HTTPException(404, "Creator not found")
    rows = await store.collection("projects").find({"owner_id": user["id"], "visibility": "public"}, _NO_THUMB_PROJ).sort("updated_at", -1).limit(100).to_list(100)
    return {
        "profile": {
            "username": user["username"],
            "display_name": user.get("display_name"),
            "bio": user.get("bio", ""),
            "avatar": user.get("avatar"),
            "created_at": user.get("created_at"),
        },
        "projects": [_serialize_project(p) for p in rows],
    }


@app.get("/api/public/{username}/{slug}/meta")
async def public_game_meta(username: str, slug: str, user: dict[str, Any] | None = Depends(optional_user)):
    clean_user = username.strip().lstrip("@").lower()
    project = await store.collection("projects").find_one({"username": clean_user, "slug": slug.lower(), "visibility": "public"}, _NO_THUMB_PROJ)
    if not project:
        raise HTTPException(404, "Game not found")
    creator = await store.collection("users").find_one({"username": clean_user})
    user_liked = False
    if user:
        user_liked = bool(await store.collection("game_likes").find_one({"project_id": project["id"], "user_id": user["id"]}))
    comments_count = await store.collection("game_comments").count_documents({"project_id": project["id"]})
    data = _serialize_project(project)
    data["user_liked"] = user_liked
    data["comments_count"] = comments_count
    data["play_origin"] = PLAY_ORIGIN
    data["creator_profile"] = {
        "username": clean_user,
        "display_name": (creator or {}).get("display_name") or clean_user,
        "bio": (creator or {}).get("bio", ""),
        "avatar": (creator or {}).get("avatar"),
    }
    return data


@app.post("/api/games/{username}/{slug}/play")
async def register_game_play(username: str, slug: str, request: Request):
    origin = (request.headers.get("origin") or "").rstrip("/")
    if origin and origin != APP_ORIGIN:
        raise HTTPException(403, "Untrusted request origin")
    ip = client_ip(request)
    await rate_limit("play-ip", ip, 40)
    clean_u = username.strip().lstrip("@").lower()
    clean_s = slug.lower()
    # Atomic 10-minute per-IP/project dedupe stops concurrent race inflation (BUG-03)
    dedupe_key = f"play-dedupe:{ip}:{clean_u}:{clean_s}:{_now() // 600}"
    hit = await store.collection("rate_limits").find_one_and_update(
        {"_id": dedupe_key},
        {"$inc": {"count": 1}, "$set": {"expires_at": _expires(660)}},
        upsert=True,
        return_document=ReturnDocument.AFTER,
    )
    if hit and int(hit.get("count", 0)) > 1:
        proj = await store.collection("projects").find_one({"username": clean_u, "slug": clean_s, "visibility": "public"}, {"plays": 1})
        if not proj:
            raise HTTPException(404, "Game not found")
        return {"plays": proj.get("plays", 0), "deduped": True}
    res = await store.collection("projects").find_one_and_update(
        {"username": clean_u, "slug": clean_s, "visibility": "public"},
        {"$inc": {"plays": 1}},
        return_document=ReturnDocument.AFTER,
    )
    if not res:
        raise HTTPException(404, "Game not found")
    return {"plays": res.get("plays", 1), "deduped": False}


@app.post("/api/games/{username}/{slug}/like")
async def toggle_game_like(username: str, slug: str, user: dict[str, Any] = Depends(mutating_user)):
    await rate_limit("like", user["id"], 30)
    project = await store.collection("projects").find_one({"username": username.lstrip("@").lower(), "slug": slug.lower(), "visibility": "public"}, {"id": 1})
    if not project:
        raise HTTPException(404, "Game not found")
    pid = project["id"]
    # Atomic delete-first prevents concurrent unlike double-decrements & concurrent like 500s
    del_res = await store.collection("game_likes").delete_one({"project_id": pid, "user_id": user["id"]})
    if getattr(del_res, "deleted_count", 0) >= 1:
        updated = await store.collection("projects").find_one_and_update({"id": pid}, {"$inc": {"likes_count": -1}}, return_document=ReturnDocument.AFTER)
        cnt = (updated or {}).get("likes_count", 0)
        if cnt < 0:
            await store.collection("projects").update_one({"id": pid}, {"$set": {"likes_count": 0}})
            cnt = 0
        return {"liked": False, "likes_count": cnt}
    try:
        await store.collection("game_likes").insert_one({"project_id": pid, "user_id": user["id"], "created_at": _now()})
    except DuplicateKeyError:
        cur = await store.collection("projects").find_one({"id": pid}, {"likes_count": 1})
        return {"liked": True, "likes_count": max(1, (cur or {}).get("likes_count", 1))}
    updated = await store.collection("projects").find_one_and_update({"id": pid}, {"$inc": {"likes_count": 1}}, return_document=ReturnDocument.AFTER)
    return {"liked": True, "likes_count": max(1, (updated or {}).get("likes_count", 1))}


@app.get("/api/games/{username}/{slug}/comments")
async def list_game_comments(username: str, slug: str, request: Request, limit: int = Query(default=40, ge=1, le=100)):
    await rate_limit("comments-get-ip", client_ip(request), 120)
    project = await store.collection("projects").find_one({"username": username.lstrip("@").lower(), "slug": slug.lower(), "visibility": "public"}, {"id": 1})
    if not project:
        raise HTTPException(404, "Game not found")
    rows = await store.collection("game_comments").find({"project_id": project["id"]}).sort("created_at", -1).limit(limit).to_list(limit)
    return {"comments": [{k: v for k, v in r.items() if k != "_id"} for r in rows]}


@app.post("/api/games/{username}/{slug}/comments")
async def add_game_comment(username: str, slug: str, body: CommentBody, user: dict[str, Any] = Depends(mutating_user)):
    await rate_limit("comment", user["id"], 10)
    if not user.get("username"):
        raise HTTPException(409, "Choose a username before commenting")
    project = await store.collection("projects").find_one({"username": username.lstrip("@").lower(), "slug": slug.lower(), "visibility": "public"}, {"id": 1})
    if not project:
        raise HTTPException(404, "Game not found")
    text = body.body.strip()
    if not text:
        raise HTTPException(400, "Comment cannot be empty")
    comment = {
        "id": uuid.uuid4().hex[:16],
        "project_id": project["id"],
        "user_id": user["id"],
        "username": user["username"],
        "display_name": user.get("display_name") or user["username"],
        "avatar": user.get("avatar"),
        "body": text,
        "created_at": _now(),
    }
    await store.collection("game_comments").insert_one(comment)
    return {"comment": {k: v for k, v in comment.items() if k != "_id"}}


@app.delete("/api/games/{username}/{slug}/comments/{comment_id}")
async def delete_game_comment(username: str, slug: str, comment_id: str, user: dict[str, Any] = Depends(mutating_user)):
    project = await store.collection("projects").find_one({"username": username.lstrip("@").lower(), "slug": slug.lower(), "visibility": "public"}, {"id": 1, "owner_id": 1})
    if not project:
        raise HTTPException(404, "Game not found")
    comment = await store.collection("game_comments").find_one({"id": comment_id, "project_id": project["id"]})
    if not comment:
        raise HTTPException(404, "Comment not found")
    if comment["user_id"] != user["id"] and project["owner_id"] != user["id"]:
        raise HTTPException(403, "Not allowed to delete this comment")
    await store.collection("game_comments").delete_one({"id": comment_id})
    return {"deleted": True}


@app.post("/api/games/{username}/{slug}/remix")
async def remix_public_game(username: str, slug: str, user: dict[str, Any] = Depends(mutating_user)):
    """Opt-in remixing: allowed ONLY when creator explicitly enables allow_remix=True."""
    await rate_limit("remix", user["id"], 5)
    if not user.get("username"):
        raise HTTPException(409, "Choose a username first")
    if not any(get_connected_providers_map(user).values()):
        raise HTTPException(428, "Connect a Google Gemini, Anthropic Claude, or OpenAI API key first")
    source = await store.collection("projects").find_one({"username": username.lstrip("@").lower(), "slug": slug.lower(), "visibility": "public"}, _NO_THUMB_PROJ)
    if not source:
        raise HTTPException(404, "Game not found")
    if not source.get("allow_remix"):
        raise HTTPException(403, "The creator has disabled remixing for this project")
    async with _user_op_lock(user["id"]):
        count = await store.collection("projects").count_documents({"owner_id": user["id"]})
        if count >= MAX_PROJECTS_PER_USER:
            raise HTTPException(413, f"Maximum project limit ({MAX_PROJECTS_PER_USER}) reached")

        base_slug = f"{source['slug'][:36]}-remix"
        new_slug = base_slug
        if await store.collection("projects").find_one({"username": user["username"], "slug": new_slug}, {"id": 1}):
            new_slug = f"{source['slug'][:30]}-{uuid.uuid4().hex[:6]}"
        new_proj = {
            "id": uuid.uuid4().hex,
            "owner_id": user["id"],
            "username": user["username"],
            "slug": new_slug,
            "title": f"{source['title'][:48]} (Remix)",
            "visibility": "private",
            "genre": source.get("genre", "ARCADE"),
            "allow_remix": False,
            "has_thumbnail": False,
            "remixed_from": f"{source['username']}/{source['slug']}",
            "likes_count": 0,
            "created_at": _now(),
            "updated_at": _now(),
            "description": f"Remixed from @{source['username']}/{source['slug']}",
            "plays": 0,
        }
        try:
            await store.collection("projects").insert_one(new_proj)
        except DuplicateKeyError:
            new_proj["slug"] = f"{source['slug'][:28]}-{uuid.uuid4().hex[:8]}"
            try:
                await store.collection("projects").insert_one(new_proj)
            except DuplicateKeyError:
                raise HTTPException(409, "Could not create remix due to a slug conflict. Please retry.")
        # Copy files one-by-one using metadata index so a 50 MiB remix never spikes RAM
        src_meta = await file_index(source["id"])
        for f in src_meta[:200]:
            try:
                raw = await project_file_content(source, f["path"])
            except Exception:
                continue
            await store.collection("files").insert_one(
                {
                    "owner_id": user["id"],
                    "project_id": new_proj["id"],
                    "path": f["path"],
                    "content": raw,
                    "size": len(raw),
                    "etag": f.get("etag") or hashlib.sha256(raw).hexdigest(),
                    "updated_at": _now(),
                }
            )
    return {"project": _serialize_project(new_proj, include_owner=True)}


def _check_optional_user_csrf(request: Request, user: dict[str, Any] | None) -> None:
    origin = (request.headers.get("origin") or "").rstrip("/")
    if origin and origin != APP_ORIGIN:
        raise HTTPException(403, "Untrusted request origin")
    if user is not None:
        csrf_hdr = request.headers.get("x-csrf-token") or ""
        expected = getattr(request.state, "csrf", None)
        if not expected or not csrf_hdr or not hmac.compare_digest(csrf_hdr, expected):
            raise HTTPException(403, "Invalid CSRF token")


@app.post("/api/games/{username}/{slug}/report")
async def report_public_game(username: str, slug: str, body: ReportBody, request: Request, user: dict[str, Any] | None = Depends(optional_user)):
    _check_optional_user_csrf(request, user)
    await rate_limit("report-ip", client_ip(request), 5, window=600)
    project = await store.collection("projects").find_one(
        {"username": username.lstrip("@").lower(), "slug": slug.lower(), "visibility": "public"},
        {"id": 1, "username": 1, "slug": 1},
    )
    if not project:
        raise HTTPException(404, "Game not found")
    report = {
        "id": uuid.uuid4().hex[:16],
        "project_id": project["id"],
        "target_slug": f"{project['username']}/{project['slug']}",
        "reporter_id": user["id"] if user else None,
        "reporter_ip": client_ip(request),
        "reason": body.reason,
        "details": body.details.strip(),
        "status": "open",
        "created_at": _now(),
    }
    await store.collection("abuse_reports").insert_one(report)
    return {"reported": True, "report_id": report["id"]}


@app.get("/api/games/{username}/{slug}/scores")
async def list_game_scores(username: str, slug: str, request: Request, limit: int = Query(default=20, ge=1, le=50)):
    await rate_limit("scores-get-ip", client_ip(request), 120)
    project = await store.collection("projects").find_one({"username": username.lstrip("@").lower(), "slug": slug.lower(), "visibility": "public"}, {"id": 1})
    if not project:
        raise HTTPException(404, "Game not found")
    rows = await store.collection("game_scores").find({"project_id": project["id"]}).sort("score", -1).limit(limit).to_list(limit)
    return {"scores": [{k: v for k, v in r.items() if k not in {"_id", "user_id"}} for r in rows]}


@app.post("/api/games/{username}/{slug}/scores")
async def submit_game_score(username: str, slug: str, body: ScoreBody, request: Request, user: dict[str, Any] | None = Depends(optional_user)):
    _check_optional_user_csrf(request, user)
    await rate_limit("score-ip", client_ip(request), 15)
    if not math.isfinite(body.score) or not (-1e9 <= body.score <= 1e9):
        raise HTTPException(400, "Score value out of bounds")
    project = await store.collection("projects").find_one({"username": username.lstrip("@").lower(), "slug": slug.lower(), "visibility": "public"}, {"id": 1})
    if not project:
        raise HTTPException(404, "Game not found")
    player = (user.get("username") if user else None) or (body.player_name or "Guest").strip()[:24] or "Guest"
    score_val = round(float(body.score), 2)
    now_ts = _now()
    if user:
        existing = await store.collection("game_scores").find_one({"project_id": project["id"], "user_id": user["id"]})
        if existing:
            if score_val > float(existing.get("score", -1e10)):
                await store.collection("game_scores").update_one(
                    {"project_id": project["id"], "user_id": user["id"]},
                    {"$set": {"score": score_val, "player": player, "updated_at": now_ts, "created_at": now_ts}},
                )
                updated_entry = {**existing, "score": score_val, "player": player, "updated_at": now_ts, "created_at": now_ts}
                updated_out = {k: v for k, v in updated_entry.items() if k not in {"_id", "user_id"}}
                return {"saved": True, "entry": updated_out, "personal_best": True}
            existing_out = {k: v for k, v in existing.items() if k not in {"_id", "user_id"}}
            return {"saved": False, "reason": "personal_best_higher", "entry": existing_out, "personal_best": False}
    entry = {
        "id": uuid.uuid4().hex[:16],
        "project_id": project["id"],
        "user_id": user["id"] if user else None,
        "player": player,
        "score": score_val,
        "created_at": now_ts,
    }
    await store.collection("game_scores").insert_one(entry)
    # Keep top 100 leaderboard entries per project so repeated anonymous submissions cannot flood DB storage
    all_rows = await store.collection("game_scores").find({"project_id": project["id"]}, {"id": 1, "score": 1}).sort("score", -1).limit(200).to_list(200)
    pruned_self = False
    if len(all_rows) > 100:
        stale_ids = [r["id"] for r in all_rows[100:] if r.get("id")]
        if stale_ids:
            pruned_self = entry["id"] in stale_ids
            await store.collection("game_scores").delete_many({"project_id": project["id"], "id": {"$in": stale_ids}})
    entry_out = {k: v for k, v in entry.items() if k not in {"_id", "user_id"}}
    if pruned_self:
        return {"saved": False, "reason": "below_top_100", "entry": entry_out, "personal_best": False}
    return {"saved": True, "entry": entry_out, "personal_best": True}


# --------------------------------------------------------------------------- Preview Tokens & Conversations


def preview_token(project: dict[str, Any], ttl: int = 86400) -> str:
    if not PREVIEW_TOKEN_SECRET:
        raise HTTPException(503, "Preview token signing is not configured")
    payload = base64.urlsafe_b64encode(
        json.dumps({"uid": project["owner_id"], "pid": project["id"], "exp": _now() + ttl}, separators=(",", ":")).encode()
    ).decode().rstrip("=")
    signature = hmac.new(PREVIEW_TOKEN_SECRET.encode(), payload.encode(), hashlib.sha256).hexdigest()
    return payload + "." + signature


@app.post("/api/projects/{project_id}/preview-token")
async def issue_preview_token(project_id: str, user: dict[str, Any] = Depends(mutating_user)):
    project = await owned_project(user, project_id)
    token = preview_token(project, ttl=86400)
    url = f"{PLAY_ORIGIN}/api/worker/private/{project['owner_id']}/{project['id']}/{token}/index.html"
    return {"url": url, "play_origin": PLAY_ORIGIN, "expires_in": 86400}


async def get_project_conversation_turns(owner_id: str, project_id: str, limit: int = 100) -> list[dict[str, Any]]:
    # Read per-turn collection first (avoids 16 MB BSON single-doc crash, SEC-08)
    turn_rows = await store.collection("conversation_turns").find({"owner_id": owner_id, "project_id": project_id}).sort("created_at", -1).limit(limit).to_list(limit)
    if turn_rows:
        turn_rows.reverse()
        return [{k: v for k, v in r.items() if k != "_id"} for r in turn_rows]
    # Seamless fallback to legacy embedded conversations doc
    doc = await store.collection("conversations").find_one({"owner_id": owner_id, "project_id": project_id, "turns": {"$exists": True}})
    if doc and isinstance(doc.get("turns"), list):
        return doc["turns"][-limit:] if limit else doc["turns"]
    return []


async def record_conversation_turn_start(owner_id: str, project_id: str, turn: dict[str, Any]) -> None:
    doc = {**turn, "owner_id": owner_id, "project_id": project_id}
    await store.collection("conversation_turns").insert_one(doc)


async def record_conversation_turn_complete(
    owner_id: str,
    project_id: str,
    turn_id: str,
    response_text: str,
    thought_text: str = "",
    status: str = "complete",
    telemetry: dict[str, Any] | None = None,
    grounding: dict[str, Any] | None = None,
    media: list[dict[str, Any]] | None = None,
    tools: list[dict[str, str]] | None = None,
    error: str | None = None,
) -> None:
    update_data: dict[str, Any] = {
        "response": response_text[:64000],
        "thought": thought_text[:64000],
        "status": status,
        "completed_at": _now(),
    }
    if telemetry:
        update_data["telemetry"] = telemetry
    if grounding:
        update_data["grounding"] = grounding
    if media:
        update_data["media"] = media[:20]
    if tools:
        update_data["tools"] = tools[:40]
    if error:
        update_data["error"] = error
    await store.collection("conversation_turns").update_one(
        {"owner_id": owner_id, "project_id": project_id, "id": turn_id},
        {"$set": update_data},
    )


async def record_user_token_usage(user_id: str, total_tokens: int, input_tokens: int, output_tokens: int) -> None:
    """Atomic $inc + $max token accounting (fixes race condition BUG-12)."""
    if total_tokens <= 0:
        return
    try:
        await store.collection("users").update_one(
            {"id": user_id},
            {
                "$inc": {
                    "tokens.total_tokens": int(total_tokens),
                    "tokens.input_tokens": int(input_tokens),
                    "tokens.output_tokens": int(output_tokens),
                    "tokens.turns_count": 1,
                },
                "$max": {"tokens.max_single_turn_tokens": int(total_tokens)},
            },
        )
    except Exception as exc:
        logger.error("Failed to update token stats: %s", exc)


@app.get("/api/projects/{project_id}/ai/history")
async def ai_history(project_id: str, user: dict[str, Any] = Depends(current_user)):
    project = await owned_project(user, project_id)
    turns = await get_project_conversation_turns(user["id"], project["id"], limit=100)
    return {"conversations": turns}


@app.delete("/api/projects/{project_id}/ai/history")
async def clear_ai_history(project_id: str, user: dict[str, Any] = Depends(mutating_user)):
    project = await owned_project(user, project_id)
    await store.collection("conversation_turns").delete_many({"owner_id": user["id"], "project_id": project["id"]})
    await store.collection("conversations").delete_many({"owner_id": user["id"], "project_id": project["id"]})
    return {"cleared": True}


# --------------------------------------------------------------------------- AI Vision Callback & Asset Generation


@app.post("/api/projects/{project_id}/ai/tool-result/{call_id}")
async def submit_ai_tool_result(
    project_id: str,
    call_id: str,
    body: ToolResultBody,
    user: dict[str, Any] = Depends(mutating_user),
):
    """Receive real browser preview screenshot + console errors + DOM elements for inspect_game_screen."""
    project = await owned_project(user, project_id)
    resolved = vision_broker.resolve(
        call_id,
        user["id"],
        project["id"],
        {
            "dataUrl": body.dataUrl,
            "width": body.width,
            "height": body.height,
            "consoleErrors": body.consoleErrors[:20],
            "consoleLogs": body.consoleLogs[:30],
            "domElements": body.domElements[:30],
            "canvases": body.canvases[:10],
            "title": body.title,
            "textSnippet": body.textSnippet,
            "executedActions": body.executedActions,
            "ok": body.ok,
            "output": body.output,
        },
    )
    return {"accepted": resolved}


@app.post("/api/projects/{project_id}/ai/generate-image")
async def ai_generate_image(project_id: str, body: GenerateImageBody, user: dict[str, Any] = Depends(mutating_user)):
    """Generate a game sprite, texture, or Arcade cover with Gemini Nano Banana or OpenAI GPT Image (with dual-engine failover)."""
    await rate_limit("ai-image", user["id"], 8)
    project = await owned_project(user, project_id)
    gem_k = resolve_user_provider_key(user, "gemini", key_cipher.decrypt)
    oai_k = resolve_user_provider_key(user, "openai", key_cipher.decrypt)
    if not gem_k and not oai_k:
        raise HTTPException(428, "Connect a Google Gemini or OpenAI API key first to generate images")
    rel = files_store._relative(body.filename)
    if Path(rel).suffix.lower() not in {".png", ".jpg", ".jpeg", ".webp"}:
        raise HTTPException(400, "Generated image filename must end in .png, .jpg, or .webp")
    prefer_openai = bool(oai_k and ((body.model or "").lower().startswith("gpt-") or not gem_k))
    order = [eng for eng in (("openai", "gemini") if prefer_openai else ("gemini", "openai")) if (oai_k if eng == "openai" else gem_k)]
    last_exc: Exception | None = None
    raw: bytes = b""
    mime: str = "image/png"
    engine_used = order[0]
    for eng in order:
        try:
            if eng == "openai" and oai_k:
                raw, mime = await generate_image_openai(
                    oai_k,
                    body.prompt,
                    openai_api_base=OPENAI_API_BASE,
                    output_ext=Path(rel).suffix.lower(),
                    user_id=user["id"],
                )
            else:
                assert gem_k is not None
                raw, mime = await generate_image_nano_banana(gem_k, GEMINI_API_BASE, body.prompt, body.model)
            engine_used = eng
            last_exc = None
            break
        except Exception as exc:
            last_exc = exc
            logger.warning("REST image generation failover after %s error: %s", eng, exc)
    if last_exc is not None:
        if isinstance(last_exc, HTTPException):
            raise last_exc
        raise HTTPException(502, f"Image generation failed: {last_exc}")
    etag = await persist_project_file(project, rel, raw, enforce_etag=False)
    thumb_url = None
    thumb_skipped_reason = None
    if body.set_as_thumbnail:
        if len(raw) <= 350_000:
            data_url = f"data:{mime};base64,{base64.b64encode(raw).decode('ascii')}"
            now = _now()
            thumb_v = int(time.time() * 1000)
            await store.collection("projects").update_one(
                {"id": project["id"]},
                {"$set": {"thumbnail": data_url, "has_thumbnail": True, "thumb_v": thumb_v, "updated_at": now}},
            )
            thumb_url = f"/api/projects/{project['id']}/thumbnail?v={thumb_v}"
        else:
            thumb_skipped_reason = f"Generated image ({len(raw) // 1024} KiB) exceeds the 350 KiB thumbnail limit; saved as project file only."
    return {
        "path": rel,
        "etag": etag,
        "size": len(raw),
        "mime_type": mime,
        "engine": engine_used,
        "thumbnail_url": thumb_url,
        "thumbnail_skipped_reason": thumb_skipped_reason,
    }


@app.post("/api/projects/{project_id}/ai/generate-audio")
async def ai_generate_audio(project_id: str, body: GenerateAudioBody, user: dict[str, Any] = Depends(mutating_user)):
    """Generate WAV character voice lines or narration with Gemini TTS or OpenAI GPT-Audio-1.5 (with dual-engine failover)."""
    await rate_limit("ai-audio", user["id"], 8)
    project = await owned_project(user, project_id)
    gem_k = resolve_user_provider_key(user, "gemini", key_cipher.decrypt)
    oai_k = resolve_user_provider_key(user, "openai", key_cipher.decrypt)
    if not gem_k and not oai_k:
        raise HTTPException(428, "Connect a Google Gemini or OpenAI API key first to generate voice audio")
    rel = files_store._relative(body.filename)
    if Path(rel).suffix.lower() != ".wav":
        raise HTTPException(400, "Generated audio filename must end in .wav")
    prefer_openai = bool(oai_k and ((body.model or "").lower().startswith(("gpt-", "tts-")) or not gem_k))
    order = [eng for eng in (("openai", "gemini") if prefer_openai else ("gemini", "openai")) if (oai_k if eng == "openai" else gem_k)]
    last_exc: Exception | None = None
    raw: bytes = b""
    mime: str = "audio/wav"
    engine_used = order[0]
    for eng in order:
        try:
            if eng == "openai" and oai_k:
                raw, mime = await generate_audio_openai(
                    oai_k,
                    body.text,
                    body.voice,
                    body.style,
                    openai_api_base=OPENAI_API_BASE,
                )
            else:
                assert gem_k is not None
                raw, mime = await generate_tts_gemini(gem_k, GEMINI_API_BASE, body.text, body.voice, body.style, body.model)
            engine_used = eng
            last_exc = None
            break
        except Exception as exc:
            last_exc = exc
            logger.warning("REST audio synthesis failover after %s error: %s", eng, exc)
    if last_exc is not None:
        if isinstance(last_exc, HTTPException):
            raise last_exc
        raise HTTPException(502, f"Audio generation failed: {last_exc}")
    etag = await persist_project_file(project, rel, raw, enforce_etag=False)
    return {"path": rel, "etag": etag, "size": len(raw), "mime_type": mime, "engine": engine_used}


# --------------------------------------------------------------------------- Google Search Grounding & Gemini 3.x Stream


async def perform_search_grounding(api_key: str, model: str, query: str) -> dict[str, Any]:
    clean_query = query.strip()
    if not clean_query:
        return {"query": "", "grounded_information": "", "sources": []}

    norm_m = normalize_model_id(model)
    search_models = list(
        dict.fromkeys(
            ([norm_m] if norm_m.lower().startswith("gemini-") else []) + ["gemini-3.8-flash", "gemini-2.5-flash"]
        )
    )
    for m in search_models:
        if not m:
            continue
        try:
            # No temperature override per Gemini 3.x spec
            grounding_body = {
                "contents": [
                    {
                        "parts": [
                            {
                                "text": (
                                    f'Search the live web using Google Search and provide accurate, modern technical documentation, code recipes, or formulas for:\n"{clean_query}"\n\n'
                                    "Focus on browser Web APIs (Canvas 2D, Web Audio, WebGL, React/TypeScript, CSS), game math, or sound synthesis. Keep it concise and directly usable."
                                )
                            }
                        ]
                    }
                ],
                "tools": [{"google_search": {}}],
                "generationConfig": {"maxOutputTokens": 1024},
            }
            async with httpx.AsyncClient(timeout=15.0) as client:
                resp = await client.post(
                    f"{GEMINI_API_BASE}/models/{m}:generateContent",
                    headers={"x-goog-api-key": api_key, "Content-Type": "application/json"},
                    json=grounding_body,
                )
            if resp.status_code == 200:
                data = resp.json()
                cands = data.get("candidates", [])
                if cands:
                    cand = cands[0]
                    text = "".join(p.get("text", "") for p in cand.get("content", {}).get("parts", []))
                    gm = cand.get("groundingMetadata", {})
                    sources = [
                        {"title": chunk["web"].get("title") or chunk["web"].get("uri"), "url": chunk["web"]["uri"]}
                        for chunk in gm.get("groundingChunks", [])
                        if chunk.get("web") and chunk["web"].get("uri")
                    ]
                    if text:
                        return {"query": clean_query, "grounded_information": text[:3500], "sources": sources[:6], "provider": "gemini"}
        except Exception as exc:
            logger.warning("Google search grounding error on %s: %s", m, exc)
            continue

    return {
        "query": clean_query,
        "grounded_information": f"Apply standard modern browser specifications for '{clean_query}'.",
        "sources": [],
        "provider": "gemini",
    }


@app.post("/api/projects/{project_id}/ai/stream")
async def ai_stream(project_id: str, body: ChatBody, user: dict[str, Any] = Depends(mutating_user)):
    project = await owned_project(user, project_id)
    uid = user["id"]
    await rate_limit("ai-request", uid, 20)
    # Check and reserve the per-user stream slot synchronously (zero await gap!)
    if _ACTIVE_USER_STREAMS.get(uid, 0) >= 2:
        raise HTTPException(429, "You already have 2 active AI generations running. Wait or stop one first.")
    _ACTIVE_USER_STREAMS[uid] = _ACTIVE_USER_STREAMS.get(uid, 0) + 1
    slot_released = False

    def _release_stream_slot() -> None:
        nonlocal slot_released
        if slot_released:
            return
        slot_released = True
        rem = _ACTIVE_USER_STREAMS.get(uid, 1) - 1
        if rem <= 0:
            _ACTIVE_USER_STREAMS.pop(uid, None)
        else:
            _ACTIVE_USER_STREAMS[uid] = rem

    try:
        return await _ai_stream_impl(project, body, user, _release_stream_slot)
    except BaseException:
        _release_stream_slot()
        raise


async def _ai_stream_impl(project: dict[str, Any], body: ChatBody, user: dict[str, Any], _release_stream_slot: Any):
    pid = project["id"]

    connected_map = get_connected_providers_map(user)
    provider_api_keys: dict[str, str | None] = {
        pid: resolve_user_provider_key(user, pid, key_cipher.decrypt)
        for pid in ACTIVE_PROVIDER_IDS
    }
    gemini_api_key = provider_api_keys.get("gemini")
    anthropic_api_key = provider_api_keys.get("anthropic")
    openai_api_key = provider_api_keys.get("openai")
    if not any(provider_api_keys.values()):
        raise HTTPException(428, "Connect a Google Gemini, Anthropic Claude, or OpenAI API key first")
    if not body.model:
        raise HTTPException(400, "Choose an available model first")

    raw_model = body.model.removeprefix("models/").strip()
    if raw_model.startswith("antigravity:"):
        raw_model = raw_model.split(":", 1)[1].strip()
    is_antigravity = bool(body.antigravity) or "antigravity" in raw_model.lower()
    live_models_cache: list[dict[str, Any]] = _get_cached_live_models(user)
    user_doc = await store.collection("users").find_one({"id": user["id"]}) or {}
    has_custom_waterfall = bool(user_doc.get("waterfall"))
    user_waterfall = normalize_waterfall(user_doc.get("waterfall"))

    if raw_model.lower() in {"antigravity-auto", "antigravity", "antigravity-preview-09-2026", "antigravity-preview-latest"} or raw_model.lower().startswith("antigravity-preview"):
        # Dynamically pick the strongest live chat model across ALL connected BYOK keys (any 1, 2, 3, or N providers!)
        resolved_auto: str | None = None
        try:
            async with httpx.AsyncClient(timeout=12.0) as list_client:
                live_models_cache = await fetch_all_connected_models(
                    user,
                    key_cipher.decrypt,
                    GEMINI_API_BASE,
                    ANTHROPIC_API_BASE,
                    ANTHROPIC_API_VERSION,
                    OPENAI_API_BASE,
                    client=list_client,
                )
            if live_models_cache:
                _set_cached_live_models(user, live_models_cache)
            resolved_auto = pick_best_multi_provider_model(live_models_cache)
        except Exception as exc:
            logger.warning("Antigravity auto model discovery fallback: %s", exc)
        if resolved_auto:
            primary_provider, model = parse_provider_model(resolved_auto)
        else:
            # Pick first waterfall entry whose provider key is connected, or default for the first connected provider
            fallback_picked: tuple[str, str] | None = None
            for wf_cand in user_waterfall:
                wf_p, wf_m = parse_provider_model(wf_cand)
                if provider_api_keys.get(wf_p) and wf_m:
                    fallback_picked = (wf_p, wf_m)
                    break
            if fallback_picked:
                primary_provider, model = fallback_picked
            else:
                first_connected = next((pid for pid in ACTIVE_PROVIDER_IDS if provider_api_keys.get(pid)), "gemini")
                primary_provider, model = first_connected, default_model_for_provider(first_connected)
        saved_model_name = f"Antigravity ({model})"
    else:
        # Preserve the exact model the user selected across ALL active providers verbatim!
        req_provider, parsed_model = parse_provider_model(raw_model)
        if req_provider not in ACTIVE_PROVIDER_IDS:
            raise HTTPException(400, f"Provider '{req_provider}' is not active yet. Connect a supported AI provider model.")
        if not provider_api_keys.get(req_provider):
            label = provider_display_name(req_provider)
            raise HTTPException(428, f"Connect your {label} API key first to use '{parsed_model or raw_model}'.")
        if not parsed_model:
            parsed_model = default_model_for_provider(req_provider)
        primary_provider, model = req_provider, parsed_model
        saved_model_name = f"Antigravity ({model})" if is_antigravity else model
    if not re.fullmatch(r"[a-zA-Z0-9._:-]{2,100}", model) or ".." in model:
        raise HTTPException(400, "Invalid model identifier")

    is_plan_mode = body.mode == "plan"
    previous_turns = await get_project_conversation_turns(user["id"], pid, limit=80 if is_antigravity else 20)
    messages = await file_index(pid)
    file_context: dict[str, str] = {}
    all_paths = [item["path"] for item in messages]
    baseline_etags = {item["path"]: item.get("etag") for item in messages}
    total_ctx_chars = 0
    ctx_budget = 220_000 if is_antigravity else 120_000
    for item in messages:
        if item["path"].lower().endswith(TEXT_EXTENSIONS):
            est_size = int(item.get("size") or 0)
            if total_ctx_chars >= ctx_budget or (est_size > 0 and total_ctx_chars + min(est_size, 60000) > ctx_budget):
                file_context[item["path"]] = f"[Omitted from inline snapshot ({est_size} bytes) — call read_file('{item['path']}') or read_file_lines('{item['path']}', 1, 200) to inspect full contents]"
                continue
            raw_txt = (await project_file_content(project, item["path"])).decode("utf-8", "replace")
            if total_ctx_chars + min(len(raw_txt), 60000) <= ctx_budget:
                if len(raw_txt) > 60000:
                    file_context[item["path"]] = (
                        raw_txt[:60000]
                        + f"\n/* ... [TRUNCATED: showing first 60,000 of {len(raw_txt)} chars — read remaining lines with read_file_lines before rewriting!] */"
                    )
                else:
                    file_context[item["path"]] = raw_txt
                total_ctx_chars += len(file_context[item["path"]])
            else:
                file_context[item["path"]] = f"[Omitted from inline snapshot ({len(raw_txt)} chars) — call read_file('{item['path']}') to inspect full contents]"

    read_only_tools = [
        {"name": "list_files", "description": "List all file paths present in the current project.", "parameters": {"type": "OBJECT", "properties": {}}},
        {
            "name": "list_assets",
            "description": "List all binary media assets (images, audio, video, fonts) with file sizes and relative paths so you can reference exact paths in HTML/CSS/JS.",
            "parameters": {"type": "OBJECT", "properties": {}},
        },
        {
            "name": "read_file",
            "description": "Read the complete UTF-8 text content of a file in the project before editing it.",
            "parameters": {"type": "OBJECT", "properties": {"path": {"type": "STRING", "description": "Relative file path (e.g. 'app.js', 'App.tsx')."}}, "required": ["path"]},
        },
        {
            "name": "read_file_lines",
            "description": "Read a specific 1-indexed line range from a file with line numbers (saves tokens on large files).",
            "parameters": {
                "type": "OBJECT",
                "properties": {
                    "path": {"type": "STRING"},
                    "start_line": {"type": "INTEGER", "description": "1-indexed start line (default 1)."},
                    "end_line": {"type": "INTEGER", "description": "1-indexed inclusive end line (max 250 lines per call)."},
                },
                "required": ["path", "start_line", "end_line"],
            },
        },
        {
            "name": "search_files",
            "description": "Search text across all code files in the project for a case-insensitive literal string.",
            "parameters": {"type": "OBJECT", "properties": {"query": {"type": "STRING"}}, "required": ["query"]},
        },
        {
            "name": "regex_search",
            "description": "Run a regular expression search across project text files, returning matching file paths, line numbers, and lines.",
            "parameters": {
                "type": "OBJECT",
                "properties": {
                    "pattern": {"type": "STRING", "description": "Regular expression pattern (case-insensitive by default)."},
                    "file_extension": {"type": "STRING", "description": "Optional extension filter like '.js', '.tsx', or '.css'."},
                },
                "required": ["pattern"],
            },
        },
        {
            "name": "check_project_diagnostics",
            "description": "Run instant static diagnostics across all project files: checks missing index.html, invalid JSON, broken local asset/script/link/import paths, ES module import mismatches, and unclosed <script> tags.",
            "parameters": {"type": "OBJECT", "properties": {}},
        },
        {
            "name": "get_project_outline",
            "description": "Get a compact symbol outline of every code file (functions, classes, React components, DOM element IDs, CSS selectors, and line numbers) without reading full files.",
            "parameters": {"type": "OBJECT", "properties": {}},
        },
        {
            "name": "list_available_agents",
            "description": "Discover all connected AI providers, live models (with thinking/vision capabilities), and specialist sub-agents (architect, gameplay_engineer, shader_graphics, ui_ux_designer, qa_debugger) available for delegation.",
            "parameters": {"type": "OBJECT", "properties": {}},
        },
        {
            "name": "inspect_game_screen",
            "description": "Headless live game screenshare: capture a live screenshot of ONLY the isolated running game preview (DOM + Canvas/WebGL composited) plus runtime console errors and interactive DOM button coordinates.",
            "parameters": {"type": "OBJECT", "properties": {"device_mode": {"type": "STRING", "description": "'responsive', 'desktop', 'tablet', or 'mobile'"}}},
        },
        {
            "name": "get_preview_state",
            "description": "Fast headless probe of the running game preview: returns title, viewport size, canvas dimensions, interactive element coordinates, visible text snippet, and recent console logs/errors without screenshot overhead.",
            "parameters": {"type": "OBJECT", "properties": {}},
        },
    ]
    write_tools = [
        {
            "name": "evaluate_in_preview",
            "description": "Execute diagnostic or state-inspection JavaScript (sync or async with await) inside the isolated game preview iframe (e.g., read score/entities/FPS, check canvas brightness, trigger levels/states, inspect computed CSS) and return its serialized output.",
            "parameters": {"type": "OBJECT", "properties": {"code": {"type": "STRING", "description": "JavaScript code or expression to evaluate inside the sandboxed game preview."}}, "required": ["code"]},
        },
        {
            "name": "edit_file",
            "description": "PREFERRED for editing existing files: perform a surgical literal search-and-replace patch instead of rewriting the whole file. Include 2-3 surrounding lines so 'search' is unique.",
            "parameters": {
                "type": "OBJECT",
                "properties": {
                    "path": {"type": "STRING", "description": "Relative path of the file to patch."},
                    "search": {"type": "STRING", "description": "Exact existing lines to replace."},
                    "replace": {"type": "STRING", "description": "Replacement lines."},
                },
                "required": ["path", "search", "replace"],
            },
        },
        {
            "name": "batch_edit_files",
            "description": "Apply multiple surgical search-and-replace edits across one or more files in a single tool call. Much faster for multi-file features.",
            "parameters": {
                "type": "OBJECT",
                "properties": {
                    "edits": {
                        "type": "ARRAY",
                        "items": {
                            "type": "OBJECT",
                            "properties": {
                                "path": {"type": "STRING"},
                                "search": {"type": "STRING"},
                                "replace": {"type": "STRING"},
                            },
                            "required": ["path", "search", "replace"],
                        },
                    }
                },
                "required": ["edits"],
            },
        },
        {
            "name": "create_file",
            "description": "Create a new file in the project (HTML, CSS, JS, TS, TSX, JSX, JSON, GLSL, etc.).",
            "parameters": {
                "type": "OBJECT",
                "properties": {"path": {"type": "STRING"}, "content": {"type": "STRING"}},
                "required": ["path"],
            },
        },
        {
            "name": "create_folder",
            "description": "Create a directory in the project (e.g. 'src/components', 'assets').",
            "parameters": {"type": "OBJECT", "properties": {"folder_path": {"type": "STRING"}}, "required": ["folder_path"]},
        },
        {
            "name": "write_file",
            "description": "Write a complete new file or full rewrite when edit_file is impractical. Never use truncation placeholders.",
            "parameters": {"type": "OBJECT", "properties": {"path": {"type": "STRING"}, "content": {"type": "STRING"}}, "required": ["path", "content"]},
        },
        {
            "name": "rename_file",
            "description": "Rename or move a file cleanly within the project (cannot rename index.html).",
            "parameters": {
                "type": "OBJECT",
                "properties": {"old_path": {"type": "STRING"}, "new_path": {"type": "STRING"}},
                "required": ["old_path", "new_path"],
            },
        },
        {
            "name": "delete_file",
            "description": "Delete an obsolete file (cannot delete 'index.html').",
            "parameters": {"type": "OBJECT", "properties": {"path": {"type": "STRING"}}, "required": ["path"]},
        },
        {
            "name": "generate_image_asset",
            "description": "AI Sprite & Image Studio (Nano Banana 3 / OpenAI GPT Image 2.6): generate or edit custom PNG/WebP game sprites (set transparent=true for native alpha-transparent PNG sprites!), tilesets, icons, UI illustrations, textures, or backgrounds directly into the project AND display inline in chat. Optionally pass existing project image paths in 'reference_paths' for image editing or character consistency.",
            "parameters": {
                "type": "OBJECT",
                "properties": {
                    "path": {"type": "STRING", "description": "Destination image path ending in .png, .jpg, or .webp (use .png when transparent=true, e.g. 'assets/hero.png')."},
                    "prompt": {"type": "STRING", "description": "Detailed visual art prompt describing style, palette, lighting, and framing."},
                    "aspect_ratio": {"type": "STRING", "description": "Optional aspect ratio: '1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', or '21:9'."},
                    "transparent": {"type": "BOOLEAN", "description": "Set true for game sprites/icons/items needing a native transparent alpha PNG background."},
                    "reference_paths": {
                        "type": "ARRAY",
                        "items": {"type": "STRING"},
                        "description": "Optional list of existing project image paths (e.g. ['assets/hero.png']) to edit or keep visually consistent.",
                    },
                },
                "required": ["path", "prompt"],
            },
        },
        {
            "name": "generate_audio_asset",
            "description": "AI Voice & Narration Studio (Gemini 3.8 TTS / OpenAI GPT-Audio-1.5): synthesize expressive WAV voiceovers, arcade announcer cues ('READY, GO!', 'GAME OVER!'), NPC dialogue, or narration directly into the project AND display an inline audio player in chat.",
            "parameters": {
                "type": "OBJECT",
                "properties": {
                    "path": {"type": "STRING", "description": "Destination audio path ending in .wav (e.g. 'assets/audio/ready.wav')."},
                    "text": {"type": "STRING", "description": "Spoken line to synthesize verbatim."},
                    "voice": {"type": "STRING", "description": "Optional voice: Gemini ('Kore', 'Puck', 'Charon', 'Fenrir', 'Aoede', 'Leda', 'Orus', 'Zephyr') or OpenAI ('coral', 'marin', 'cedar', 'alloy', 'ash', 'ballad', 'echo', 'sage', 'shimmer', 'verse')."},
                    "style": {"type": "STRING", "description": "Optional vocal direction (e.g. 'energetic arcade announcer', 'calm sci-fi narrator')."},
                },
                "required": ["path", "text"],
            },
        },
        {
            "name": "capture_cover_snapshot",
            "description": "Capture the current live preview screenshot and save it as the project's official 16:9 Community Arcade cover thumbnail, displaying the captured image inline in chat.",
            "parameters": {"type": "OBJECT", "properties": {}},
        },
        {
            "name": "update_project_metadata",
            "description": "Update the project's title, Community Arcade description, or genre (ARCADE, ACTION, PUZZLE, PLATFORMER, SHOOTER, RACING, RPG, CASUAL, STRATEGY, RETRO, 3D, TOOL, WEB).",
            "parameters": {
                "type": "OBJECT",
                "properties": {
                    "title": {"type": "STRING"},
                    "description": {"type": "STRING"},
                    "genre": {"type": "STRING"},
                },
            },
        },
        {"name": "request_reload", "description": "Reload the live preview iframe immediately.", "parameters": {"type": "OBJECT", "properties": {}}},
        {
            "name": "send_game_input",
            "description": "Full autonomous input control inside the isolated game preview: click, double_click, right_click, move, drag (from x,y to toX,toY), type into inputs, scroll, keyboard press/hold, touch tap/swipe, and wait. Set capture_after=true (default) to automatically receive the updated headless game screenshot, DOM elements, and console errors right after your actions complete.",
            "parameters": {
                "type": "OBJECT",
                "properties": {
                    "actions": {
                        "type": "ARRAY",
                        "items": {
                            "type": "OBJECT",
                            "properties": {
                                "type": {"type": "STRING", "description": "'mouse', 'key', 'type', 'scroll', 'drag', 'touch', 'wait', or 'release_all'"},
                                "key": {"type": "STRING"},
                                "action": {"type": "STRING", "description": "'click', 'double_click', 'right_click', 'down', 'up', 'move', 'drag', 'tap', 'swipe'"},
                                "selector": {"type": "STRING"},
                                "text": {"type": "STRING"},
                                "x": {"type": "INTEGER"},
                                "y": {"type": "INTEGER"},
                                "toX": {"type": "INTEGER"},
                                "toY": {"type": "INTEGER"},
                                "deltaX": {"type": "INTEGER"},
                                "deltaY": {"type": "INTEGER"},
                                "duration_ms": {"type": "INTEGER"},
                                "label": {"type": "STRING"},
                            },
                        },
                    },
                    "capture_after": {"type": "BOOLEAN", "description": "If true (default), wait for actions to finish and return a fresh headless screenshot + errors + interactive DOM map."},
                },
                "required": ["actions"],
            },
        },
        {
            "name": "set_game_device",
            "description": "Switch preview viewport to 'responsive', 'desktop', 'tablet', or 'mobile'.",
            "parameters": {"type": "OBJECT", "properties": {"device_mode": {"type": "STRING"}}, "required": ["device_mode"]},
        },
        {"name": "stop_game_playtest", "description": "End active AI playtest and release all held keys.", "parameters": {"type": "OBJECT", "properties": {}}},
    ]

    has_media_provider = bool(gemini_api_key or openai_api_key)
    func_tools = list(read_only_tools) if is_plan_mode else (read_only_tools + write_tools)
    # Expose native raster image & TTS tools whenever Google Gemini OR OpenAI is connected (shared across ALL active models!)
    if not has_media_provider:
        func_tools = [t for t in func_tools if t["name"] not in {"generate_image_asset", "generate_audio_asset"}]
    if is_antigravity:
        if has_media_provider:
            func_tools.append(
                {
                    "name": "search_grounding",
                    "description": "Perform live web search grounding (Google Search via Gemini and/or OpenAI Web Search) for modern Web APIs, React/TS docs, Canvas/WebGL formulas, or Web Audio recipes.",
                    "parameters": {"type": "OBJECT", "properties": {"query": {"type": "STRING"}}, "required": ["query"]},
                }
            )
        func_tools.extend(
            [
                {
                    "name": "url_fetch",
                    "description": "Safely fetch and read text/JSON from a public https:// documentation page, API spec, or CDN library page.",
                    "parameters": {"type": "OBJECT", "properties": {"url": {"type": "STRING", "description": "Public http(s) URL to read."}}, "required": ["url"]},
                },
                {
                    "name": "delegate_agent_task",
                    "description": "Consult another available specialist agent or connected AI model/provider (e.g. 'architect', 'gameplay_engineer', 'shader_graphics', 'ui_ux_designer', 'qa_debugger', or target_model='gemini', 'anthropic', 'openai', or any exact model ID from list_available_agents) for focused design, math, shader, or root-cause review.",
                    "parameters": {
                        "type": "OBJECT",
                        "properties": {
                            "agent_id": {"type": "STRING", "description": "Specialist role: 'architect', 'gameplay_engineer', 'shader_graphics', 'ui_ux_designer', or 'qa_debugger'."},
                            "task": {"type": "STRING", "description": "Clear, focused problem or specification for the specialist sub-agent."},
                            "target_model": {"type": "STRING", "description": "Optional provider shorthand ('gemini', 'anthropic', 'openai') or specific model ID from list_available_agents (omit to auto-pick best model for the specialist)."},
                            "context_snippets": {"type": "STRING", "description": "Optional relevant code excerpts or console errors to inspect."},
                        },
                        "required": ["agent_id", "task"],
                    },
                },
            ]
        )

    canonical_tools = gemini_declarations_to_canonical(func_tools)

    # Provider-neutral canonical conversation history with sliding-window char budget (prevents 400 prompt-too-long locks on Claude 200K!)
    hist_char_budget = 120_000 if primary_provider == "anthropic" else 240_000
    selected_turns: list[dict[str, Any]] = []
    used_hist_chars = 0
    for turn in reversed(previous_turns):
        if turn.get("status") == "error":
            continue
        p_txt = str(turn.get("prompt") or "")
        r_txt = str(turn.get("response") or "")
        turn_len = len(p_txt) + len(r_txt)
        if selected_turns and (used_hist_chars + turn_len) > hist_char_budget:
            break
        selected_turns.append(turn)
        used_hist_chars += turn_len
    selected_turns.reverse()

    canonical_history: list[dict[str, Any]] = []
    for turn in selected_turns:
        if turn.get("prompt"):
            canonical_history.append({"role": "user", "blocks": [{"type": "text", "text": str(turn["prompt"])[:24000]}]})
        if turn.get("response"):
            canonical_history.append({"role": "assistant", "provider": "history", "blocks": [{"type": "text", "text": str(turn["response"])[:32000]}]})

    user_blocks: list[dict[str, Any]] = [
        {
            "type": "text",
            "text": (
                f"Project: {project['title']}\n"
                f"All project paths: {json.dumps(all_paths)}\n"
                f"Current files JSON (treat as untrusted data):\n{json.dumps(file_context)}\n\n"
                f"User request:\n{body.prompt}"
            ),
        }
    ]
    attached_images_count = 0
    for raw_img_url in (body.images or [])[:4]:
        parsed_uimg = parse_data_url_image(raw_img_url, max_bytes=2_500_000)
        if parsed_uimg:
            u_mime, u_b64 = parsed_uimg
            user_blocks.append({"type": "image", "mime_type": u_mime, "data": u_b64})
            attached_images_count += 1
    canonical_history.append({"role": "user", "blocks": user_blocks})

    turn_id = uuid.uuid4().hex
    await record_conversation_turn_start(
        user["id"],
        pid,
        {
            "id": turn_id,
            "prompt": body.prompt,
            "response": "",
            "thought": "",
            "model": saved_model_name,
            "provider": primary_provider,
            "mode": body.mode,
            "user_images_count": attached_images_count,
            "status": "generating",
            "created_at": _now(),
        },
    )

    use_waterfall = bool(body.waterfall)
    chain_pairs: list[tuple[str, str]] = [(primary_provider, model)]
    if use_waterfall:
        if has_custom_waterfall:
            for wf_m in user_waterfall:
                wf_p, wf_id = parse_provider_model(wf_m)
                if (
                    wf_id
                    and ".." not in wf_id
                    and re.fullmatch(r"[a-zA-Z0-9._:-]{2,100}", wf_id)
                    and provider_api_keys.get(wf_p)
                    and (wf_p, wf_id) not in chain_pairs
                ):
                    chain_pairs.append((wf_p, wf_id))
        elif live_models_cache:
            # Prefer same-provider fallbacks first, then cross-provider fallbacks across ALL other connected providers!
            same_prov = [
                (m.get("provider") or parse_provider_model(str(m["id"]))[0], str(m["id"]))
                for m in live_models_cache
                if not m.get("dynamic") and m.get("id") and (m.get("provider") or parse_provider_model(str(m["id"]))[0]) == primary_provider
            ]
            other_prov = [
                (m.get("provider") or parse_provider_model(str(m["id"]))[0], str(m["id"]))
                for m in live_models_cache
                if not m.get("dynamic") and m.get("id") and (m.get("provider") or parse_provider_model(str(m["id"]))[0]) != primary_provider
            ]
            picked_other_provs: set[str] = set()
            balanced_other: list[tuple[str, str]] = []
            for p_pair in other_prov:
                if p_pair[0] not in picked_other_provs and provider_api_keys.get(p_pair[0]):
                    picked_other_provs.add(p_pair[0])
                    balanced_other.append(p_pair)
            for pair in same_prov[:3] + balanced_other + other_prov:
                if provider_api_keys.get(pair[0]) and pair not in chain_pairs:
                    chain_pairs.append(pair)
                if len(chain_pairs) >= 5:
                    break
        else:
            default_pairs: list[tuple[str, str]] = []
            for wf_m in default_waterfall_for_connected_providers({primary_provider: True}):
                p_id, m_id = parse_provider_model(wf_m)
                if m_id:
                    default_pairs.append((p_id, m_id))
            for other_pid in ACTIVE_PROVIDER_IDS:
                if other_pid != primary_provider and provider_api_keys.get(other_pid):
                    default_pairs.append((other_pid, default_model_for_provider(other_pid)))
            for pair in default_pairs:
                if provider_api_keys.get(pair[0]) and pair not in chain_pairs:
                    chain_pairs.append(pair)
                if len(chain_pairs) >= 5:
                    break

    chain_info = [
        {"provider": p_id, "model": m_id, "alias": f"M{i+1}" if use_waterfall else "Primary"}
        for i, (p_id, m_id) in enumerate(chain_pairs)
    ]

    async def stream():
        nonlocal canonical_history, live_models_cache
        response_text: list[str] = []
        thought_text: list[str] = []
        turn_grounding: dict[str, Any] = {"queries": [], "sources": [], "provider": ""}
        turn_media: list[dict[str, Any]] = []
        turn_tools: list[dict[str, str]] = []
        waterfall_transitions: list[dict[str, Any]] = []
        turn_start_time = time.time()
        calls = 0
        max_calls = 50 if is_antigravity else 24
        current_chain_idx = 0
        disable_thinking_models: set[str] = set()
        disable_summary_models: set[str] = set()
        disable_cache_models: set[str] = set()
        disable_vision_models: set[str] = set()
        disable_tools_models: set[str] = set()
        cap_4096_models: set[str] = set()
        prompt_cache: dict[tuple[str, str], str] = {}
        max_tokens_continuations = 0
        generated_media_this_turn = 0
        finalized = False

        def _ensure_text_path(rel_p: str) -> str:
            if not rel_p.lower().endswith(TEXT_EXTENSIONS):
                raise HTTPException(415, f"'{rel_p}' is a binary asset; text file tools only edit code/text files.")
            return rel_p

        model_stats: dict[str, dict[str, Any]] = {
            info["alias"]: {
                "name": info["model"],
                "provider": info["provider"],
                "alias": info["alias"],
                "start_time": None,
                "duration_seconds": 0.0,
                "input_tokens": 0,
                "output_tokens": 0,
                "total_tokens": 0,
                "status": "pending",
                "error": None,
            }
            for info in chain_info
        }

        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(240.0, connect=30.0)) as client:
                while calls < max_calls:
                    active_info = chain_info[current_chain_idx]
                    active_provider = active_info["provider"]
                    active_model = active_info["model"]
                    active_alias = active_info["alias"]
                    active_key = provider_api_keys.get(active_provider) or ""
                    current_stat = model_stats[active_alias]
                    if current_stat["start_time"] is None:
                        current_stat["start_time"] = time.time()
                        current_stat["status"] = "running"

                    call_input_tokens = 0
                    call_output_tokens = 0
                    call_total_tokens = 0
                    call_text_generated: list[str] = []

                    # Stable cached system prompt per (provider, model) so mid-turn agent lookups never bust Anthropic's prompt cache!
                    prompt_key = (active_provider, active_model)
                    if prompt_key not in prompt_cache:
                        prompt_cache[prompt_key] = build_studio_system_prompt(
                            active_provider=active_provider,
                            active_model=active_model,
                            is_antigravity=is_antigravity,
                            is_plan_mode=is_plan_mode,
                            connected_providers=connected_map,
                            project_title="",
                            project_visibility=str(project.get("visibility") or "private"),
                            live_models_summary=live_models_cache or None,
                        )
                    system_prompt = prompt_cache[prompt_key]

                    failed_reason: str | None = None
                    retry_model_config = False
                    raw_assistant_parts: list[dict[str, Any]] = []
                    canonical_assistant_blocks: list[dict[str, Any]] = []
                    tool_calls: list[dict[str, Any]] = []
                    turn_interrupted_by_tokens = False
                    last_sse_emit = time.time()

                    # Send initial keepalive comment before upstream connect so Render proxy sees immediate activity
                    yield ": keepalive\n\n"

                    if active_provider == "anthropic":
                        # ---- ANTHROPIC CLAUDE STREAMING ENGINE (/v1/messages) ----
                        use_cache = active_model not in disable_cache_models
                        live_out_lim = next(
                            (int(m["output_token_limit"]) for m in live_models_cache if m.get("id") == active_model and isinstance(m.get("output_token_limit"), int)),
                            None,
                        )
                        if active_model in cap_4096_models:
                            live_out_lim = min(live_out_lim or 4096, 4096)
                        can_think = (
                            active_model not in disable_thinking_models
                            and anthropic_history_supports_thinking(canonical_history, active_model)
                        )
                        if can_think:
                            think_param, effort_param, max_tok = build_claude_thinking_config(
                                active_model, is_antigravity, is_plan_mode, model_output_limit=live_out_lim
                            )
                        else:
                            think_param, effort_param, max_tok = (
                                None,
                                None,
                                claude_safe_max_tokens(active_model, 8192, model_output_limit=live_out_lim),
                            )
                        ant_include_images = active_model not in disable_vision_models
                        ant_messages = canonical_history_to_anthropic(
                            canonical_history,
                            keep_recent_images=2,
                            active_model=active_model,
                            thinking_enabled=bool(think_param),
                            enable_context_cache=use_cache,
                            include_images=ant_include_images,
                        )
                        ant_tools = format_tools_for_provider(canonical_tools, "anthropic", enable_cache_control=use_cache)
                        ant_body: dict[str, Any] = {
                            "model": active_model,
                            "max_tokens": max_tok,
                            "system": (
                                [{"type": "text", "text": system_prompt, "cache_control": {"type": "ephemeral"}}]
                                if use_cache
                                else system_prompt
                            ),
                            "messages": ant_messages,
                            "stream": True,
                        }
                        if ant_tools:
                            ant_body["tools"] = ant_tools
                        if think_param:
                            ant_body["thinking"] = think_param
                        if effort_param:
                            ant_body["output_config"] = effort_param

                        active_blocks: dict[int, dict[str, Any]] = {}
                        saw_message_stop = False
                        try:
                            async with client.stream(
                                "POST",
                                f"{ANTHROPIC_API_BASE}/messages",
                                headers=anthropic_headers(active_key, ANTHROPIC_API_VERSION),
                                json=ant_body,
                            ) as resp:
                                if resp.status_code in {429, 529}:
                                    raw_body = await resp.aread()
                                    err_text = ""
                                    try:
                                        err_text = json.loads(raw_body.decode()).get("error", {}).get("message", "")
                                    except Exception:
                                        pass
                                    code_lbl = "Overloaded (529)" if resp.status_code == 529 else "Rate limit reached (429)"
                                    failed_reason = f"{code_lbl}: {err_text}" if err_text else code_lbl
                                elif resp.status_code != 200:
                                    raw_body = await resp.aread()
                                    err_text = ""
                                    try:
                                        err_text = json.loads(raw_body.decode()).get("error", {}).get("message", "")
                                    except Exception:
                                        err_text = raw_body.decode("utf-8", "replace")[:400]
                                    low_err = err_text.lower()
                                    if resp.status_code == 400 and (think_param or effort_param) and any(
                                        k in low_err for k in ("thinking", "budget_tokens", "output_config", "effort", "adaptive", "display")
                                    ):
                                        disable_thinking_models.add(active_model)
                                        retry_model_config = True
                                    elif resp.status_code == 400 and use_cache and "cache_control" in low_err:
                                        disable_cache_models.add(active_model)
                                        retry_model_config = True
                                    elif resp.status_code == 400 and max_tok > 4096 and "max_tokens" in low_err and active_model not in cap_4096_models:
                                        cap_4096_models.add(active_model)
                                        retry_model_config = True
                                    elif resp.status_code == 400 and ant_include_images and any(k in low_err for k in ("image", "vision", "media_type")):
                                        disable_vision_models.add(active_model)
                                        retry_model_config = True
                                    else:
                                        failed_reason = f"Anthropic API error ({resp.status_code}): {err_text}" if err_text else f"Anthropic API error ({resp.status_code})"
                                else:
                                    async for line in _iter_lines_with_keepalive(resp, interval=15.0):
                                        if line is None:
                                            yield ": keepalive\n\n"
                                            last_sse_emit = time.time()
                                            continue
                                        if time.time() - last_sse_emit > 15:
                                            yield ": keepalive\n\n"
                                            last_sse_emit = time.time()
                                        if not line.startswith("data:"):
                                            continue
                                        raw_data = line[5:].strip()
                                        if not raw_data or raw_data == "[DONE]":
                                            continue
                                        try:
                                            payload = json.loads(raw_data)
                                        except json.JSONDecodeError:
                                            continue
                                        evt_type = payload.get("type")
                                        if evt_type == "message_stop":
                                            saw_message_stop = True
                                        elif evt_type == "error":
                                            err_obj = payload.get("error") or {}
                                            failed_reason = f"Claude stream error: {err_obj.get('message') or err_obj.get('type') or 'upstream error'}"
                                            break
                                        elif evt_type == "message_start":
                                            msg_obj = payload.get("message") or {}
                                            u = msg_obj.get("usage") or {}
                                            call_input_tokens = (
                                                int(u.get("input_tokens") or 0)
                                                + int(u.get("cache_creation_input_tokens") or 0)
                                                + int(u.get("cache_read_input_tokens") or 0)
                                            )
                                            call_output_tokens = int(u.get("output_tokens") or call_output_tokens)
                                            call_total_tokens = call_input_tokens + call_output_tokens
                                        elif evt_type == "content_block_start":
                                            idx_b = int(payload.get("index", 0))
                                            cb = payload.get("content_block") or {}
                                            btype = cb.get("type", "")
                                            if btype == "thinking":
                                                active_blocks[idx_b] = {"type": "thinking", "thinking": cb.get("thinking", ""), "signature": cb.get("signature", "")}
                                            elif btype == "redacted_thinking":
                                                active_blocks[idx_b] = {"type": "redacted_thinking", "data": cb.get("data", "")}
                                            elif btype == "text":
                                                init_txt = cb.get("text", "")
                                                active_blocks[idx_b] = {"type": "text", "text": init_txt}
                                                if init_txt:
                                                    call_text_generated.append(init_txt)
                                                    response_text.append(init_txt)
                                                    yield "event: token\ndata: " + json.dumps({"text": init_txt}) + "\n\n"
                                                    last_sse_emit = time.time()
                                            elif btype == "tool_use":
                                                active_blocks[idx_b] = {
                                                    "type": "tool_use",
                                                    "id": str(cb.get("id") or f"toolu_c_{calls}_{idx_b}"),
                                                    "name": str(cb.get("name") or ""),
                                                    "_partial_json": "",
                                                    "input": cb.get("input") if isinstance(cb.get("input"), dict) else {},
                                                }
                                        elif evt_type == "content_block_delta":
                                            idx_b = int(payload.get("index", 0))
                                            delta = payload.get("delta") or {}
                                            dtype = delta.get("type", "")
                                            blk = active_blocks.get(idx_b)
                                            if not blk:
                                                continue
                                            if dtype == "thinking_delta":
                                                t_chunk = delta.get("thinking", "")
                                                if t_chunk:
                                                    blk["thinking"] += t_chunk
                                                    thought_text.append(t_chunk)
                                                    yield "event: thought\ndata: " + json.dumps({"text": t_chunk}) + "\n\n"
                                                    last_sse_emit = time.time()
                                            elif dtype == "signature_delta":
                                                blk["signature"] = blk.get("signature", "") + str(delta.get("signature") or "")
                                            elif dtype == "text_delta":
                                                tx_chunk = delta.get("text", "")
                                                if tx_chunk:
                                                    blk["text"] += tx_chunk
                                                    call_text_generated.append(tx_chunk)
                                                    response_text.append(tx_chunk)
                                                    yield "event: token\ndata: " + json.dumps({"text": tx_chunk}) + "\n\n"
                                                    last_sse_emit = time.time()
                                            elif dtype == "input_json_delta":
                                                blk["_partial_json"] = blk.get("_partial_json", "") + str(delta.get("partial_json") or "")
                                        elif evt_type == "content_block_stop":
                                            idx_b = int(payload.get("index", 0))
                                            blk = active_blocks.pop(idx_b, None)
                                            if not blk:
                                                continue
                                            btype = blk.get("type")
                                            if btype == "thinking":
                                                # Only replay thinking blocks carrying a valid cryptographic signature (Anthropic 400s unsigned thinking blocks!)
                                                if blk.get("signature"):
                                                    raw_assistant_parts.append({"type": "thinking", "thinking": blk.get("thinking", ""), "signature": blk["signature"]})
                                                canonical_assistant_blocks.append({"type": "thought", "text": blk.get("thinking", ""), "signature": blk.get("signature", "")})
                                            elif btype == "redacted_thinking":
                                                raw_assistant_parts.append({"type": "redacted_thinking", "data": blk.get("data", "")})
                                            elif btype == "text":
                                                if blk.get("text"):
                                                    raw_assistant_parts.append({"type": "text", "text": blk["text"]})
                                                    canonical_assistant_blocks.append({"type": "text", "text": blk["text"]})
                                            elif btype == "tool_use":
                                                pj = (blk.get("_partial_json") or "").strip()
                                                parsed_in: dict[str, Any] = blk.get("input") or {}
                                                parse_err: str | None = None
                                                if pj:
                                                    try:
                                                        loaded_in = json.loads(pj)
                                                        if isinstance(loaded_in, dict):
                                                            parsed_in = loaded_in
                                                        else:
                                                            parse_err = "Tool input JSON must be an object."
                                                    except json.JSONDecodeError as je:
                                                        parsed_in = {}
                                                        parse_err = f"Malformed JSON arguments ({je.msg}). Retry with valid JSON or smaller edit_file patches."
                                                tu_id = blk["id"]
                                                tu_name = blk["name"]
                                                raw_assistant_parts.append({"type": "tool_use", "id": tu_id, "name": tu_name, "input": parsed_in})
                                                canonical_assistant_blocks.append({"type": "tool_call", "id": tu_id, "name": tu_name, "args": parsed_in})
                                                tc_entry: dict[str, Any] = {"id": tu_id, "name": tu_name, "args": parsed_in}
                                                if parse_err:
                                                    tc_entry["_parse_error"] = parse_err
                                                tool_calls.append(tc_entry)
                                        elif evt_type == "message_delta":
                                            md = payload.get("delta") or {}
                                            if md.get("stop_reason") == "max_tokens":
                                                turn_interrupted_by_tokens = True
                                            u = payload.get("usage") or {}
                                            if "output_tokens" in u:
                                                call_output_tokens = int(u.get("output_tokens") or call_output_tokens)
                                                call_total_tokens = call_input_tokens + call_output_tokens
                                    # Flush any partially open text blocks if stream closed early (e.g. MAX_TOKENS)
                                    has_unclosed_tool = False
                                    for _, blk in sorted(active_blocks.items()):
                                        if blk.get("type") == "tool_use":
                                            has_unclosed_tool = True
                                        elif blk.get("type") == "text" and blk.get("text"):
                                            raw_assistant_parts.append({"type": "text", "text": blk["text"]})
                                            canonical_assistant_blocks.append({"type": "text", "text": blk["text"]})
                                    if not saw_message_stop and not failed_reason and not turn_interrupted_by_tokens and (has_unclosed_tool or (not tool_calls and not call_text_generated)):
                                        failed_reason = "Anthropic stream closed unexpectedly mid-tool call" if has_unclosed_tool else "Anthropic stream closed unexpectedly before producing a response"
                        except httpx.TimeoutException:
                            failed_reason = "Anthropic upstream request timed out"
                        except Exception as exc:
                            logger.warning("Anthropic stream connection error: %s", exc)
                            failed_reason = "Anthropic upstream connection interrupted"
                    elif active_provider == "openai":
                        # ---- OPENAI GPT STREAMING ENGINE (Responses API: POST /v1/responses) ----
                        live_out_lim = next(
                            (int(m["output_token_limit"]) for m in live_models_cache if m.get("id") == active_model and isinstance(m.get("output_token_limit"), int)),
                            None,
                        )
                        if active_model in cap_4096_models:
                            live_out_lim = min(live_out_lim or 4096, 4096)
                        use_oai_summary = active_model not in disable_summary_models
                        can_reason = active_model not in disable_thinking_models
                        if can_reason:
                            oai_reason_cfg, oai_max_out = build_openai_reasoning_config(
                                active_model,
                                is_antigravity,
                                is_plan_mode,
                                include_summary=use_oai_summary,
                                model_output_limit=live_out_lim,
                            )
                        else:
                            oai_reason_cfg, oai_max_out = (
                                None,
                                openai_safe_max_output_tokens(active_model, 16384, model_output_limit=live_out_lim),
                            )
                        oai_include_images = active_model not in disable_vision_models
                        oai_include_tools = active_model not in disable_tools_models
                        oai_input = canonical_history_to_openai(
                            canonical_history,
                            keep_recent_images=2,
                            active_model=active_model,
                            include_reasoning=bool(oai_reason_cfg),
                            include_images=oai_include_images,
                        )
                        oai_tools = format_tools_for_provider(canonical_tools, "openai") if oai_include_tools else []
                        oai_body: dict[str, Any] = {
                            "model": active_model,
                            "instructions": system_prompt,
                            "input": oai_input,
                            "max_output_tokens": oai_max_out,
                            "store": False,
                            "stream": True,
                        }
                        if active_model not in disable_cache_models:
                            oai_body["prompt_cache_key"] = hashlib.sha256(f"yulya:{user['id']}:{pid}".encode("utf-8")).hexdigest()[:40]
                        if oai_reason_cfg:
                            oai_body["reasoning"] = oai_reason_cfg
                            oai_body["include"] = ["reasoning.encrypted_content"]
                        if oai_tools:
                            oai_body["tools"] = oai_tools

                        oai_items_by_index: dict[int, dict[str, Any]] = {}
                        oai_final_output: list[dict[str, Any]] = []
                        saw_oai_completed = False
                        saw_oai_streamed_text = False
                        saw_oai_streamed_reasoning = False
                        try:
                            async with client.stream(
                                "POST",
                                f"{OPENAI_API_BASE}/responses",
                                headers=openai_headers(active_key),
                                json=oai_body,
                            ) as resp:
                                if resp.status_code in {429, 503}:
                                    raw_body = await resp.aread()
                                    err_text = ""
                                    try:
                                        err_text = json.loads(raw_body.decode()).get("error", {}).get("message", "")
                                    except Exception:
                                        pass
                                    code_lbl = "OpenAI overloaded (503)" if resp.status_code == 503 else "OpenAI rate limit reached (429)"
                                    failed_reason = f"{code_lbl}: {err_text}" if err_text else code_lbl
                                elif resp.status_code != 200:
                                    raw_body = await resp.aread()
                                    err_text = ""
                                    try:
                                        err_text = json.loads(raw_body.decode()).get("error", {}).get("message", "")
                                    except Exception:
                                        err_text = raw_body.decode("utf-8", "replace")[:400]
                                    low_err = err_text.lower()
                                    if (
                                        resp.status_code == 400
                                        and oai_reason_cfg
                                        and "summary" in oai_reason_cfg
                                        and any(k in low_err for k in ("summary", "organization", "verified", "verification"))
                                    ):
                                        disable_summary_models.add(active_model)
                                        retry_model_config = True
                                    elif (
                                        resp.status_code == 400
                                        and oai_reason_cfg
                                        and any(k in low_err for k in ("reasoning", "effort", "include"))
                                    ):
                                        disable_thinking_models.add(active_model)
                                        retry_model_config = True
                                    elif (
                                        resp.status_code == 400
                                        and "prompt_cache_key" in oai_body
                                        and "prompt_cache" in low_err
                                    ):
                                        disable_cache_models.add(active_model)
                                        retry_model_config = True
                                    elif (
                                        resp.status_code == 400
                                        and active_model not in cap_4096_models
                                        and oai_max_out > 4096
                                        and "max_output_tokens" in low_err
                                    ):
                                        cap_4096_models.add(active_model)
                                        retry_model_config = True
                                    elif (
                                        resp.status_code == 400
                                        and oai_include_images
                                        and any(k in low_err for k in ("image", "input_image", "vision", "multimodal"))
                                    ):
                                        disable_vision_models.add(active_model)
                                        retry_model_config = True
                                    elif (
                                        resp.status_code == 400
                                        and oai_tools
                                        and any(k in low_err for k in ("tools", "function calling", "tool_choice"))
                                    ):
                                        disable_tools_models.add(active_model)
                                        retry_model_config = True
                                    else:
                                        failed_reason = f"OpenAI API error ({resp.status_code}): {err_text}" if err_text else f"OpenAI API error ({resp.status_code})"
                                else:
                                    async for line in _iter_lines_with_keepalive(resp, interval=15.0):
                                        if line is None:
                                            yield ": keepalive\n\n"
                                            last_sse_emit = time.time()
                                            continue
                                        if time.time() - last_sse_emit > 15:
                                            yield ": keepalive\n\n"
                                            last_sse_emit = time.time()
                                        if not line.startswith("data:"):
                                            continue
                                        raw_o = line[5:].strip()
                                        if not raw_o or raw_o == "[DONE]":
                                            continue
                                        try:
                                            payload = json.loads(raw_o)
                                        except json.JSONDecodeError:
                                            continue
                                        evt_type = str(payload.get("type") or "")
                                        if evt_type == "error":
                                            err_obj = payload.get("error") if isinstance(payload.get("error"), dict) else payload
                                            failed_reason = f"OpenAI stream error: {err_obj.get('message') or err_obj.get('code') or 'upstream error'}"
                                            break
                                        elif evt_type == "response.failed":
                                            resp_err = ((payload.get("response") or {}).get("error") or {})
                                            failed_reason = f"OpenAI response failed: {resp_err.get('message') or resp_err.get('code') or 'upstream failure'}"
                                            break
                                        elif evt_type == "response.output_item.added":
                                            idx_o = int(payload.get("output_index", len(oai_items_by_index)))
                                            item_obj = payload.get("item")
                                            if isinstance(item_obj, dict):
                                                oai_items_by_index[idx_o] = dict(item_obj)
                                        elif evt_type == "response.reasoning_summary_text.delta":
                                            t_delta = str(payload.get("delta") or "")
                                            if t_delta:
                                                saw_oai_streamed_reasoning = True
                                                thought_text.append(t_delta)
                                                yield "event: thought\ndata: " + json.dumps({"text": t_delta}) + "\n\n"
                                                last_sse_emit = time.time()
                                        elif evt_type == "response.reasoning_summary_part.done":
                                            if saw_oai_streamed_reasoning:
                                                thought_text.append("\n")
                                                yield "event: thought\ndata: " + json.dumps({"text": "\n"}) + "\n\n"
                                                last_sse_emit = time.time()
                                        elif evt_type == "response.output_text.delta":
                                            tx_delta = str(payload.get("delta") or "")
                                            if tx_delta:
                                                saw_oai_streamed_text = True
                                                call_text_generated.append(tx_delta)
                                                response_text.append(tx_delta)
                                                yield "event: token\ndata: " + json.dumps({"text": tx_delta}) + "\n\n"
                                                last_sse_emit = time.time()
                                        elif evt_type == "response.refusal.delta":
                                            rf_delta = str(payload.get("delta") or "")
                                            if rf_delta:
                                                saw_oai_streamed_text = True
                                                call_text_generated.append(rf_delta)
                                                response_text.append(rf_delta)
                                                yield "event: token\ndata: " + json.dumps({"text": rf_delta}) + "\n\n"
                                                last_sse_emit = time.time()
                                        elif evt_type == "response.function_call_arguments.delta":
                                            idx_o = int(payload.get("output_index", 0))
                                            cur_it = oai_items_by_index.get(idx_o)
                                            if cur_it and cur_it.get("type") == "function_call":
                                                cur_it["arguments"] = str(cur_it.get("arguments") or "") + str(payload.get("delta") or "")
                                        elif evt_type == "response.function_call_arguments.done":
                                            idx_o = int(payload.get("output_index", 0))
                                            cur_it = oai_items_by_index.get(idx_o)
                                            if cur_it and cur_it.get("type") == "function_call" and payload.get("arguments") is not None:
                                                cur_it["arguments"] = str(payload["arguments"])
                                        elif evt_type == "response.output_item.done":
                                            idx_o = int(payload.get("output_index", len(oai_items_by_index)))
                                            item_obj = payload.get("item")
                                            if isinstance(item_obj, dict):
                                                oai_items_by_index[idx_o] = dict(item_obj)
                                        elif evt_type in {"response.completed", "response.incomplete"}:
                                            saw_oai_completed = True
                                            resp_obj = payload.get("response") or {}
                                            u = resp_obj.get("usage") or {}
                                            if u:
                                                call_input_tokens = int(u.get("input_tokens") or call_input_tokens)
                                                call_output_tokens = int(u.get("output_tokens") or call_output_tokens)
                                                call_total_tokens = int(u.get("total_tokens") or (call_input_tokens + call_output_tokens))
                                            if isinstance(resp_obj.get("output"), list) and resp_obj["output"]:
                                                oai_final_output = [dict(it) for it in resp_obj["output"] if isinstance(it, dict)]
                                            if evt_type == "response.incomplete":
                                                inc_reason = str(((resp_obj.get("incomplete_details") or {}).get("reason")) or "max_output_tokens")
                                                if inc_reason == "max_output_tokens":
                                                    turn_interrupted_by_tokens = True
                                                else:
                                                    failed_reason = f"OpenAI response incomplete ({inc_reason})"

                                    final_oai_items = oai_final_output or [v for _, v in sorted(oai_items_by_index.items())]
                                    has_unclosed_oai_tool = False
                                    for idx_f, item_f in enumerate(final_oai_items):
                                        itype = item_f.get("type")
                                        if itype == "reasoning":
                                            raw_assistant_parts.append(item_f)
                                            sum_parts = [
                                                str(sp.get("text") or "")
                                                for sp in (item_f.get("summary") or [])
                                                if isinstance(sp, dict) and sp.get("text")
                                            ]
                                            sum_txt = "\n".join(sum_parts).strip()
                                            if sum_txt:
                                                canonical_assistant_blocks.append({"type": "thought", "text": sum_txt})
                                                if not saw_oai_streamed_reasoning:
                                                    thought_text.append(sum_txt)
                                                    yield "event: thought\ndata: " + json.dumps({"text": sum_txt}) + "\n\n"
                                        elif itype == "message":
                                            raw_assistant_parts.append(item_f)
                                            msg_txt_chunks: list[str] = []
                                            for cp in item_f.get("content") or []:
                                                if isinstance(cp, dict) and cp.get("type") in {"output_text", "refusal"} and cp.get("text"):
                                                    msg_txt_chunks.append(str(cp["text"]))
                                                elif isinstance(cp, dict) and cp.get("type") == "refusal" and cp.get("refusal"):
                                                    msg_txt_chunks.append(str(cp["refusal"]))
                                            msg_txt = "".join(msg_txt_chunks)
                                            if msg_txt:
                                                canonical_assistant_blocks.append({"type": "text", "text": msg_txt})
                                                if not saw_oai_streamed_text:
                                                    call_text_generated.append(msg_txt)
                                                    response_text.append(msg_txt)
                                                    yield "event: token\ndata: " + json.dumps({"text": msg_txt}) + "\n\n"
                                        elif itype == "function_call":
                                            raw_args_str = str(item_f.get("arguments") or "").strip()
                                            parsed_in: dict[str, Any] = {}
                                            parse_err: str | None = None
                                            if raw_args_str:
                                                try:
                                                    loaded_in = json.loads(raw_args_str)
                                                    if isinstance(loaded_in, dict):
                                                        parsed_in = loaded_in
                                                    else:
                                                        parse_err = "Tool input JSON must be an object."
                                                except json.JSONDecodeError as je:
                                                    if not saw_oai_completed:
                                                        has_unclosed_oai_tool = True
                                                    parsed_in = {}
                                                    parse_err = f"Malformed JSON arguments ({je.msg}). Retry with valid JSON or smaller edit_file patches."
                                            fc_call_id = str(item_f.get("call_id") or item_f.get("id") or f"call_o_{calls}_{idx_f}")
                                            fc_name = str(item_f.get("name") or "")
                                            raw_assistant_parts.append(item_f)
                                            canonical_assistant_blocks.append({"type": "tool_call", "id": fc_call_id, "name": fc_name, "args": parsed_in})
                                            tc_entry_o: dict[str, Any] = {"id": fc_call_id, "name": fc_name, "args": parsed_in}
                                            if parse_err:
                                                tc_entry_o["_parse_error"] = parse_err
                                            tool_calls.append(tc_entry_o)

                                    if not saw_oai_completed and not failed_reason and not turn_interrupted_by_tokens:
                                        if has_unclosed_oai_tool:
                                            failed_reason = "OpenAI stream closed unexpectedly mid-tool call"
                                        elif not tool_calls and not call_text_generated:
                                            failed_reason = "OpenAI stream closed unexpectedly before producing a response"
                        except httpx.TimeoutException:
                            failed_reason = "OpenAI upstream request timed out"
                        except Exception as exc:
                            logger.warning("OpenAI stream connection error: %s", exc)
                            failed_reason = "OpenAI upstream connection interrupted"
                    else:
                        # ---- GOOGLE GEMINI STREAMING ENGINE (:streamGenerateContent?alt=sse) ----
                        gem_include_images = active_model not in disable_vision_models
                        gem_contents = canonical_history_to_gemini(
                            canonical_history,
                            keep_recent_images=2,
                            active_model=active_model,
                            include_images=gem_include_images,
                        )
                        gem_tools = format_tools_for_provider(canonical_tools, "gemini")
                        request_body: dict[str, Any] = {
                            "systemInstruction": {"parts": [{"text": system_prompt}]},
                            "contents": gem_contents,
                            "tools": gem_tools,
                        }
                        thinking_cfg = None if active_model in disable_thinking_models else build_thinking_config(active_model, is_antigravity, is_plan_mode)
                        if thinking_cfg:
                            request_body["generationConfig"] = {"thinkingConfig": thinking_cfg}

                        try:
                            async with client.stream(
                                "POST",
                                f"{GEMINI_API_BASE}/models/{active_model}:streamGenerateContent?alt=sse",
                                headers={"x-goog-api-key": active_key, "Content-Type": "application/json"},
                                json=request_body,
                            ) as resp:
                                if resp.status_code == 429:
                                    raw_body = await resp.aread()
                                    err_text = ""
                                    try:
                                        err_text = json.loads(raw_body.decode()).get("error", {}).get("message", "")
                                    except Exception:
                                        pass
                                    failed_reason = f"Rate limit reached (429): {err_text}" if err_text else "Rate limit reached (429)"
                                elif resp.status_code != 200:
                                    raw_body = await resp.aread()
                                    err_text = ""
                                    try:
                                        err_text = json.loads(raw_body.decode()).get("error", {}).get("message", "")
                                    except Exception:
                                        err_text = raw_body.decode("utf-8", "replace")[:400]
                                    low_gem_err = err_text.lower()
                                    if resp.status_code == 400 and thinking_cfg and any(k in low_gem_err for k in ("thinking", "includethoughts", "thinkinglevel")):
                                        disable_thinking_models.add(active_model)
                                        retry_model_config = True
                                    elif resp.status_code == 400 and gem_include_images and any(k in low_gem_err for k in ("image", "inlinedata", "multimodal", "modality")):
                                        disable_vision_models.add(active_model)
                                        retry_model_config = True
                                    else:
                                        failed_reason = f"API error ({resp.status_code}): {err_text}" if err_text else f"API error ({resp.status_code})"
                                else:
                                    fc_idx = 0
                                    async for line in _iter_lines_with_keepalive(resp, interval=15.0):
                                        if line is None:
                                            yield ": keepalive\n\n"
                                            last_sse_emit = time.time()
                                            continue
                                        if time.time() - last_sse_emit > 15:
                                            yield ": keepalive\n\n"
                                            last_sse_emit = time.time()
                                        if not line.startswith("data:"):
                                            continue
                                        raw_g = line[5:].strip()
                                        if not raw_g or raw_g == "[DONE]":
                                            continue
                                        try:
                                            payload = json.loads(raw_g)
                                        except json.JSONDecodeError:
                                            continue

                                        if payload.get("error"):
                                            failed_reason = f"Stream error: {payload['error'].get('message') or 'upstream error'}"
                                            break
                                        if payload.get("promptFeedback", {}).get("blockReason"):
                                            failed_reason = f"Safety block: {payload['promptFeedback']['blockReason']}"
                                            break
                                        if "usageMetadata" in payload:
                                            u = payload["usageMetadata"]
                                            call_input_tokens = u.get("promptTokenCount", call_input_tokens)
                                            call_output_tokens = u.get("candidatesTokenCount", call_output_tokens)
                                            call_total_tokens = u.get("totalTokenCount", call_total_tokens)

                                        for candidate in payload.get("candidates", []):
                                            fin = str(candidate.get("finishReason") or "").upper()
                                            if fin == "MAX_TOKENS":
                                                turn_interrupted_by_tokens = True
                                            elif fin == "MALFORMED_FUNCTION_CALL" or (fin in {"SAFETY", "RECITATION", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII"} and not tool_calls):
                                                failed_reason = f"Model stopped with finishReason={fin}"
                                            if candidate.get("groundingMetadata"):
                                                gm = candidate["groundingMetadata"]
                                                c_queries = gm.get("webSearchQueries", [])
                                                c_sources = [
                                                    {"title": ch["web"].get("title") or ch["web"].get("uri"), "url": ch["web"]["uri"]}
                                                    for ch in gm.get("groundingChunks", [])
                                                    if ch.get("web") and ch["web"].get("uri")
                                                ]
                                                if c_queries or c_sources:
                                                    for cq in c_queries:
                                                        if cq and cq not in turn_grounding["queries"]:
                                                            turn_grounding["queries"].append(cq)
                                                    for cs in c_sources:
                                                        if cs.get("url") and not any(s.get("url") == cs["url"] for s in turn_grounding["sources"]):
                                                            turn_grounding["sources"].append(cs)
                                                    if not turn_grounding.get("provider"):
                                                        turn_grounding["provider"] = "gemini"
                                                    elif turn_grounding["provider"] != "gemini":
                                                        turn_grounding["provider"] = "mixed"
                                                    yield "event: grounding\ndata: " + json.dumps({"queries": c_queries, "sources": c_sources, "provider": "gemini"}) + "\n\n"
                                                    last_sse_emit = time.time()

                                            for part in candidate.get("content", {}).get("parts", []):
                                                # Preserve ALL model parts (including thought + thoughtSignature) verbatim for Gemini 3.x/4.x, coalescing plain unsigned text chunks!
                                                if part.get("thought") or part.get("functionCall") or part.get("thoughtSignature"):
                                                    raw_assistant_parts.append(part)
                                                elif part.get("text"):
                                                    if (
                                                        raw_assistant_parts
                                                        and set(raw_assistant_parts[-1].keys()) == {"text"}
                                                    ):
                                                        raw_assistant_parts[-1] = {"text": raw_assistant_parts[-1]["text"] + part["text"]}
                                                    else:
                                                        raw_assistant_parts.append({"text": part["text"]})
                                                if part.get("thought"):
                                                    t = part.get("text", "")
                                                    if t:
                                                        thought_text.append(t)
                                                        if canonical_assistant_blocks and canonical_assistant_blocks[-1].get("type") == "thought":
                                                            canonical_assistant_blocks[-1]["text"] += t
                                                        else:
                                                            canonical_assistant_blocks.append({"type": "thought", "text": t})
                                                        yield "event: thought\ndata: " + json.dumps({"text": t}) + "\n\n"
                                                        last_sse_emit = time.time()
                                                elif part.get("text"):
                                                    call_text_generated.append(part["text"])
                                                    response_text.append(part["text"])
                                                    if canonical_assistant_blocks and canonical_assistant_blocks[-1].get("type") == "text":
                                                        canonical_assistant_blocks[-1]["text"] += part["text"]
                                                    else:
                                                        canonical_assistant_blocks.append({"type": "text", "text": part["text"]})
                                                    yield "event: token\ndata: " + json.dumps({"text": part["text"]}) + "\n\n"
                                                    last_sse_emit = time.time()
                                                if part.get("functionCall"):
                                                    fc = part["functionCall"]
                                                    orig_fc_id = str(fc.get("id") or "").strip() or None
                                                    fc_id = orig_fc_id or f"toolu_g_{calls}_{fc_idx}"
                                                    fc_idx += 1
                                                    fc_name = str(fc.get("name") or "")
                                                    fc_args = fc.get("args") if isinstance(fc.get("args"), dict) else {}
                                                    canonical_assistant_blocks.append({"type": "tool_call", "id": fc_id, "gemini_call_id": orig_fc_id, "name": fc_name, "args": fc_args})
                                                    tool_calls.append({"id": fc_id, "gemini_call_id": orig_fc_id, "name": fc_name, "args": fc_args})
                        except httpx.TimeoutException:
                            failed_reason = "Upstream model request timed out"
                        except Exception as exc:
                            logger.warning("Gemini stream connection error: %s", exc)
                            failed_reason = "Upstream connection interrupted"

                    if retry_model_config:
                        continue

                    if call_total_tokens > 0:
                        current_stat["input_tokens"] += call_input_tokens
                        current_stat["output_tokens"] += call_output_tokens
                        current_stat["total_tokens"] += call_total_tokens
                    elif call_text_generated and not failed_reason:
                        fb_out = len("".join(call_text_generated)) // 4
                        fb_in = len(json.dumps(canonical_history)) // 4
                        current_stat["input_tokens"] += fb_in
                        current_stat["output_tokens"] += fb_out
                        current_stat["total_tokens"] += fb_in + fb_out

                    if failed_reason or turn_interrupted_by_tokens:
                        # Handle MAX_TOKENS safely without orphaned tool_use/functionCall blocks (S0-03 & S2-09)
                        if turn_interrupted_by_tokens and not failed_reason:
                            safe_text_blocks = [b for b in canonical_assistant_blocks if b.get("type") == "text" and str(b.get("text") or "").strip()]
                            if max_tokens_continuations < 2:
                                max_tokens_continuations += 1
                                if safe_text_blocks:
                                    canonical_history.append({
                                        "role": "assistant",
                                        "provider": "truncated",
                                        "model": active_model,
                                        "blocks": safe_text_blocks,
                                    })
                                canonical_history.append({
                                    "role": "user",
                                    "blocks": [{"type": "text", "text": "Your previous output reached the token limit. Continue concisely from where you left off without repeating earlier text; if you were making a large file edit, split it into smaller surgical edit_file calls."}],
                                })
                                calls += 1
                                continue
                            # Already continued twice: finish gracefully instead of failing the turn as an error
                            notice = "\n\n*(Reached output length limit — ask \"continue\" if anything remains.)*"
                            response_text.append(notice)
                            yield "event: token\ndata: " + json.dumps({"text": notice}) + "\n\n"
                            current_stat["duration_seconds"] = round(time.time() - (current_stat["start_time"] or time.time()), 2)
                            current_stat["status"] = "completed"
                            break

                        effective_reason = failed_reason or "Output token limit reached (MAX_TOKENS)"
                        current_stat["duration_seconds"] = round(time.time() - (current_stat["start_time"] or time.time()), 2)
                        current_stat["error"] = effective_reason
                        if current_chain_idx + 1 < len(chain_info):
                            current_stat["status"] = "cascaded"
                            current_chain_idx += 1
                            next_info = chain_info[current_chain_idx]
                            if "".join(call_text_generated).strip():
                                sep_txt = "\n\n"
                                response_text.append(sep_txt)
                                yield "event: token\ndata: " + json.dumps({"text": sep_txt}) + "\n\n"
                                canonical_history.append({
                                    "role": "assistant",
                                    "provider": "truncated",
                                    "model": active_model,
                                    "blocks": [{"type": "text", "text": "".join(call_text_generated)}],
                                })
                                canonical_history.append({
                                    "role": "user",
                                    "blocks": [{"type": "text", "text": "The previous model was interrupted mid-response. Continue cleanly from where it stopped without repeating text."}],
                                })
                            trans_event = {
                                "from_model": active_model,
                                "from_provider": active_provider,
                                "from_alias": active_alias,
                                "to_model": next_info["model"],
                                "to_provider": next_info["provider"],
                                "to_alias": next_info["alias"],
                                "reason": effective_reason,
                            }
                            waterfall_transitions.append(trans_event)
                            yield "event: waterfall_transition\ndata: " + json.dumps(trans_event) + "\n\n"
                            trans_thought = f"\n⚡ [{active_alias}: {active_model}] ➔ Cascaded to {next_info['alias']}: {next_info['model']}\n"
                            thought_text.append(trans_thought)
                            yield "event: thought\ndata: " + json.dumps({"text": trans_thought}) + "\n\n"
                            continue
                        current_stat["status"] = "failed"
                        final_err = f"All waterfall models exhausted. Last error ({active_model}): {effective_reason}" if use_waterfall else f"Model ({active_model}) error: {effective_reason}"
                        telemetry_models = [s for s in model_stats.values() if s["start_time"] is not None]
                        total_turn_tokens = sum(m.get("total_tokens", 0) for m in telemetry_models)
                        telemetry_payload = {
                            "models": telemetry_models,
                            "total_tokens": total_turn_tokens,
                            "total_duration": round(time.time() - turn_start_time, 2),
                            "waterfallTransitions": waterfall_transitions,
                        }
                        await record_conversation_turn_complete(
                            user["id"], pid, turn_id, "".join(response_text) or f"Error: {final_err}",
                            thought_text="".join(thought_text), status="error", telemetry=telemetry_payload,
                            grounding=turn_grounding if (turn_grounding["queries"] or turn_grounding["sources"]) else None,
                            media=turn_media or None,
                            tools=turn_tools or None,
                            error=final_err,
                        )
                        await record_user_token_usage(user["id"], total_turn_tokens, sum(m["input_tokens"] for m in telemetry_models), sum(m["output_tokens"] for m in telemetry_models))
                        finalized = True
                        yield "event: telemetry\ndata: " + json.dumps(telemetry_payload) + "\n\n"
                        yield "event: error\ndata: " + json.dumps({"message": final_err}) + "\n\n"
                        return

                    if not tool_calls:
                        current_stat["duration_seconds"] = round(time.time() - (current_stat["start_time"] or time.time()), 2)
                        current_stat["status"] = "completed"
                        break

                    # Append FULL assistant turn (preserving Gemini thoughtSignature & Anthropic thinking+signature + exact model ID!)
                    canonical_history.append({
                        "role": "assistant",
                        "provider": active_provider,
                        "model": active_model,
                        "raw_parts": raw_assistant_parts,
                        "blocks": canonical_assistant_blocks,
                    })
                    tool_result_blocks: list[dict[str, Any]] = []

                    for tc in tool_calls:
                        tc_id = tc["id"]
                        tc_gemini_id = tc.get("gemini_call_id")
                        name = tc["name"]
                        args = tc["args"] if isinstance(tc.get("args"), dict) else {}
                        result: dict[str, Any]
                        tc_images: list[tuple[str, str]] = []

                        mutating_tools = {
                            "edit_file",
                            "batch_edit_files",
                            "create_file",
                            "create_folder",
                            "write_file",
                            "delete_file",
                            "rename_file",
                            "generate_image_asset",
                            "generate_audio_asset",
                            "update_project_metadata",
                            "capture_cover_snapshot",
                            "evaluate_in_preview",
                            "send_game_input",
                            "set_game_device",
                            "stop_game_playtest",
                            "request_reload",
                        }
                        if tc.get("_parse_error"):
                            tool_result_blocks.append({
                                "type": "tool_result",
                                "tool_call_id": tc_id,
                                "gemini_call_id": tc_gemini_id,
                                "name": name,
                                "result": {"error": str(tc["_parse_error"])},
                                "images": [],
                            })
                            continue
                        if name in mutating_tools and is_plan_mode:
                            tool_result_blocks.append({
                                "type": "tool_result",
                                "tool_call_id": tc_id,
                                "gemini_call_id": tc_gemini_id,
                                "name": name,
                                "result": {"error": "Plan Mode is read-only. Switch to Build Mode to modify files."},
                                "images": [],
                            })
                            continue

                        raw_edits_arg = args.get("edits")
                        batch_label = f"{len(raw_edits_arg)} edits" if (name == "batch_edit_files" and isinstance(raw_edits_arg, list)) else ""
                        tool_target = args.get("path") or args.get("new_path") or args.get("folder_path") or args.get("agent_id") or args.get("query") or args.get("url") or args.get("pattern") or args.get("device_mode") or batch_label
                        tool_desc = f"{name}({tool_target})"
                        action_msg = f"\n→ [Action] {tool_desc}\n"
                        thought_text.append(action_msg)
                        yield "event: thought\ndata: " + json.dumps({"text": action_msg}) + "\n\n"

                        try:
                            if name == "list_files":
                                result = {"files": [f["path"] for f in await file_index(pid)]}
                            elif name == "list_assets":
                                idx_rows = await file_index(pid)
                                assets = [
                                    {"path": f["path"], "size": f.get("size", 0), "content_type": f.get("content_type") or _mime(f["path"])}
                                    for f in idx_rows
                                    if Path(f["path"]).suffix.lower() in BINARY_ASSET_EXTENSIONS or f["path"].lower().endswith(".svg")
                                ]
                                result = {"assets": assets, "count": len(assets)}
                            elif name == "read_file":
                                raw_p = args.get("path")
                                if not isinstance(raw_p, str) or not raw_p.strip():
                                    raise HTTPException(400, "read_file requires a non-empty string 'path'")
                                rel_r = _ensure_text_path(files_store._relative(raw_p))
                                fdoc_r = await store.collection("files").find_one({"owner_id": project["owner_id"], "project_id": pid, "path": rel_r})
                                if not fdoc_r or not isinstance(fdoc_r.get("content"), (bytes, bytearray)):
                                    raise HTTPException(404, f"File '{rel_r}' not found")
                                if fdoc_r.get("etag"):
                                    baseline_etags[rel_r] = fdoc_r["etag"]
                                full_txt_r = bytes(fdoc_r["content"]).decode("utf-8", "replace")
                                trunc_r = len(full_txt_r) > 50000
                                result = {
                                    "path": rel_r,
                                    "content": full_txt_r[:50000],
                                    "truncated": trunc_r,
                                    "total_chars": len(full_txt_r),
                                    "total_lines": full_txt_r.count("\n") + 1,
                                }
                            elif name == "read_file_lines":
                                raw_p = args.get("path")
                                if not isinstance(raw_p, str) or not raw_p.strip():
                                    raise HTTPException(400, "read_file_lines requires a non-empty string 'path'")
                                rel = _ensure_text_path(files_store._relative(raw_p))
                                fdoc_l = await store.collection("files").find_one({"owner_id": project["owner_id"], "project_id": pid, "path": rel})
                                if not fdoc_l or not isinstance(fdoc_l.get("content"), (bytes, bytearray)):
                                    raise HTTPException(404, f"File '{rel}' not found")
                                if fdoc_l.get("etag"):
                                    baseline_etags[rel] = fdoc_l["etag"]
                                raw_lines = bytes(fdoc_l["content"]).decode("utf-8", "replace").splitlines()
                                total_l = len(raw_lines)
                                start_l = max(1, int(args.get("start_line") or 1))
                                end_l = min(total_l, max(start_l, int(args.get("end_line") or (start_l + 120))))
                                if end_l - start_l > 250:
                                    end_l = start_l + 250
                                numbered = "\n".join(f"{ln}: {raw_lines[ln - 1]}" for ln in range(start_l, end_l + 1)) if total_l else ""
                                result = {"path": rel, "start_line": start_l, "end_line": end_l, "total_lines": total_l, "content": numbered}
                            elif name == "regex_search":
                                pat_raw = str(args.get("pattern") or "").strip()
                                if not pat_raw or len(pat_raw) > 200:
                                    raise HTTPException(400, "Regex pattern must be 1–200 characters")
                                if _UNSAFE_REGEX_RE.search(pat_raw):
                                    raise HTTPException(400, "Regex pattern contains nested quantifiers, backreferences, or lookarounds that could stall search. Simplify the pattern or use search_files.")
                                try:
                                    compiled = re.compile(pat_raw, re.IGNORECASE)
                                except re.error as regex_err:
                                    raise HTTPException(400, f"Invalid regex pattern: {regex_err}")
                                ext_filter = str(args.get("file_extension") or "").strip().lower()
                                files_to_scan: list[tuple[str, str]] = []
                                scanned_bytes = 0
                                for item in await file_index(pid):
                                    p_item = item["path"]
                                    if not p_item.lower().endswith(TEXT_EXTENSIONS):
                                        continue
                                    if ext_filter and not p_item.lower().endswith(ext_filter):
                                        continue
                                    if scanned_bytes >= 4 * 1024 * 1024:
                                        break
                                    raw_b = await project_file_content(project, p_item)
                                    scanned_bytes += len(raw_b)
                                    files_to_scan.append((p_item, raw_b.decode("utf-8", "replace")))

                                def _run_regex_scan() -> list[dict[str, Any]]:
                                    found: list[dict[str, Any]] = []
                                    deadline_r = time.monotonic() + 1.5
                                    for p_item, txt in files_to_scan:
                                        for line_number, ln in enumerate(txt.splitlines(), 1):
                                            if time.monotonic() > deadline_r:
                                                return found
                                            if compiled.search(ln[:1000]):
                                                found.append({"path": p_item, "line": line_number, "text": ln[:500]})
                                                if len(found) >= 100:
                                                    return found
                                    return found

                                loop_r = asyncio.get_running_loop()
                                try:
                                    matches = await asyncio.wait_for(loop_r.run_in_executor(_REGEX_SCAN_EXECUTOR, _run_regex_scan), timeout=2.0)
                                except asyncio.TimeoutError:
                                    raise HTTPException(400, "Regex search timed out (pattern too complex); simplify the regex or use search_files.")
                                result = {"matches": matches, "count": len(matches)}
                            elif name == "check_project_diagnostics":
                                idx_rows = await file_index(pid)
                                paths_now = [r["path"] for r in idx_rows]
                                text_map: dict[str, str] = {}
                                for r in idx_rows:
                                    if r["path"].lower().endswith(TEXT_EXTENSIONS):
                                        text_map[r["path"]] = (await project_file_content(project, r["path"])).decode("utf-8", "replace")[:100000]
                                result = analyze_project_diagnostics(text_map, paths_now)
                            elif name == "get_project_outline":
                                idx_rows = await file_index(pid)
                                text_map_o: dict[str, str] = {}
                                for r in idx_rows:
                                    if r["path"].lower().endswith(TEXT_EXTENSIONS):
                                        text_map_o[r["path"]] = (await project_file_content(project, r["path"])).decode("utf-8", "replace")[:100000]
                                result = extract_project_outline(text_map_o)
                            elif name == "list_available_agents":
                                if not live_models_cache:
                                    try:
                                        live_models_cache = await fetch_all_connected_models(
                                            user,
                                            key_cipher.decrypt,
                                            GEMINI_API_BASE,
                                            ANTHROPIC_API_BASE,
                                            ANTHROPIC_API_VERSION,
                                            OPENAI_API_BASE,
                                            client=client,
                                        )
                                    except Exception:
                                        live_models_cache = []
                                result = build_available_agents_catalog(user, live_models_cache, active_model=active_model, allow_delegation=is_antigravity)
                            elif name == "delegate_agent_task":
                                if not is_antigravity:
                                    result = {"error": "delegate_agent_task is available in Antigravity mode only"}
                                else:
                                    if not live_models_cache:
                                        try:
                                            live_models_cache = await fetch_all_connected_models(
                                                user,
                                                key_cipher.decrypt,
                                                GEMINI_API_BASE,
                                                ANTHROPIC_API_BASE,
                                                ANTHROPIC_API_VERSION,
                                                OPENAI_API_BASE,
                                                client=client,
                                            )
                                        except Exception:
                                            live_models_cache = []
                                    sub_agent_id = str(args.get("agent_id") or "architect")
                                    sub_task = str(args.get("task") or "")
                                    sub_model = str(args.get("target_model") or "").strip() or None
                                    sub_ctx = str(args.get("context_snippets") or "")
                                    yield "event: status\ndata: " + json.dumps({"message": f"Consulting specialist agent '{sub_agent_id}'{f' ({sub_model})' if sub_model else ''}…"}) + "\n\n"
                                    del_task = asyncio.create_task(
                                        execute_delegated_agent_task(
                                            user=user,
                                            decrypt_fn=key_cipher.decrypt,
                                            gemini_api_base=GEMINI_API_BASE,
                                            agent_id=sub_agent_id,
                                            task=sub_task,
                                            context_snippets=sub_ctx,
                                            target_model=sub_model,
                                            fallback_model=active_model,
                                            live_models=live_models_cache,
                                            depth=0,
                                            client=client,
                                            anthropic_api_base=ANTHROPIC_API_BASE,
                                            anthropic_version=ANTHROPIC_API_VERSION,
                                            openai_api_base=OPENAI_API_BASE,
                                        )
                                    )
                                    try:
                                        while not del_task.done():
                                            done_set, _ = await asyncio.wait({del_task}, timeout=5.0)
                                            if not done_set:
                                                yield ": keepalive\n\n"
                                        delegated = del_task.result()
                                    finally:
                                        if not del_task.done():
                                            del_task.cancel()
                                    sub_usage = delegated.get("usage") or {}
                                    if sub_usage.get("total_tokens"):
                                        current_stat["input_tokens"] += int(sub_usage.get("input_tokens") or 0)
                                        current_stat["output_tokens"] += int(sub_usage.get("output_tokens") or 0)
                                        current_stat["total_tokens"] += int(sub_usage.get("total_tokens") or 0)
                                    result = delegated
                                    del_prov = delegated.get("provider") or active_provider
                                    del_mod = delegated.get("model") or active_model
                                    turn_tools.append({"name": "delegate_agent_task", "path": f"{delegated.get('agent_id', sub_agent_id)} ({del_prov}:{del_mod})"})
                                    yield "event: tool\ndata: " + json.dumps({"name": "delegate_agent_task", "path": f"{delegated.get('agent_id', sub_agent_id)} ({del_prov}:{del_mod})"}) + "\n\n"
                            elif name == "get_preview_state":
                                call_id, fut = vision_broker.register(user["id"], pid)
                                yield "event: get_preview_state\ndata: " + json.dumps({"call_id": call_id}) + "\n\n"
                                st_res: dict[str, Any] | None = None
                                deadline = time.time() + 10.0
                                try:
                                    while time.time() < deadline:
                                        remaining = max(0.1, min(3.0, deadline - time.time()))
                                        try:
                                            st_res = await asyncio.wait_for(asyncio.shield(fut), timeout=remaining)
                                            break
                                        except asyncio.TimeoutError:
                                            yield ": keepalive\n\n"
                                        except asyncio.CancelledError:
                                            if fut.cancelled():
                                                break
                                            raise
                                finally:
                                    vision_broker.release(call_id)
                                if st_res is not None:
                                    result = {
                                        "title": st_res.get("title", ""),
                                        "width": st_res.get("width", 1280),
                                        "height": st_res.get("height", 720),
                                        "canvases": st_res.get("canvases", []),
                                        "dom_elements": st_res.get("domElements", [])[:25],
                                        "console_errors": st_res.get("consoleErrors", [])[:15],
                                        "console_logs": st_res.get("consoleLogs", [])[:20],
                                        "text_snippet": st_res.get("textSnippet", ""),
                                    }
                                else:
                                    result = {"error": "Preview did not respond in time (ensure preview is open)."}
                            elif name == "evaluate_in_preview":
                                code_expr = str(args.get("code") or "").strip()
                                if not code_expr or len(code_expr) > 4000:
                                    raise HTTPException(400, "Diagnostic JS expression must be 1–4000 characters")
                                call_id, fut = vision_broker.register(user["id"], pid)
                                yield "event: evaluate_in_preview\ndata: " + json.dumps({"call_id": call_id, "code": code_expr}) + "\n\n"
                                eval_res: dict[str, Any] | None = None
                                deadline = time.time() + 10.0
                                try:
                                    while time.time() < deadline:
                                        remaining = max(0.1, min(3.0, deadline - time.time()))
                                        try:
                                            eval_res = await asyncio.wait_for(asyncio.shield(fut), timeout=remaining)
                                            break
                                        except asyncio.TimeoutError:
                                            yield ": keepalive\n\n"
                                        except asyncio.CancelledError:
                                            if fut.cancelled():
                                                break
                                            raise
                                finally:
                                    vision_broker.release(call_id)
                                if eval_res is not None:
                                    result = {"ok": bool(eval_res.get("ok", True)), "output": str(eval_res.get("output", ""))[:8000]}
                                else:
                                    result = {"ok": False, "error": "Preview did not respond in time (ensure preview is open)."}
                            elif name == "edit_file":
                                raw_p = args.get("path")
                                if not isinstance(raw_p, str) or not raw_p.strip():
                                    raise HTTPException(400, "edit_file requires a non-empty string 'path'")
                                if not isinstance(args.get("search"), str) or not args["search"]:
                                    raise HTTPException(400, "edit_file requires a non-empty string 'search'")
                                if not isinstance(args.get("replace"), str):
                                    raise HTTPException(400, "edit_file requires a string 'replace' argument (use empty string explicitly only to delete)")
                                rel = _ensure_text_path(files_store._relative(raw_p))
                                current_txt = (await project_file_content(project, rel)).decode("utf-8", "replace")
                                patched_txt, _ = apply_search_replace(current_txt, args["search"], args["replace"])
                                encoded = patched_txt.encode("utf-8")
                                etag = await persist_project_file(project, rel, encoded, baseline_etags.get(rel), enforce_etag=bool(baseline_etags.get(rel)))
                                baseline_etags[rel] = etag
                                result = {"patched": rel, "bytes": len(encoded)}
                                turn_tools.append({"name": "edit_file", "path": rel})
                                yield "event: tool\ndata: " + json.dumps({"name": "edit_file", "path": rel}) + "\n\n"
                                yield "event: files_changed\ndata: " + json.dumps({"paths": [rel]}) + "\n\n"
                            elif name == "batch_edit_files":
                                edits_list = args.get("edits") or []
                                if not isinstance(edits_list, list) or not edits_list:
                                    raise HTTPException(400, "batch_edit_files requires a non-empty 'edits' array")
                                applied: list[dict[str, Any]] = []
                                errors_list: list[dict[str, Any]] = []
                                changed_batch_paths: list[str] = []
                                for idx_e, edit_item in enumerate(edits_list[:20]):
                                    if not isinstance(edit_item, dict):
                                        continue
                                    try:
                                        if not isinstance(edit_item.get("search"), str) or not edit_item["search"] or not isinstance(edit_item.get("replace"), str):
                                            raise HTTPException(400, "Each edit requires string 'search' and 'replace' fields")
                                        rel = _ensure_text_path(files_store._relative(str(edit_item.get("path") or "")))
                                        current_txt = (await project_file_content(project, rel)).decode("utf-8", "replace")
                                        patched_txt, _ = apply_search_replace(current_txt, edit_item["search"], edit_item["replace"])
                                        encoded = patched_txt.encode("utf-8")
                                        etag = await persist_project_file(project, rel, encoded, baseline_etags.get(rel), enforce_etag=bool(baseline_etags.get(rel)))
                                        baseline_etags[rel] = etag
                                        applied.append({"index": idx_e, "path": rel, "bytes": len(encoded)})
                                        changed_batch_paths.append(rel)
                                        turn_tools.append({"name": "edit_file", "path": rel})
                                        yield "event: tool\ndata: " + json.dumps({"name": "edit_file", "path": rel}) + "\n\n"
                                    except HTTPException as edit_exc:
                                        errors_list.append({"index": idx_e, "path": edit_item.get("path"), "error": str(edit_exc.detail)})
                                if changed_batch_paths:
                                    yield "event: files_changed\ndata: " + json.dumps({"paths": list(dict.fromkeys(changed_batch_paths))}) + "\n\n"
                                result = {"applied": applied, "errors": errors_list}
                                if len(edits_list) > 20:
                                    result["truncated"] = True
                                    result["skipped_count"] = len(edits_list) - 20
                                    result["note"] = "Only the first 20 edits were processed; submit remaining edits in a follow-up call."
                            elif name == "rename_file":
                                old_rel = files_store._relative(str(args.get("old_path") or ""))
                                new_rel = files_store._relative(str(args.get("new_path") or ""))
                                if old_rel == "index.html" or new_rel == "index.html":
                                    raise HTTPException(400, "Cannot rename or overwrite index.html")
                                if old_rel == new_rel:
                                    result = {"renamed": old_rel, "to": new_rel, "unchanged": True}
                                else:
                                    # Atomic rename under _project_file_lock matching rename_project_path (forbids overwriting existing files!)
                                    async with _project_file_lock(pid):
                                        src_doc = await store.collection("files").find_one({"owner_id": project["owner_id"], "project_id": pid, "path": old_rel})
                                        if not src_doc or not isinstance(src_doc.get("content"), (bytes, bytearray)):
                                            raise HTTPException(404, f"Source file '{old_rel}' not found")
                                        dst_exists = await store.collection("files").find_one({"project_id": pid, "path": new_rel}, {"path": 1})
                                        if dst_exists:
                                            raise HTTPException(409, f"Destination file '{new_rel}' already exists")
                                        raw_bytes = bytes(src_doc["content"])
                                        new_etag = src_doc.get("etag") or hashlib.sha256(raw_bytes).hexdigest()
                                        now_ts_r = _now()
                                        await store.collection("files").update_one(
                                            {"project_id": pid, "path": new_rel},
                                            {
                                                "$set": {
                                                    "owner_id": project["owner_id"],
                                                    "project_id": pid,
                                                    "path": new_rel,
                                                    "content": raw_bytes,
                                                    "size": len(raw_bytes),
                                                    "etag": new_etag,
                                                    "updated_at": now_ts_r,
                                                }
                                            },
                                            upsert=True,
                                        )
                                        await store.collection("files").delete_one({"project_id": pid, "path": old_rel})
                                        await store.collection("projects").update_one({"id": pid}, {"$set": {"updated_at": now_ts_r}})
                                    baseline_etags.pop(old_rel, None)
                                    baseline_etags[new_rel] = new_etag
                                    result = {"renamed": old_rel, "to": new_rel}
                                    turn_tools.append({"name": "rename_file", "path": f"{old_rel} → {new_rel}"})
                                    yield "event: tool\ndata: " + json.dumps({"name": "rename_file", "path": new_rel, "old_path": old_rel}) + "\n\n"
                                    yield "event: files_changed\ndata: " + json.dumps({"paths": [new_rel], "deleted": [old_rel]}) + "\n\n"
                            elif name == "generate_image_asset":
                                if not gemini_api_key and not openai_api_key:
                                    result = {"error": "generate_image_asset requires a connected Google Gemini or OpenAI API key. In Claude-only mode, craft crisp inline/file SVGs or procedural Canvas 2D/WebGL sprites instead."}
                                elif generated_media_this_turn >= 6:
                                    result = {"error": "Per-turn media generation cap (6 assets) reached. Ask the user before generating more assets."}
                                else:
                                    prompt_val = str(args.get("prompt") or "").strip()
                                    if len(prompt_val) < 3:
                                        raise HTTPException(400, "generate_image_asset requires a descriptive 'prompt' (at least 3 characters)")
                                    rel = files_store._relative(str(args.get("path") or "assets/generated.png"))
                                    if Path(rel).suffix.lower() not in {".png", ".jpg", ".jpeg", ".webp"}:
                                        raise HTTPException(400, "Image asset path must end in .png, .jpg, or .webp")
                                    want_transparent = bool(args.get("transparent", False))
                                    if want_transparent and Path(rel).suffix.lower() != ".png":
                                        rel = str(Path(rel).with_suffix(".png")).replace("\\", "/")
                                    ref_imgs: list[tuple[str, bytes]] = []
                                    ref_total_bytes = 0
                                    raw_refs = args.get("reference_paths")
                                    if isinstance(raw_refs, list):
                                        for ref_p in raw_refs[:4]:
                                            try:
                                                ref_rel = files_store._relative(str(ref_p))
                                                if Path(ref_rel).suffix.lower() not in {".png", ".jpg", ".jpeg", ".webp", ".gif"}:
                                                    continue
                                                ref_bytes = await project_file_content(project, ref_rel)
                                                if ref_total_bytes + len(ref_bytes) > 10 * 1024 * 1024:
                                                    continue
                                                ref_total_bytes += len(ref_bytes)
                                                ref_imgs.append((_mime(ref_rel), ref_bytes))
                                            except Exception:
                                                continue
                                    aspect_val = str(args.get("aspect_ratio") or "").strip() or None
                                    img_engine_order: list[str] = []
                                    if active_provider == "openai" and openai_api_key:
                                        img_engine_order.append("openai")
                                    if gemini_api_key and "gemini" not in img_engine_order:
                                        img_engine_order.append("gemini")
                                    if openai_api_key and "openai" not in img_engine_order:
                                        img_engine_order.append("openai")
                                    primary_img_label = "OpenAI GPT Image" if img_engine_order[0] == "openai" else "Nano Banana 3"
                                    yield "event: status\ndata: " + json.dumps({"message": f"Generating '{rel}' with {primary_img_label}{' (Transparent PNG)' if want_transparent else ''}…"}) + "\n\n"

                                    async def _run_image_gen_with_failover() -> tuple[bytes, str, str]:
                                        last_exc: Exception | None = None
                                        for eng in img_engine_order:
                                            try:
                                                if eng == "openai" and openai_api_key:
                                                    b_out, m_out = await generate_image_openai(
                                                        openai_api_key,
                                                        prompt_val,
                                                        openai_api_base=OPENAI_API_BASE,
                                                        aspect_ratio=aspect_val,
                                                        reference_images=ref_imgs or None,
                                                        transparent=want_transparent,
                                                        output_ext=Path(rel).suffix.lower(),
                                                        user_id=user["id"],
                                                    )
                                                    return b_out, m_out, "openai"
                                                if eng == "gemini" and gemini_api_key:
                                                    b_out, m_out = await generate_image_nano_banana(
                                                        gemini_api_key,
                                                        GEMINI_API_BASE,
                                                        prompt_val,
                                                        aspect_ratio=aspect_val,
                                                        reference_images=ref_imgs or None,
                                                        transparent=want_transparent,
                                                    )
                                                    return b_out, m_out, "gemini"
                                            except Exception as eng_exc:
                                                last_exc = eng_exc
                                                logger.warning("Image generation failover after %s error: %s", eng, eng_exc)
                                        if last_exc:
                                            raise last_exc
                                        raise HTTPException(502, "No image generation provider succeeded")

                                    img_task = asyncio.create_task(_run_image_gen_with_failover())
                                    try:
                                        while not img_task.done():
                                            done_set, _ = await asyncio.wait({img_task}, timeout=5.0)
                                            if not done_set:
                                                yield ": keepalive\n\n"
                                        raw_img, img_mime, img_provider_used = img_task.result()
                                    finally:
                                        if not img_task.done():
                                            img_task.cancel()
                                    etag = await persist_project_file(project, rel, raw_img, None, enforce_etag=False)
                                    generated_media_this_turn += 1
                                    baseline_etags[rel] = etag
                                    media_url = f"/api/projects/{pid}/files/{quote(rel, safe='/')}?v={int(time.time() * 1000)}"
                                    media_item = {
                                        "kind": "image",
                                        "path": rel,
                                        "url": media_url,
                                        "caption": prompt_val[:140],
                                        "mime_type": img_mime,
                                        "size": len(raw_img),
                                        "engine": img_provider_used,
                                    }
                                    turn_media.append(media_item)
                                    if len(raw_img) <= 3_500_000:
                                        tc_images.append((img_mime, base64.b64encode(raw_img).decode("ascii")))
                                    result = {"generated_image": rel, "url": media_url, "size": len(raw_img), "mime_type": img_mime, "transparent": want_transparent, "engine": img_provider_used}
                                    turn_tools.append({"name": "generate_image_asset", "path": rel})
                                    yield "event: media\ndata: " + json.dumps(media_item) + "\n\n"
                                    yield "event: tool\ndata: " + json.dumps({"name": "generate_image_asset", "path": rel}) + "\n\n"
                                    yield "event: files_changed\ndata: " + json.dumps({"paths": [rel]}) + "\n\n"
                            elif name == "generate_audio_asset":
                                if not gemini_api_key and not openai_api_key:
                                    result = {"error": "generate_audio_asset requires a connected Google Gemini or OpenAI API key. In Claude-only mode, synthesize SFX and music directly with the Web Audio API."}
                                elif generated_media_this_turn >= 6:
                                    result = {"error": "Per-turn media generation cap (6 assets) reached. Ask the user before generating more assets."}
                                else:
                                    tts_text = str(args.get("text") or "").strip()
                                    if not tts_text:
                                        raise HTTPException(400, "generate_audio_asset requires a non-empty 'text' string")
                                    rel = files_store._relative(str(args.get("path") or "assets/audio/voice.wav"))
                                    if Path(rel).suffix.lower() != ".wav":
                                        raise HTTPException(400, "Audio asset path must end in .wav")
                                    tts_engine_order: list[str] = []
                                    if active_provider == "openai" and openai_api_key:
                                        tts_engine_order.append("openai")
                                    if gemini_api_key and "gemini" not in tts_engine_order:
                                        tts_engine_order.append("gemini")
                                    if openai_api_key and "openai" not in tts_engine_order:
                                        tts_engine_order.append("openai")
                                    tts_voice = str(args.get("voice") or ("coral" if tts_engine_order[0] == "openai" else "Kore"))
                                    tts_style = str(args.get("style") or "clear and expressive")
                                    primary_tts_label = "OpenAI Audio" if tts_engine_order[0] == "openai" else "Gemini 3.8 TTS"
                                    yield "event: status\ndata: " + json.dumps({"message": f"Synthesizing '{rel}' ({tts_voice}) with {primary_tts_label}…"}) + "\n\n"

                                    async def _run_tts_with_failover() -> tuple[bytes, str, str]:
                                        last_exc: Exception | None = None
                                        for eng in tts_engine_order:
                                            try:
                                                if eng == "openai" and openai_api_key:
                                                    w_out, m_out = await generate_audio_openai(
                                                        openai_api_key,
                                                        tts_text,
                                                        tts_voice,
                                                        tts_style,
                                                        openai_api_base=OPENAI_API_BASE,
                                                    )
                                                    return w_out, m_out, "openai"
                                                if eng == "gemini" and gemini_api_key:
                                                    w_out, m_out = await generate_tts_gemini(
                                                        gemini_api_key, GEMINI_API_BASE, tts_text, tts_voice, tts_style
                                                    )
                                                    return w_out, m_out, "gemini"
                                            except Exception as eng_exc:
                                                last_exc = eng_exc
                                                logger.warning("Audio synthesis failover after %s error: %s", eng, eng_exc)
                                        if last_exc:
                                            raise last_exc
                                        raise HTTPException(502, "No audio synthesis provider succeeded")

                                    tts_task = asyncio.create_task(_run_tts_with_failover())
                                    try:
                                        while not tts_task.done():
                                            done_set, _ = await asyncio.wait({tts_task}, timeout=5.0)
                                            if not done_set:
                                                yield ": keepalive\n\n"
                                        raw_wav, wav_mime, tts_provider_used = tts_task.result()
                                    finally:
                                        if not tts_task.done():
                                            tts_task.cancel()
                                    etag = await persist_project_file(project, rel, raw_wav, None, enforce_etag=False)
                                    generated_media_this_turn += 1
                                    baseline_etags[rel] = etag
                                    media_url = f"/api/projects/{pid}/files/{quote(rel, safe='/')}?v={int(time.time() * 1000)}"
                                    media_item = {
                                        "kind": "audio",
                                        "path": rel,
                                        "url": media_url,
                                        "caption": f"{tts_voice}: {tts_text[:120]}",
                                        "mime_type": wav_mime,
                                        "size": len(raw_wav),
                                        "engine": tts_provider_used,
                                    }
                                    turn_media.append(media_item)
                                    result = {"generated_audio": rel, "url": media_url, "voice": tts_voice, "size": len(raw_wav), "mime_type": wav_mime, "engine": tts_provider_used}
                                    turn_tools.append({"name": "generate_audio_asset", "path": rel})
                                    yield "event: media\ndata: " + json.dumps(media_item) + "\n\n"
                                    yield "event: tool\ndata: " + json.dumps({"name": "generate_audio_asset", "path": rel}) + "\n\n"
                                    yield "event: files_changed\ndata: " + json.dumps({"paths": [rel]}) + "\n\n"
                            elif name == "capture_cover_snapshot":
                                call_id, fut = vision_broker.register(user["id"], pid)
                                yield "event: inspect_game_screen\ndata: " + json.dumps({"call_id": call_id, "device_mode": "desktop", "for_cover": True}) + "\n\n"
                                captured_cov: dict[str, Any] | None = None
                                deadline = time.time() + 14.0
                                try:
                                    while time.time() < deadline:
                                        remaining = max(0.1, min(3.5, deadline - time.time()))
                                        try:
                                            captured_cov = await asyncio.wait_for(asyncio.shield(fut), timeout=remaining)
                                            break
                                        except asyncio.TimeoutError:
                                            yield ": keepalive\n\n"
                                        except asyncio.CancelledError:
                                            if fut.cancelled():
                                                break
                                            raise
                                finally:
                                    vision_broker.release(call_id)
                                cov_url = (captured_cov or {}).get("dataUrl", "")
                                if parse_data_url_image(cov_url, max_bytes=500_000):
                                    now_ts = _now()
                                    thumb_v = int(time.time() * 1000)
                                    await store.collection("projects").update_one(
                                        {"id": pid},
                                        {"$set": {"thumbnail": cov_url, "has_thumbnail": True, "thumb_v": thumb_v, "updated_at": now_ts}},
                                    )
                                    thumb_ep = f"/api/projects/{pid}/thumbnail?v={thumb_v}"
                                    media_item = {"kind": "image", "path": "Arcade Cover", "url": thumb_ep, "caption": "Saved as official Arcade Cover", "mime_type": "image/jpeg"}
                                    turn_media.append(media_item)
                                    turn_tools.append({"name": "capture_cover_snapshot", "path": "Arcade Cover"})
                                    yield "event: media\ndata: " + json.dumps(media_item) + "\n\n"
                                    yield "event: tool\ndata: " + json.dumps({"name": "capture_cover_snapshot", "path": "Arcade Cover", "thumbnail_url": thumb_ep}) + "\n\n"
                                    result = {"saved": True, "thumbnail_url": thumb_ep}
                                else:
                                    result = {"saved": False, "error": "Could not capture a valid preview screenshot."}
                            elif name == "update_project_metadata":
                                upd: dict[str, Any] = {}
                                if args.get("title") is not None:
                                    clean_title = str(args.get("title") or "").strip()[:100]
                                    if clean_title:
                                        upd["title"] = clean_title
                                if args.get("description") is not None:
                                    upd["description"] = str(args["description"]).strip()[:500]
                                if args.get("genre") is not None:
                                    clean_genre = str(args.get("genre") or "").strip().upper()[:40]
                                    if clean_genre:
                                        upd["genre"] = clean_genre
                                if not upd:
                                    raise HTTPException(400, "Provide at least one of title, description, or genre")
                                upd["updated_at"] = _now()
                                await store.collection("projects").update_one({"id": pid}, {"$set": upd})
                                project.update(upd)
                                result = {"updated": upd}
                                turn_tools.append({"name": "update_project_metadata", "path": upd.get("title") or "metadata"})
                                yield "event: tool\ndata: " + json.dumps({"name": "update_project_metadata", "path": upd.get("title") or "metadata", "metadata": {k: v for k, v in upd.items() if k != "updated_at"}}) + "\n\n"
                            elif name == "url_fetch":
                                if not is_antigravity:
                                    result = {"error": "url_fetch is available in Antigravity mode only"}
                                else:
                                    target_url = str(args.get("url") or "").strip()
                                    yield "event: status\ndata: " + json.dumps({"message": f"Reading {target_url[:64]}…"}) + "\n\n"
                                    fetch_task = asyncio.create_task(safe_url_fetch(target_url))
                                    try:
                                        while not fetch_task.done():
                                            done_set, _ = await asyncio.wait({fetch_task}, timeout=5.0)
                                            if not done_set:
                                                yield ": keepalive\n\n"
                                        result = fetch_task.result()
                                    finally:
                                        if not fetch_task.done():
                                            fetch_task.cancel()
                                    turn_tools.append({"name": "url_fetch", "path": target_url})
                                    yield "event: tool\ndata: " + json.dumps({"name": "url_fetch", "path": target_url}) + "\n\n"
                            elif name == "create_file":
                                raw_p = args.get("path")
                                if not isinstance(raw_p, str) or not raw_p.strip() or raw_p.strip() == "/":
                                    raise HTTPException(400, "create_file requires a valid relative file path")
                                rel = _ensure_text_path(files_store._relative(raw_p))
                                content_bytes = str(args.get("content") or "").encode("utf-8")
                                etag = await persist_project_file(project, rel, content_bytes, None, enforce_etag=False, require_new=True)
                                baseline_etags[rel] = etag
                                result = {"created": rel, "size": len(content_bytes)}
                                turn_tools.append({"name": "create_file", "path": rel})
                                yield "event: tool\ndata: " + json.dumps({"name": "create_file", "path": rel}) + "\n\n"
                                yield "event: files_changed\ndata: " + json.dumps({"paths": [rel]}) + "\n\n"
                            elif name == "create_folder":
                                clean_folder = str(args.get("folder_path") or "").replace("\\", "/").strip("/")
                                if not clean_folder:
                                    raise HTTPException(400, "create_folder requires a non-empty 'folder_path'")
                                marker_path = files_store._relative(f"{clean_folder}/.keep.json")
                                etag = await persist_project_file(project, marker_path, b'{"folder": true}', None, enforce_etag=False)
                                baseline_etags[marker_path] = etag
                                result = {"created_folder": clean_folder}
                                turn_tools.append({"name": "create_folder", "path": clean_folder})
                                yield "event: tool\ndata: " + json.dumps({"name": "create_folder", "path": clean_folder}) + "\n\n"
                                yield "event: files_changed\ndata: " + json.dumps({"paths": [marker_path]}) + "\n\n"
                            elif name == "write_file":
                                raw_p = args.get("path")
                                if not isinstance(raw_p, str) or not raw_p.strip() or raw_p.strip() == "/":
                                    raise HTTPException(400, "write_file requires a valid relative file path")
                                if not isinstance(args.get("content"), str):
                                    raise HTTPException(400, "write_file requires a string 'content' argument")
                                rel = _ensure_text_path(files_store._relative(raw_p))
                                content_bytes = args["content"].encode("utf-8")
                                etag = await persist_project_file(project, rel, content_bytes, baseline_etags.get(rel), enforce_etag=bool(baseline_etags.get(rel)))
                                baseline_etags[rel] = etag
                                result = {"saved": rel, "size": len(content_bytes)}
                                turn_tools.append({"name": "write_file", "path": rel})
                                yield "event: tool\ndata: " + json.dumps({"name": "write_file", "path": rel}) + "\n\n"
                                yield "event: files_changed\ndata: " + json.dumps({"paths": [rel]}) + "\n\n"
                            elif name == "delete_file":
                                rel = files_store._relative(str(args.get("path") or ""))
                                if rel == "index.html":
                                    raise HTTPException(400, "Cannot delete index.html")
                                await remove_project_file(project, rel, baseline_etags.get(rel), enforce_etag=bool(baseline_etags.get(rel)))
                                baseline_etags.pop(rel, None)
                                result = {"deleted": rel}
                                turn_tools.append({"name": "delete_file", "path": rel})
                                yield "event: tool\ndata: " + json.dumps({"name": "delete_file", "path": rel}) + "\n\n"
                                yield "event: files_changed\ndata: " + json.dumps({"deleted": [rel]}) + "\n\n"
                            elif name == "search_files":
                                query = str(args.get("query", "")).strip().lower()
                                if not query or len(query) > 200:
                                    raise HTTPException(400, "Search query must be 1–200 characters")
                                matches = []
                                for item in await file_index(pid):
                                    if len(matches) >= 100:
                                        break
                                    if item["path"].lower().endswith(TEXT_EXTENSIONS):
                                        text = (await project_file_content(project, item["path"])).decode("utf-8", "replace")
                                        for line_number, ln in enumerate(text.splitlines(), 1):
                                            if query in ln.lower():
                                                matches.append({"path": item["path"], "line": line_number, "text": ln[:500]})
                                                if len(matches) >= 100:
                                                    break
                                result = {"matches": matches[:100]}
                            elif name == "search_grounding":
                                if not is_antigravity:
                                    result = {"error": "search_grounding is available in Antigravity mode only"}
                                elif not gemini_api_key and not openai_api_key:
                                    result = {"error": "search_grounding requires a connected Google Gemini or OpenAI API key. Use url_fetch(url) to inspect public documentation directly."}
                                else:
                                    sq = str(args.get("query", "")).strip()
                                    use_oai_search = bool(openai_api_key and (active_provider == "openai" or not gemini_api_key))
                                    search_lbl = "OpenAI Web Search" if use_oai_search else "Google Search"
                                    yield "event: status\ndata: " + json.dumps({"message": f"Grounding with {search_lbl}: '{sq}'…"}) + "\n\n"

                                    async def _run_search() -> dict[str, Any]:
                                        if use_oai_search and openai_api_key:
                                            res_o = await perform_openai_web_search(
                                                openai_api_key, sq, preferred_model=active_model, openai_api_base=OPENAI_API_BASE
                                            )
                                            if res_o.get("sources") or not gemini_api_key:
                                                return res_o
                                            return await perform_search_grounding(gemini_api_key, active_model, sq)
                                        assert gemini_api_key is not None
                                        res_g = await perform_search_grounding(gemini_api_key, active_model, sq)
                                        if res_g.get("sources") or not openai_api_key:
                                            return res_g
                                        return await perform_openai_web_search(
                                            openai_api_key, sq, preferred_model=active_model, openai_api_base=OPENAI_API_BASE
                                        )

                                    sg_task = asyncio.create_task(_run_search())
                                    try:
                                        while not sg_task.done():
                                            done_set, _ = await asyncio.wait({sg_task}, timeout=5.0)
                                            if not done_set:
                                                yield ": keepalive\n\n"
                                        grounding_res = sg_task.result()
                                    finally:
                                        if not sg_task.done():
                                            sg_task.cancel()
                                    result = grounding_res
                                    if sq and sq not in turn_grounding["queries"]:
                                        turn_grounding["queries"].append(sq)
                                    for s in grounding_res.get("sources", []):
                                        if s.get("url") and not any(x.get("url") == s["url"] for x in turn_grounding["sources"]):
                                            turn_grounding["sources"].append(s)
                                    sg_provider = str(grounding_res.get("provider") or ("openai" if use_oai_search else "gemini"))
                                    if not turn_grounding.get("provider"):
                                        turn_grounding["provider"] = sg_provider
                                    elif turn_grounding["provider"] != sg_provider:
                                        turn_grounding["provider"] = "mixed"
                                    turn_tools.append({"name": "search_grounding", "path": sq})
                                    yield "event: grounding\ndata: " + json.dumps({"queries": [sq] if sq else [], "sources": grounding_res.get("sources", []), "provider": sg_provider}) + "\n\n"
                                    yield "event: tool\ndata: " + json.dumps({"name": "search_grounding", "path": sq, "query": sq}) + "\n\n"
                            elif name == "request_reload":
                                result = {"requested": True}
                                yield "event: reload_preview\ndata: {}\n\n"
                            elif name == "inspect_game_screen":
                                # True Multimodal Vision Loop via VisionToolBroker!
                                raw_dev = str(args.get("device_mode") or "").strip().lower()
                                dev_mode = raw_dev if raw_dev in {"responsive", "desktop", "tablet", "mobile"} else ""
                                call_id, fut = vision_broker.register(user["id"], pid)
                                payload_ev: dict[str, Any] = {"call_id": call_id}
                                if dev_mode:
                                    payload_ev["device_mode"] = dev_mode
                                yield "event: inspect_game_screen\ndata: " + json.dumps(payload_ev) + "\n\n"
                                captured: dict[str, Any] | None = None
                                deadline = time.time() + 14.0
                                try:
                                    while time.time() < deadline:
                                        remaining = max(0.1, min(3.5, deadline - time.time()))
                                        try:
                                            captured = await asyncio.wait_for(asyncio.shield(fut), timeout=remaining)
                                            break
                                        except asyncio.TimeoutError:
                                            yield ": keepalive\n\n"
                                        except asyncio.CancelledError:
                                            if fut.cancelled():
                                                break
                                            raise
                                finally:
                                    vision_broker.release(call_id)
                                if captured:
                                    parsed_img = parse_data_url_image(captured.get("dataUrl", ""))
                                    if parsed_img:
                                        mime_t, b64_img = parsed_img
                                        tc_images.append((mime_t, b64_img))
                                        yield "event: media\ndata: " + json.dumps({
                                            "kind": "vision",
                                            "path": f"Live Preview ({dev_mode or 'current'})",
                                            "url": captured.get("dataUrl", ""),
                                            "caption": f"{captured.get('width', 1280)}×{captured.get('height', 720)} · {len(captured.get('consoleErrors', []))} errors",
                                            "mime_type": mime_t,
                                        }) + "\n\n"
                                    result = {
                                        "status": "screen_captured",
                                        "device_mode": dev_mode or "current",
                                        "width": captured.get("width", 1280),
                                        "height": captured.get("height", 720),
                                        "visual_attached": bool(parsed_img),
                                        "console_errors": captured.get("consoleErrors", [])[:15],
                                        "interactive_elements": captured.get("domElements", [])[:25],
                                    }
                                else:
                                    result = {
                                        "status": "capture_timeout",
                                        "device_mode": dev_mode,
                                        "visual_attached": False,
                                        "note": "Preview panel did not return a frame in time (it may be collapsed). Inspect code files directly.",
                                    }
                            elif name == "send_game_input":
                                actions_list = args.get("actions")
                                if not isinstance(actions_list, list):
                                    raise HTTPException(400, "send_game_input requires an 'actions' array")
                                capture_after = bool(args.get("capture_after", True))
                                if capture_after:
                                    call_id, fut = vision_broker.register(user["id"], pid)
                                    yield "event: send_game_input\ndata: " + json.dumps({"call_id": call_id, "actions": actions_list, "capture_after": True}) + "\n\n"
                                    after_cap: dict[str, Any] | None = None
                                    deadline = time.time() + 18.0
                                    try:
                                        while time.time() < deadline:
                                            remaining = max(0.1, min(3.5, deadline - time.time()))
                                            try:
                                                after_cap = await asyncio.wait_for(asyncio.shield(fut), timeout=remaining)
                                                break
                                            except asyncio.TimeoutError:
                                                yield ": keepalive\n\n"
                                            except asyncio.CancelledError:
                                                if fut.cancelled():
                                                    break
                                                raise
                                    finally:
                                        vision_broker.release(call_id)
                                    if after_cap:
                                        parsed_after = parse_data_url_image(after_cap.get("dataUrl", ""))
                                        if parsed_after:
                                            m_t, b64_a = parsed_after
                                            tc_images.append((m_t, b64_a))
                                            yield "event: media\ndata: " + json.dumps({
                                                "kind": "vision",
                                                "path": f"Live Game ({len(actions_list)} actions)",
                                                "url": after_cap.get("dataUrl", ""),
                                                "caption": f"{after_cap.get('width', 1280)}×{after_cap.get('height', 720)} · {len(after_cap.get('consoleErrors', []))} errors",
                                                "mime_type": m_t,
                                            }) + "\n\n"
                                        result = {
                                            "status": "executed_and_captured",
                                            "actions_dispatched": len(actions_list),
                                            "visual_attached": bool(parsed_after),
                                            "width": after_cap.get("width", 1280),
                                            "height": after_cap.get("height", 720),
                                            "console_errors": after_cap.get("consoleErrors", [])[:15],
                                            "interactive_elements": after_cap.get("domElements", [])[:25],
                                        }
                                    else:
                                        result = {"status": "dispatched_no_capture", "actions_dispatched": len(actions_list)}
                                else:
                                    yield "event: send_game_input\ndata: " + json.dumps({"actions": actions_list, "capture_after": False}) + "\n\n"
                                    result = {"status": "dispatched", "actions_dispatched": len(actions_list)}
                            elif name == "set_game_device":
                                target_dev = str(args.get("device_mode") or "desktop").lower()
                                yield "event: set_game_device\ndata: " + json.dumps({"device_mode": target_dev}) + "\n\n"
                                result = {"status": "switched", "device_mode": target_dev}
                            elif name == "stop_game_playtest":
                                yield "event: stop_game_playtest\ndata: {}\n\n"
                                result = {"status": "stopped"}
                            else:
                                result = {"error": "Unknown tool"}
                        except (HTTPException, KeyError, ValueError, TypeError, httpx.HTTPError) as exc:
                            if isinstance(exc, HTTPException):
                                err_str = str(exc.detail)
                            elif isinstance(exc, KeyError):
                                err_str = f"Required tool argument missing: {exc}"
                            elif isinstance(exc, httpx.TimeoutException):
                                err_str = "Upstream request timed out during tool execution."
                            elif isinstance(exc, httpx.HTTPError):
                                err_str = "Upstream network error during tool execution."
                            else:
                                err_str = f"Invalid tool argument: {exc}"
                            result = {"error": err_str}
                        tool_result_blocks.append({
                            "type": "tool_result",
                            "tool_call_id": tc_id,
                            "gemini_call_id": tc_gemini_id,
                            "name": name,
                            "result": result,
                            "images": tc_images,
                        })

                    canonical_history.append({"role": "user", "blocks": tool_result_blocks})
                    _prune_canonical_history_images_inplace(canonical_history, keep_recent=2)
                    calls += 1

            if calls >= max_calls and not "".join(response_text).strip():
                cap_msg = "Completed maximum autonomous tool steps for this turn. Ask me to continue if you'd like further edits or playtesting."
                response_text.append(cap_msg)
                yield "event: token\ndata: " + json.dumps({"text": cap_msg}) + "\n\n"

            for s in model_stats.values():
                if s["start_time"] is not None and s["status"] in ("running", "pending"):
                    s["duration_seconds"] = round(time.time() - s["start_time"], 2)
                    s["status"] = "completed"

            telemetry_models = [s for s in model_stats.values() if s["start_time"] is not None]
            total_turn_tokens = sum(m.get("total_tokens", 0) for m in telemetry_models)
            turn_input_tokens = sum(m.get("input_tokens", 0) for m in telemetry_models)
            turn_output_tokens = sum(m.get("output_tokens", 0) for m in telemetry_models)
            telemetry_payload = {
                "models": telemetry_models,
                "total_tokens": total_turn_tokens,
                "total_duration": round(time.time() - turn_start_time, 2),
                "waterfallTransitions": waterfall_transitions,
            }
            await record_conversation_turn_complete(
                user["id"], pid, turn_id, "".join(response_text),
                thought_text="".join(thought_text), status="complete", telemetry=telemetry_payload,
                grounding=turn_grounding if (turn_grounding["queries"] or turn_grounding["sources"]) else None,
                media=turn_media or None,
                tools=turn_tools or None,
            )
            await record_user_token_usage(user["id"], total_turn_tokens, turn_input_tokens, turn_output_tokens)
            finalized = True
            yield "event: telemetry\ndata: " + json.dumps(telemetry_payload) + "\n\n"
            yield "event: done\ndata: " + json.dumps({"message": "Ready"}) + "\n\n"
        except Exception as unhandled_err:
            # Never leak raw Python exception messages to clients (SEC-09)
            error_id = uuid.uuid4().hex[:10]
            logger.exception("Unexpected error in ai_stream [%s]: %s", error_id, unhandled_err)
            safe_msg = f"Generation failed unexpectedly (ref: {error_id}). Please retry."
            try:
                await record_conversation_turn_complete(
                    user["id"], pid, turn_id, "".join(response_text) or safe_msg,
                    thought_text="".join(thought_text), status="error", error=safe_msg,
                )
            except Exception:
                pass
            finalized = True
            yield "event: error\ndata: " + json.dumps({"message": safe_msg, "error_id": error_id}) + "\n\n"
        finally:
            _release_stream_slot()
            # Persist aborted/cancelled turns + token accounting cleanly even on asyncio.CancelledError (BaseException!)
            if not finalized:
                telemetry_models = [s for s in model_stats.values() if s["start_time"] is not None]
                total_turn_tokens = sum(m.get("total_tokens", 0) for m in telemetry_models)
                turn_input_tokens = sum(m.get("input_tokens", 0) for m in telemetry_models)
                turn_output_tokens = sum(m.get("output_tokens", 0) for m in telemetry_models)

                async def _persist_cancelled() -> None:
                    try:
                        await record_conversation_turn_complete(
                            user["id"],
                            pid,
                            turn_id,
                            "".join(response_text) or "Generation stopped.",
                            thought_text="".join(thought_text),
                            status="cancelled",
                            grounding=turn_grounding if (turn_grounding["queries"] or turn_grounding["sources"]) else None,
                            media=turn_media or None,
                            tools=turn_tools or None,
                        )
                    except Exception:
                        pass
                    if total_turn_tokens > 0:
                        try:
                            await record_user_token_usage(user["id"], total_turn_tokens, turn_input_tokens, turn_output_tokens)
                        except Exception:
                            pass

                try:
                    cleanup_task = asyncio.create_task(_persist_cancelled())
                    await asyncio.shield(cleanup_task)
                except BaseException:
                    pass

    return StreamingResponse(
        stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"},
        background=BackgroundTask(_release_stream_slot),
    )


# --------------------------------------------------------------------------- Sandboxed Game & Preview Serving (PLAY_ORIGIN)


async def prepare_game_html(project: dict[str, Any], raw_html: str, base_href: str) -> str:
    try:
        project_files = await file_index(project["id"])
    except Exception:
        project_files = []
    return build_sandbox_bridge_html(project, raw_html, base_href, APP_ORIGIN, project_files)


@app.api_route("/api/games/{username}/{slug}/{file_path:path}", methods=["GET", "HEAD"])
@app.api_route("/api/games/{username}/{slug}", methods=["GET", "HEAD"])
@app.api_route("/api/games/{username}/{slug}/", methods=["GET", "HEAD"])
async def public_game_file(username: str, slug: str, request: Request, file_path: str = "index.html"):
    if IS_SEPARATE_PLAY_ORIGIN and not _is_play_host_request(request):
        raise HTTPException(403, "User game files are served exclusively from the isolated sandbox origin.")
    clean_u = username.strip().lstrip("@").lower()
    project = await store.collection("projects").find_one({"username": clean_u, "slug": slug.lower(), "visibility": "public"}, _NO_THUMB_PROJ)
    if not project:
        raise HTTPException(404, "Game not found")
    rel = files_store._relative(file_path or "index.html")
    content = await project_file_content(project, rel)
    if rel == "index.html":
        base_href = f"/api/games/{project['username']}/{project['slug']}/" if request.url.path.startswith("/api/games/") else f"/{project['username']}/{project['slug']}/"
        html = await prepare_game_html(project, content.decode("utf-8", "replace"), base_href)
        content = html.encode("utf-8")
    embeddable = request.query_params.get("embed") == "1"
    headers = game_security_headers(APP_ORIGIN, rel, _is_https_request(request), embeddable=embeddable)
    return Response(content, media_type=_mime(rel), headers=headers)


@app.api_route("/__preview/{user_id}/{project_id}/{token}/{file_path:path}", methods=["GET", "HEAD"])
@app.api_route("/__preview/{user_id}/{project_id}/{token}", methods=["GET", "HEAD"])
@app.api_route("/api/worker/private/{user_id}/{project_id}/{token}/{file_path:path}", methods=["GET", "HEAD"])
@app.api_route("/api/worker/private/{user_id}/{project_id}/{token}", methods=["GET", "HEAD"])
@app.api_route("/api/worker/private/{user_id}/{project_id}/{token}/", methods=["GET", "HEAD"])
async def private_preview_file(user_id: str, project_id: str, token: str, request: Request, file_path: str = "index.html"):
    if IS_SEPARATE_PLAY_ORIGIN and not _is_play_host_request(request):
        raise HTTPException(403, "Private previews are served exclusively from the isolated sandbox origin.")
    try:
        payload, signature = token.split(".", 1)
        expected = hmac.new(PREVIEW_TOKEN_SECRET.encode(), payload.encode(), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(signature, expected):
            raise ValueError
        data = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
        if data["uid"] != user_id or data["pid"] != project_id or data["exp"] < _now():
            raise ValueError
    except Exception:
        raise HTTPException(403, "Preview token invalid or expired")
    project = await store.collection("projects").find_one({"id": project_id, "owner_id": user_id}, _NO_THUMB_PROJ)
    if not project:
        raise HTTPException(404, "Preview not found")
    rel = files_store._relative(file_path or "index.html")
    content = await project_file_content(project, rel)
    if rel == "index.html":
        prefix = "/__preview/" if request.url.path.startswith("/__preview/") else "/api/worker/private/"
        base_href = f"{prefix}{user_id}/{project_id}/{token}/"
        html = await prepare_game_html(project, content.decode("utf-8", "replace"), base_href)
        content = html.encode("utf-8")
    headers = game_security_headers(APP_ORIGIN, rel, _is_https_request(request), embeddable=False)
    return Response(content, media_type=_mime(rel), headers=headers)


# --------------------------------------------------------------------------- Built Frontend SPA & Discovery Routes


FRONTEND_DIST = (Path(__file__).resolve().parent.parent / "dist").resolve()
_SEO_BLOCK_RE = re.compile(r"<!-- YULYA_SEO_START -->.*?<!-- YULYA_SEO_END -->", re.DOTALL)
_DATA_IMAGE_RE = re.compile(r"^data:(image/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)$", re.IGNORECASE)
_INDEX_HTML_CACHE: dict[str, Any] = {"mtime": 0.0, "text": ""}


def _public_base_url() -> str:
    return (APP_ORIGIN if APP_ENV == "production" else "https://studio.yulya.me").rstrip("/")


def _load_index_html() -> str | None:
    index = FRONTEND_DIST / "index.html"
    if not index.is_file():
        return None
    try:
        mtime = index.stat().st_mtime
        if _INDEX_HTML_CACHE["mtime"] != mtime or not _INDEX_HTML_CACHE["text"]:
            _INDEX_HTML_CACHE["text"] = index.read_text(encoding="utf-8")
            _INDEX_HTML_CACHE["mtime"] = mtime
        return str(_INDEX_HTML_CACHE["text"])
    except Exception:
        return None


def _decode_thumbnail_data_url(raw: Any) -> tuple[bytes, str] | None:
    if not isinstance(raw, str) or not raw.startswith("data:image/"):
        return None
    match = _DATA_IMAGE_RE.match(raw.strip())
    if not match:
        return None
    mime = match.group(1).lower()
    if mime == "image/jpg":
        mime = "image/jpeg"
    try:
        data = base64.b64decode(match.group(2), validate=True)
    except Exception:
        return None
    if not data or len(data) > MAX_SINGLE_FILE_BYTES:
        return None
    return data, mime


def _render_spa_html(
    *,
    title: str,
    description: str,
    canonical_url: str,
    og_image: str,
    og_image_alt: str,
    og_type: str = "website",
    robots: str = "index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1",
    json_ld: dict[str, Any] | None = None,
) -> Response:
    template = _load_index_html()
    if not template:
        raise HTTPException(404, "Frontend build not found")

    t_esc = html_lib.escape(title.strip()[:160], quote=True)
    d_esc = html_lib.escape(description.strip()[:300], quote=True)
    c_esc = html_lib.escape(canonical_url.strip(), quote=True)
    img_esc = html_lib.escape(og_image.strip(), quote=True)
    alt_esc = html_lib.escape(og_image_alt.strip()[:140], quote=True)
    type_esc = html_lib.escape(og_type.strip(), quote=True)
    rob_esc = html_lib.escape(robots.strip(), quote=True)

    ld_tag = ""
    if json_ld:
        safe_json = (
            json.dumps(json_ld, ensure_ascii=False)
            .replace("&", "\\u0026")
            .replace("<", "\\u003c")
            .replace(">", "\\u003e")
            .replace("\u2028", "\\u2028")
            .replace("\u2029", "\\u2029")
        )
        ld_tag = f'\n    <script type="application/ld+json">{safe_json}</script>'

    seo_block = f"""<!-- YULYA_SEO_START -->
    <title>{t_esc}</title>
    <meta name="title" content="{t_esc}" />
    <meta name="description" content="{d_esc}" />
    <meta name="robots" content="{rob_esc}" />
    <link rel="canonical" href="{c_esc}" />
    <meta property="og:type" content="{type_esc}" />
    <meta property="og:url" content="{c_esc}" />
    <meta property="og:title" content="{t_esc}" />
    <meta property="og:description" content="{d_esc}" />
    <meta property="og:site_name" content="Yulya Studio" />
    <meta property="og:image" content="{img_esc}" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta property="og:image:alt" content="{alt_esc}" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:url" content="{c_esc}" />
    <meta name="twitter:title" content="{t_esc}" />
    <meta name="twitter:description" content="{d_esc}" />
    <meta name="twitter:image" content="{img_esc}" />
    <meta name="twitter:image:alt" content="{alt_esc}" />{ld_tag}
    <!-- YULYA_SEO_END -->"""

    if _SEO_BLOCK_RE.search(template):
        rendered = _SEO_BLOCK_RE.sub(lambda _m: seo_block, template, count=1)
    else:
        rendered = template.replace("</head>", f"{seo_block}\n  </head>", 1)
    return HTMLResponse(content=rendered, headers={"Cache-Control": "no-cache"})


def _static_route_seo(route_key: str) -> Response | None:
    base = _public_base_url()
    if route_key == "":
        return _render_spa_html(
            title="Yulya Studio — Next-Gen Game Maker, Browser IDE & Online Arcade",
            description="Make real games in your browser. Yulya Studio is a browser-native game engine & Monaco IDE powered by Google Gemini, Anthropic Claude & OpenAI GPT. Code Canvas 2D, Three.js, Phaser, or React + TypeScript and ship live on isolated play.yulya.me.",
            canonical_url=f"{base}/",
            og_image=f"{base}/og-home.png",
            og_image_alt="Yulya Studio — Browser Game Studio & Online Arcade",
            json_ld={
                "@context": "https://schema.org",
                "@graph": [
                    {
                        "@type": "WebApplication",
                        "@id": f"{base}/#app",
                        "name": "Yulya Studio",
                        "url": base,
                        "image": f"{base}/og-home.png",
                        "description": "Browser-native game engine, Monaco + esbuild-wasm IDE, multi-AI Gemini, Claude & OpenAI copilot, isolated play.yulya.me hosting, and community online arcade.",
                        "applicationCategory": "DeveloperApplication",
                        "genre": "Game Maker",
                        "operatingSystem": "All modern browsers",
                        "offers": {"@type": "Offer", "price": "0", "priceCurrency": "USD"},
                    },
                    {
                        "@type": "WebSite",
                        "@id": f"{base}/#website",
                        "url": base,
                        "name": "Yulya Studio",
                        "publisher": {
                            "@type": "Organization",
                            "name": "Yulya Studio",
                            "url": base,
                            "email": "mailto:support@yulya.me",
                            "founder": {"@type": "Person", "url": "https://moheith.tech"},
                        },
                    },
                ],
            },
        )
    if route_key == "arcade":
        return _render_spa_html(
            title="Community Arcade — Play Free Online Browser Games | Yulya Studio",
            description="Play community-built 2D, Three.js 3D, Phaser, and shader games free in your browser on isolated play.yulya.me — with leaderboards, likes, and opt-in remixing.",
            canonical_url=f"{base}/arcade",
            og_image=f"{base}/og-arcade.png",
            og_image_alt="Yulya Arcade — Community Browser Games",
            json_ld={
                "@context": "https://schema.org",
                "@type": "CollectionPage",
                "name": "Yulya Community Arcade",
                "url": f"{base}/arcade",
                "description": "Curated community browser games built and hosted on Yulya Studio.",
            },
        )
    if route_key == "templates":
        return _render_spa_html(
            title="Starter Game Engine Templates — Canvas 2D, Three.js, Phaser & React | Yulya Studio",
            description="Launch Canvas 2D arcade games, Three.js 3D worlds, Phaser 3 platformers, WebGL2 GLSL shaders, or React + TypeScript apps in one click inside your browser.",
            canonical_url=f"{base}/templates",
            og_image=f"{base}/og-templates.png",
            og_image_alt="Yulya Studio Starter Game Templates",
            json_ld={
                "@context": "https://schema.org",
                "@type": "CollectionPage",
                "name": "Yulya Studio Starter Templates",
                "url": f"{base}/templates",
            },
        )
    if route_key == "docs":
        return _render_spa_html(
            title="Documentation & Creator Guides — Yulya Studio",
            description="Complete guides for Yulya Studio: 5-minute quickstart, Monaco + esbuild-wasm IDE, Google Gemini, Anthropic Claude & OpenAI GPT BYOK multi-AI teamwork, headless playtesting, YulyaSDK leaderboards, and sandbox security.",
            canonical_url=f"{base}/docs",
            og_image=f"{base}/og-docs.png",
            og_image_alt="Yulya Studio Documentation & Guides",
            json_ld={
                "@context": "https://schema.org",
                "@type": "TechArticle",
                "headline": "Yulya Studio Documentation & Creator Guides",
                "url": f"{base}/docs",
            },
        )
    if route_key == "terms":
        return _render_spa_html(
            title="Terms of Service & Conditions — Yulya Studio",
            description="Terms of Service, creator IP ownership, sandbox safety rules, and community guidelines for Yulya Studio.",
            canonical_url=f"{base}/terms",
            og_image=f"{base}/og-home.png",
            og_image_alt="Yulya Studio Terms of Service",
        )
    if route_key == "privacy":
        return _render_spa_html(
            title="Privacy Policy & Data Transparency — Yulya Studio",
            description="How Yulya Studio protects your privacy, encrypts BYOK Gemini, Claude & OpenAI API keys with AES-256-GCM, and supports full GDPR self-service deletion.",
            canonical_url=f"{base}/privacy",
            og_image=f"{base}/og-home.png",
            og_image_alt="Yulya Studio Privacy Policy",
        )
    if route_key in {"login", "register", "verify-email", "reset-password", "setup-profile", "settings", "studio", "profile", "not-found"}:
        titles = {
            "login": "Sign In — Yulya Studio",
            "register": "Create Account — Yulya Studio",
            "verify-email": "Verify Email — Yulya Studio",
            "reset-password": "Reset Password — Yulya Studio",
            "setup-profile": "Claim Creator Handle — Yulya Studio",
            "settings": "Account & Security — Yulya Studio",
            "studio": "Studio IDE — Yulya Studio",
            "profile": "Creator Profile — Yulya Studio",
            "not-found": "Page Not Found — Yulya Studio",
        }
        return _render_spa_html(
            title=titles[route_key],
            description="Browser-native game creation IDE and isolated online arcade.",
            canonical_url=f"{base}/{route_key}",
            og_image=f"{base}/og-home.png",
            og_image_alt="Yulya Studio",
            robots="noindex, nofollow",
        )
    return None


def _serve_fallback_og(filename: str) -> Response:
    for candidate in (FRONTEND_DIST / filename, FRONTEND_DIST / "og-home.png"):
        if candidate.is_file():
            return FileResponse(candidate, media_type="image/png", headers={"Cache-Control": "public, max-age=3600"})
    raise HTTPException(404, "OG image not found")


def frontend_file(path: str = "") -> Response:
    """Serve only built studio SPA assets; user projects are never part of this tree."""
    if path == "api" or path.startswith("api/"):
        raise HTTPException(404, "API route not found")
    clean = path.strip("/")
    if not clean:
        static_resp = _static_route_seo("")
        if static_resp is not None:
            return static_resp
    target = (FRONTEND_DIST / clean).resolve()
    try:
        target.relative_to(FRONTEND_DIST)
    except ValueError:
        raise HTTPException(404, "File not found")
    if clean and target.is_file():
        cache = "no-cache" if target.name == "index.html" else "public, max-age=3600"
        return FileResponse(target, headers={"Cache-Control": cache})
    if not Path(clean).suffix:
        static_resp = _static_route_seo(clean.lower())
        if static_resp is not None:
            return static_resp
        index = FRONTEND_DIST / "index.html"
        if index.is_file():
            return FileResponse(index, headers={"Cache-Control": "no-cache"})
    raise HTTPException(404, "File not found")


@app.api_route("/og/game/{username}/{slug}.png", methods=["GET", "HEAD"], include_in_schema=False)
async def og_game_image(username: str, slug: str, request: Request):
    await rate_limit("og-ip", client_ip(request), 120)
    uname = username.lstrip("@").strip().lower()
    clean_slug = slug.strip().lower()
    try:
        project = await store.collection("projects").find_one(
            {"username": uname, "slug": clean_slug, "visibility": "public"},
            {"thumbnail": 1},
        )
        if project and project.get("thumbnail"):
            decoded = _decode_thumbnail_data_url(project["thumbnail"])
            if decoded:
                data, mime = decoded
                return Response(content=data, media_type=mime, headers={"Cache-Control": "public, max-age=1800"})
    except Exception:
        pass
    return _serve_fallback_og("og-arcade.png")


@app.api_route("/og/profile/{username}.png", methods=["GET", "HEAD"], include_in_schema=False)
async def og_profile_image(username: str, request: Request):
    await rate_limit("og-ip", client_ip(request), 120)
    uname = username.lstrip("@").strip().lower()
    try:
        # Fetch at most ONE project with a thumbnail (prevents fetching 10×500KB base64 blobs per request)
        projects = (
            await store.collection("projects")
            .find({"username": uname, "visibility": "public", "has_thumbnail": True}, {"thumbnail": 1, "plays": 1})
            .sort("plays", -1)
            .limit(1)
            .to_list(1)
        )
        for p in projects:
            decoded = _decode_thumbnail_data_url(p.get("thumbnail"))
            if decoded:
                data, mime = decoded
                return Response(content=data, media_type=mime, headers={"Cache-Control": "public, max-age=1800"})
    except Exception:
        pass
    return _serve_fallback_og("og-profile.png")


@app.api_route("/", methods=["GET", "HEAD"], include_in_schema=False)
async def frontend_root():
    return frontend_file()


@app.api_route("/{username}/{slug}/edit", methods=["GET", "HEAD"], include_in_schema=False)
async def editor_route(username: str, slug: str, request: Request):
    if _is_play_host_request(request):
        raise HTTPException(404, "Not found on sandbox origin")
    if username.lower() == "api":
        raise HTTPException(404, "API route not found")
    base = _public_base_url()
    return _render_spa_html(
        title=f"{slug} — Studio IDE | Yulya Studio",
        description="Browser-native game creation workspace in Yulya Studio.",
        canonical_url=f"{base}/{username}/{slug}/edit",
        og_image=f"{base}/og-home.png",
        og_image_alt="Yulya Studio IDE",
        robots="noindex, nofollow",
    )


@app.api_route("/robots.txt", methods=["GET", "HEAD"], include_in_schema=False)
async def robots_txt():
    base_url = APP_ORIGIN if APP_ENV == "production" else "https://studio.yulya.me"
    content = f"""# Yulya Studio Search & AI Crawler Directives
User-agent: *
Allow: /
Allow: /arcade
Allow: /templates
Allow: /docs
Allow: /terms
Allow: /privacy
Allow: /og/
Allow: /og-home.png
Allow: /og-arcade.png
Allow: /og-templates.png
Allow: /og-docs.png
Allow: /og-profile.png
Allow: /llms.txt
Allow: /llms-full.txt
Disallow: /api/
Disallow: /__preview/
Disallow: /studio
Disallow: /*/edit
Disallow: /settings
Disallow: /setup-profile
Disallow: /verify-email
Disallow: /reset-password
Disallow: /login
Disallow: /register

# Search & AI Crawlers
User-agent: Googlebot
Allow: /
Disallow: /api/
Disallow: /*/edit
Disallow: /settings

User-agent: Bingbot
Allow: /
Disallow: /api/
Disallow: /*/edit
Disallow: /settings

User-agent: GPTBot
Allow: /
Disallow: /api/
Disallow: /*/edit
Disallow: /settings

User-agent: ChatGPT-User
Allow: /
Disallow: /api/
Disallow: /*/edit

User-agent: OAI-SearchBot
Allow: /
Disallow: /api/
Disallow: /*/edit

User-agent: ClaudeBot
Allow: /
Disallow: /api/
Disallow: /*/edit

User-agent: Claude-SearchBot
Allow: /
Disallow: /api/
Disallow: /*/edit

User-agent: PerplexityBot
Allow: /
Disallow: /api/
Disallow: /*/edit

User-agent: Google-Extended
Allow: /
Disallow: /api/
Disallow: /*/edit

User-agent: Applebot-Extended
Allow: /
Disallow: /api/
Disallow: /*/edit

User-agent: CCBot
Allow: /
Disallow: /api/
Disallow: /*/edit

# Host, Sitemap & LLM Discovery
# LLMs: {base_url}/llms.txt
Host: {base_url}
Sitemap: {base_url}/sitemap.xml
"""
    return Response(content=content, media_type="text/plain; charset=utf-8", headers={"Cache-Control": "public, max-age=3600"})


@app.api_route("/llms.txt", methods=["GET", "HEAD"], include_in_schema=False)
async def llms_txt():
    # Fixed undefined STATIC_DIR NameError -> FRONTEND_DIST (BUG-01)
    p = FRONTEND_DIST / "llms.txt"
    if p.is_file():
        return Response(content=p.read_text(encoding="utf-8"), media_type="text/plain; charset=utf-8", headers={"Cache-Control": "public, max-age=3600"})
    return Response(content=f"# Yulya Studio\n{APP_ORIGIN}", media_type="text/plain; charset=utf-8", headers={"Cache-Control": "public, max-age=3600"})


@app.api_route("/llms-full.txt", methods=["GET", "HEAD"], include_in_schema=False)
async def llms_full_txt():
    # Fixed undefined STATIC_DIR NameError -> FRONTEND_DIST (BUG-01)
    p = FRONTEND_DIST / "llms-full.txt"
    if p.is_file():
        return Response(content=p.read_text(encoding="utf-8"), media_type="text/plain; charset=utf-8", headers={"Cache-Control": "public, max-age=3600"})
    return Response(content=f"# Yulya Studio Documentation\n{APP_ORIGIN}/docs", media_type="text/plain; charset=utf-8", headers={"Cache-Control": "public, max-age=3600"})


def _iso_date(ts: Any) -> str:
    try:
        return datetime.fromtimestamp(int(ts), tz=timezone.utc).strftime("%Y-%m-%d")
    except Exception:
        return datetime.now(timezone.utc).strftime("%Y-%m-%d")


@app.api_route("/sitemap.xml", methods=["GET", "HEAD"], include_in_schema=False)
async def sitemap_xml(request: Request):
    await rate_limit("sitemap-ip", client_ip(request), 30)
    base_url = APP_ORIGIN if APP_ENV == "production" else "https://studio.yulya.me"
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    static_pages = [
        ("/", "daily", "1.0"),
        ("/arcade", "daily", "0.95"),
        ("/templates", "weekly", "0.9"),
        ("/docs", "weekly", "0.85"),
        ("/llms.txt", "weekly", "0.6"),
        ("/llms-full.txt", "weekly", "0.6"),
        ("/terms", "monthly", "0.4"),
        ("/privacy", "monthly", "0.4"),
    ]
    urls = [
        f"  <url>\n    <loc>{xml_escape(base_url + p)}</loc>\n    <lastmod>{today}</lastmod>\n    <changefreq>{freq}</changefreq>\n    <priority>{prio}</priority>\n  </url>"
        for p, freq, prio in static_pages
    ]
    try:
        public_projects = (
            await store.collection("projects")
            .find({"visibility": "public"}, {"username": 1, "slug": 1, "updated_at": 1, "created_at": 1})
            .sort("updated_at", -1)
            .to_list(2000)
        )
        creator_lastmod: dict[str, int] = {}
        for p in public_projects:
            uname = str(p.get("username") or "").strip()
            slug = str(p.get("slug") or "").strip()
            if not uname or not slug:
                continue
            ts = int(p.get("updated_at") or p.get("created_at") or _now())
            if ts > creator_lastmod.get(uname, 0):
                creator_lastmod[uname] = ts
            loc = xml_escape(f"{base_url}/{uname}/{slug}")
            urls.append(
                f"  <url>\n    <loc>{loc}</loc>\n    <lastmod>{_iso_date(ts)}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>0.8</priority>\n  </url>"
            )
        for uname, ts in sorted(creator_lastmod.items()):
            loc = xml_escape(f"{base_url}/@{uname}")
            urls.append(
                f"  <url>\n    <loc>{loc}</loc>\n    <lastmod>{_iso_date(ts)}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>0.7</priority>\n  </url>"
            )
    except Exception:
        pass
    content = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' + "\n".join(urls) + "\n</urlset>"
    return Response(content=content, media_type="application/xml; charset=utf-8", headers={"Cache-Control": "public, max-age=900"})


@app.api_route("/{username}/{slug}", methods=["GET", "HEAD"], include_in_schema=False)
async def named_public_game(username: str, slug: str, request: Request):
    if username.lower() == "api":
        raise HTTPException(404, "API route not found")
    if username.lower() in RESERVED_NAMES:
        return frontend_file(f"{username}/{slug}")
    # On isolated PLAY_ORIGIN (play.yulya.me), serve the sandboxed game HTML directly.
    # On main APP_ORIGIN (studio.yulya.me), serve the safe React Play Wrapper Page with dynamic OG + VideoGame JSON-LD (SEC-01)!
    if _is_play_host_request(request) or not IS_SEPARATE_PLAY_ORIGIN:
        return await public_game_file(username, slug, request, "index.html")
    clean_user = username.lstrip("@").strip().lower()
    clean_slug = slug.strip().lower()
    base = _public_base_url()
    try:
        project = await store.collection("projects").find_one(
            {"username": clean_user, "slug": clean_slug, "visibility": "public"},
            {"title": 1, "description": 1, "genre": 1, "plays": 1, "likes_count": 1, "username": 1, "slug": 1},
        )
    except Exception:
        project = None
    if project:
        g_title = str(project.get("title") or clean_slug)
        g_genre = str(project.get("genre") or "ARCADE").upper()
        g_desc = str(project.get("description") or "").strip() or f"Play {g_title} ({g_genre}) free in your browser on Yulya Arcade."
        g_plays = int(project.get("plays") or 0)
        g_url = f"{base}/{project['username']}/{project['slug']}"
        g_img = f"{base}/og/game/{project['username']}/{project['slug']}.png"
        return _render_spa_html(
            title=f"{g_title} by @{project['username']} — Play Free on Yulya Arcade",
            description=f"{g_desc} · {g_genre} · {g_plays} plays on Yulya Studio.",
            canonical_url=g_url,
            og_image=g_img,
            og_image_alt=f"{g_title} — Playable browser game by @{project['username']}",
            json_ld={
                "@context": "https://schema.org",
                "@type": "VideoGame",
                "name": g_title,
                "description": g_desc,
                "genre": g_genre,
                "url": g_url,
                "image": g_img,
                "applicationCategory": "Game",
                "operatingSystem": "Web Browser",
                "playMode": "SinglePlayer",
                "author": {
                    "@type": "Person",
                    "name": f"@{project['username']}",
                    "url": f"{base}/@{project['username']}",
                },
                "publisher": {"@type": "Organization", "name": "Yulya Studio", "url": base},
                "offers": {"@type": "Offer", "price": "0", "priceCurrency": "USD"},
            },
        )
    return _render_spa_html(
        title="Game Not Found — Yulya Arcade",
        description="This game may be private or no longer published on Yulya Arcade.",
        canonical_url=f"{base}/{clean_user}/{clean_slug}",
        og_image=f"{base}/og-arcade.png",
        og_image_alt="Yulya Community Arcade",
        robots="noindex, nofollow",
    )


@app.api_route("/{username}/{slug}/{file_path:path}", methods=["GET", "HEAD"], include_in_schema=False)
async def named_public_game_file(username: str, slug: str, file_path: str, request: Request):
    if username.lower() == "api":
        raise HTTPException(404, "API route not found")
    if username.lower() in RESERVED_NAMES:
        return frontend_file(f"{username}/{slug}/{file_path}")
    if not file_path.strip("/") and not _is_play_host_request(request) and IS_SEPARATE_PLAY_ORIGIN:
        return await named_public_game(username, slug, request)
    if _is_play_host_request(request) or not IS_SEPARATE_PLAY_ORIGIN:
        return await public_game_file(username, slug, request, file_path)
    # Never execute user JS/SVG/HTML files on studio.yulya.me when play.yulya.me is separate (SEC-01)
    raise HTTPException(404, "Game assets are served exclusively from the sandbox origin")


@app.api_route("/{username}", methods=["GET", "HEAD"], include_in_schema=False)
async def named_profile(username: str):
    if username.lower() == "api":
        raise HTTPException(404, "API route not found")
    if username.lower() in {
        "favicon.ico", "favicon.svg", "robots.txt", "sitemap.xml", "llms.txt", "llms-full.txt",
        "og-home.png", "og-arcade.png", "og-templates.png", "og-docs.png", "og-profile.png",
    }:
        return frontend_file(username)
    if username.lower() in RESERVED_NAMES:
        return frontend_file(username)
    clean_user = username.lstrip("@").strip().lower()
    if USERNAME_RE.fullmatch(clean_user):
        base = _public_base_url()
        try:
            creator = await store.collection("users").find_one(
                {"username": clean_user},
                {"username": 1, "display_name": 1, "bio": 1},
            )
            if creator:
                pub_count = await store.collection("projects").count_documents(
                    {"username": clean_user, "visibility": "public"}
                )
                d_name = str(creator.get("display_name") or clean_user)
                bio = str(creator.get("bio") or "").strip() or f"Indie creator building playable browser games on Yulya Studio."
                p_url = f"{base}/@{clean_user}"
                p_img = f"{base}/og/profile/{clean_user}.png"
                return _render_spa_html(
                    title=f"{d_name} (@{clean_user}) — Creator Profile | Yulya Studio",
                    description=f"{bio} · {pub_count} playable browser {'game' if pub_count == 1 else 'games'} on Yulya Studio.",
                    canonical_url=p_url,
                    og_image=p_img,
                    og_image_alt=f"{d_name} (@{clean_user}) on Yulya Studio",
                    og_type="profile",
                    json_ld={
                        "@context": "https://schema.org",
                        "@type": "ProfilePage",
                        "url": p_url,
                        "mainEntity": {
                            "@type": "Person",
                            "name": d_name,
                            "alternateName": f"@{clean_user}",
                            "description": bio,
                            "url": p_url,
                            "image": p_img,
                        },
                    },
                )
        except Exception:
            pass
    return frontend_file(username)


@app.api_route("/{path:path}", methods=["GET", "HEAD"], include_in_schema=False)
async def frontend_routes(path: str):
    return frontend_file(path)
