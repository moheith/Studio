"""Security, origin isolation, cryptography, proxy-IP rate limiting, and HTML sandboxing helpers."""
from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import html as html_lib
import ipaddress
import json
import logging
import os
import re
import secrets
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlparse

from cryptography.fernet import Fernet, InvalidToken
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi import HTTPException, Request
from google.auth.transport import requests as google_requests
from google.oauth2 import id_token as google_id_token

logger = logging.getLogger("yulya.security")

# Official Cloudflare proxy CIDR ranges (https://www.cloudflare.com/ips-v4 & /ips-v6)
_CLOUDFLARE_NETS: tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...] = tuple(
    ipaddress.ip_network(cidr)
    for cidr in (
        "173.245.48.0/20",
        "103.21.244.0/22",
        "103.22.200.0/22",
        "103.31.4.0/22",
        "141.101.64.0/18",
        "108.162.192.0/18",
        "190.93.240.0/20",
        "188.114.96.0/20",
        "197.234.240.0/22",
        "198.41.128.0/17",
        "162.158.0.0/15",
        "104.16.0.0/13",
        "104.24.0.0/14",
        "172.64.0.0/13",
        "131.0.72.0/22",
        "2400:cb00::/32",
        "2606:4700::/32",
        "2803:f800::/32",
        "2405:b500::/32",
        "2405:8100::/32",
        "2a06:98c0::/29",
        "2c0f:f248::/32",
    )
)


class _TimeoutGoogleRequest(google_requests.Request):
    """Shared google-auth Request transport with cached session and strict socket timeout."""

    def __call__(self, url, method="GET", body=None, headers=None, timeout=10, **kwargs):
        return super().__call__(url, method=method, body=body, headers=headers, timeout=timeout or 10, **kwargs)


_GOOGLE_AUTH_REQUEST = _TimeoutGoogleRequest()

SAFE_SEGMENT_RE = re.compile(r"^[A-Za-z0-9._\- ()+\[\]]+$")

ALLOWED_EXTENSIONS = {
    ".html", ".htm", ".css", ".js", ".mjs", ".cjs", ".json",
    ".ts", ".tsx", ".jsx", ".md", ".glsl", ".vert", ".frag",
    ".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".ico",
    ".mp3", ".wav", ".ogg", ".m4a", ".mp4", ".webm",
    ".woff", ".woff2", ".ttf", ".otf",
    ".txt", ".csv", ".tsv", ".atlas", ".fnt", ".glb", ".gltf", ".obj", ".mtl",
}

TEXT_EXTENSIONS = (
    ".html", ".htm", ".css", ".js", ".mjs", ".cjs", ".json",
    ".ts", ".tsx", ".jsx", ".md", ".glsl", ".vert", ".frag",
    ".svg", ".txt", ".csv", ".tsv", ".atlas", ".fnt", ".obj", ".mtl",
)

BINARY_ASSET_EXTENSIONS = {
    ".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".ico",
    ".mp3", ".wav", ".ogg", ".m4a", ".mp4", ".webm",
    ".woff", ".woff2", ".ttf", ".otf", ".glb", ".gltf",
}


def resolve_play_origin(app_env: str, app_origin: str, raw_play_origin: str) -> str:
    """Resolve isolated sandbox origin for untrusted user games and previews."""
    cleaned = raw_play_origin.strip().rstrip("/")
    if cleaned:
        return cleaned
    parsed_app = urlparse(app_origin)
    host = (parsed_app.hostname or "").lower()
    if app_env not in {"development", "test"}:
        if host == "studio.yulya.me":
            return "https://play.yulya.me"
        if host.startswith("studio."):
            return f"{parsed_app.scheme or 'https'}://play.{host[len('studio.'):]}"
        return app_origin
    # Local development uses 127.0.0.1:8000 (distinct browser origin from localhost:5173/8000)
    return "http://127.0.0.1:8000"


def extract_hostname(url_or_host: str) -> str:
    raw = (url_or_host or "").strip().lower()
    if not raw:
        return ""
    if "://" in raw:
        return (urlparse(raw).hostname or "").lower()
    # Strip optional port from Host header (handles IPv4/hostnames; basic bracket strip for IPv6)
    if raw.startswith("["):
        return raw.split("]", 1)[0].lstrip("[")
    return raw.split(":", 1)[0]


def request_host(request: Request) -> str:
    """Resolve the verified Host header (validated by TrustedHostMiddleware); ignore spoofable X-Forwarded-Host by default."""
    host = (request.headers.get("host") or "").strip()
    if host:
        return extract_hostname(host.split(",", 1)[0].strip())
    if os.getenv("TRUST_FORWARDED_HOST", "").strip().lower() in {"1", "true", "yes"}:
        forwarded = (request.headers.get("x-forwarded-host") or "").strip()
        if forwarded:
            return extract_hostname(forwarded.split(",")[-1].strip())
    return ""


def _valid_ip(candidate: str) -> str | None:
    cleaned = (candidate or "").strip()
    if not cleaned or len(cleaned) > 64:
        return None
    try:
        return str(ipaddress.ip_address(cleaned))
    except ValueError:
        return None


def _is_cloudflare_ip(ip_str: str | None) -> bool:
    if not ip_str:
        return False
    try:
        addr = ipaddress.ip_address(ip_str)
        if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped:
            addr = addr.ipv4_mapped
        return any(addr in net for net in _CLOUDFLARE_NETS)
    except ValueError:
        return False


def client_ip(request: Request) -> str:
    """Extract client IP safely without trusting spoofable X-Forwarded-For or unverified CF headers."""
    xff = (request.headers.get("x-forwarded-for") or "").strip()
    parts = [p.strip() for p in xff.split(",") if p.strip()] if xff else []
    try:
        hops = max(1, min(5, int(os.getenv("TRUSTED_PROXY_HOPS", "1") or "1")))
    except ValueError:
        hops = 1
    direct_peer = _valid_ip(request.client.host if (request.client and request.client.host) else "")
    xff_edge = _valid_ip(parts[-hops] if len(parts) >= hops else (parts[0] if parts else "")) if parts else None

    if os.getenv("TRUST_CLOUDFLARE", "").strip().lower() in {"1", "true", "yes"}:
        # Only trust CF-Connecting-IP when the actual connecting proxy hop (rightmost XFF hop from Render LB, or socket peer if no XFF) is a verified Cloudflare CIDR
        connecting_proxy = _valid_ip(parts[-1]) if parts else direct_peer
        if _is_cloudflare_ip(connecting_proxy):
            cf_ip = _valid_ip(request.headers.get("cf-connecting-ip") or "")
            if cf_ip:
                return cf_ip

    if xff_edge:
        return xff_edge
    if direct_peer:
        return direct_peer
    return "unknown"


def allowed_trusted_hosts(
    app_origin: str,
    api_origin: str,
    play_origin: str,
    app_env: str = "production",
) -> list[str]:
    hosts: set[str] = set()
    if app_env in {"development", "test"}:
        hosts.update({"localhost", "127.0.0.1", "testserver", "*.onrender.com"})
    render_host = extract_hostname(os.getenv("RENDER_EXTERNAL_HOSTNAME", ""))
    if render_host:
        hosts.add(render_host)
    for origin in (app_origin, api_origin, play_origin):
        h = extract_hostname(origin)
        if h:
            hosts.add(h)
    extra = os.getenv("ALLOWED_HOSTS", "")
    for item in extra.split(","):
        h = extract_hostname(item)
        if h:
            hosts.add(h)
    return sorted(hosts)


def safe_relative_path(path: str) -> str:
    """Strictly validate and normalize a project-relative file path."""
    if not path or len(path) > 240 or "\0" in path:
        raise HTTPException(400, "Invalid file path")
    raw = path.replace("\\", "/").strip("/")
    if not raw:
        raw = "index.html"
    segments: list[str] = []
    for seg in raw.split("/"):
        if not seg or seg == ".":
            continue
        if seg == "..":
            raise HTTPException(400, "Invalid project-relative path")
        segments.append(seg)
    if not segments:
        segments = ["index.html"]
    for seg in segments:
        if len(seg) > 120:
            raise HTTPException(400, "Path segment is too long")
        if seg.startswith(".") and seg != ".keep.json":
            raise HTTPException(400, "Hidden dotfiles are not allowed")
        if not SAFE_SEGMENT_RE.fullmatch(seg):
            raise HTTPException(400, "File path contains unsupported characters")
    ext = Path(segments[-1]).suffix.lower()
    if ext not in ALLOWED_EXTENSIONS:
        raise HTTPException(415, f"Unsupported browser asset type: '{ext}'")
    return "/".join(segments)


def app_security_headers(app_origin: str, play_origin: str, is_https: bool) -> dict[str, str]:
    """Defense-in-depth security headers for the main Studio origin (never hosts untrusted user HTML)."""
    frame_sources = ["'self'", "https://accounts.google.com"]
    if play_origin and play_origin not in frame_sources:
        frame_sources.append(play_origin)
    connect_sources = [
        "'self'",
        "data:",
        "blob:",
        "https://accounts.google.com",
        "https://cdn.jsdelivr.net",
        "https://cdnjs.cloudflare.com",
        "https://esm.sh",
        "https://unpkg.com",
        "https://cdn.tailwindcss.com",
        "https://fonts.googleapis.com",
        "https://fonts.gstatic.com",
    ]
    if play_origin and play_origin not in connect_sources:
        connect_sources.append(play_origin)
    csp = (
        "default-src 'self'; "
        "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob: "
        "https://accounts.google.com https://cdn.jsdelivr.net https://unpkg.com https://esm.sh "
        "https://cdn.tailwindcss.com https://cdnjs.cloudflare.com https://cdn.skypack.dev "
        "https://threejs.org https://cdn.babylonjs.com https://ga.jspm.io https://cdn.p5js.org https://code.jquery.com; "
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://accounts.google.com https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://unpkg.com; "
        "img-src 'self' data: blob: https:; "
        "media-src 'self' data: blob: https:; "
        "font-src 'self' data: https://fonts.gstatic.com https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://unpkg.com; "
        f"connect-src {' '.join(connect_sources)}; "
        "worker-src 'self' blob: https://cdn.jsdelivr.net; "
        f"frame-src {' '.join(frame_sources)}; "
        "object-src 'none'; "
        "base-uri 'self'; "
        "form-action 'self'; "
        "frame-ancestors 'none';"
    )
    headers = {
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "strict-origin-when-cross-origin",
        "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
        "Content-Security-Policy": csp,
    }
    if is_https:
        headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains"
    return headers


def game_security_headers(app_origin: str, rel_path: str, is_https: bool, embeddable: bool = False) -> dict[str, str]:
    """Hardened headers for untrusted user HTML/JS/SVG served from the isolated play origin."""
    ancestors = "*" if embeddable else (f"'self' {app_origin}".strip() if app_origin else "'self'")
    is_svg = rel_path.lower().endswith(".svg")
    if is_svg:
        # Neutralize inline scripts when an SVG asset is opened directly in a browser tab
        csp = (
            "default-src 'none'; "
            "style-src 'unsafe-inline'; "
            "img-src 'self' data:; "
            "sandbox; "
            f"frame-ancestors {ancestors};"
        )
    else:
        csp = (
            "default-src 'self'; "
            "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob: "
            "https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://unpkg.com "
            "https://cdn.skypack.dev https://esm.sh https://threejs.org https://cdn.tailwindcss.com "
            "https://cdn.babylonjs.com https://ga.jspm.io https://cdn.p5js.org https://code.jquery.com; "
            "style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://fonts.googleapis.com https://unpkg.com; "
            "img-src 'self' data: blob: https:; "
            "media-src 'self' data: blob: https:; "
            "font-src 'self' data: https://fonts.gstatic.com https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://unpkg.com; "
            "connect-src 'self' data: blob: https:; "
            "worker-src 'self' blob:; "
            "object-src 'none'; "
            "form-action 'none'; "
            "base-uri 'self'; "
            f"frame-ancestors {ancestors};"
        )
    headers = {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
        "Content-Security-Policy": csp,
    }
    # Allow opaque srcDoc previews (esbuild-wasm React/TSX) to fetch static non-HTML assets from play origin (zero cookies)
    if not rel_path.lower().endswith((".html", ".htm")):
        headers["Access-Control-Allow-Origin"] = "*"
    if is_https:
        headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains"
    return headers


class KeyCipher:
    """Versioned AES-256-GCM key cipher with AAD binding + seamless legacy Fernet fallback & key rotation."""

    def __init__(self, primary_secret: str, previous_secret: str = "") -> None:
        self.primary_secret = primary_secret
        self.previous_secret = previous_secret

    @staticmethod
    def _aes_key(secret: str) -> bytes:
        return hashlib.sha256(secret.encode("utf-8")).digest()

    @staticmethod
    def _fernet(secret: str) -> Fernet:
        if len(secret) == 44:
            try:
                return Fernet(secret.encode("utf-8"))
            except Exception:
                pass
        raw = base64.urlsafe_b64encode(hashlib.sha256(secret.encode("utf-8")).digest())
        return Fernet(raw)

    def encrypt(self, plaintext: str, user_id: str, provider: str = "") -> str:
        if not self.primary_secret:
            raise HTTPException(503, "API key encryption is not configured")
        try:
            aesgcm = AESGCM(self._aes_key(self.primary_secret))
            nonce = secrets.token_bytes(12)
            clean_prov = (provider or "").strip().lower()
            if clean_prov:
                aad = f"yulya-key-v3:{user_id}:{clean_prov}".encode("utf-8")
                ct = aesgcm.encrypt(nonce, plaintext.encode("utf-8"), aad)
                token = base64.urlsafe_b64encode(nonce + ct).decode("ascii")
                return f"v3:{token}"
            aad = f"yulya-key-v2:{user_id}".encode("utf-8")
            ct = aesgcm.encrypt(nonce, plaintext.encode("utf-8"), aad)
            token = base64.urlsafe_b64encode(nonce + ct).decode("ascii")
            return f"v2:{token}"
        except Exception:
            raise HTTPException(503, "API key encryption configuration is invalid")

    def decrypt(self, ciphertext: str, user_id: str, provider: str = "") -> str:
        if not self.primary_secret:
            raise HTTPException(503, "API key encryption is not configured")
        secrets_to_try = [s for s in (self.primary_secret, self.previous_secret) if s]
        if ciphertext.startswith("v3:"):
            encoded = ciphertext[3:]
            clean_prov = (provider or "").strip().lower()
            if not clean_prov:
                raise InvalidToken("Provider context required to decrypt v3 key")
            try:
                blob = base64.urlsafe_b64decode(encoded.encode("ascii"))
                nonce, ct = blob[:12], blob[12:]
                aad = f"yulya-key-v3:{user_id}:{clean_prov}".encode("utf-8")
            except Exception as exc:
                raise InvalidToken("Malformed v3 ciphertext") from exc
            for secret in secrets_to_try:
                try:
                    return AESGCM(self._aes_key(secret)).decrypt(nonce, ct, aad).decode("utf-8")
                except Exception:
                    continue
            raise InvalidToken("Could not decrypt v3 key")
        if ciphertext.startswith("v2:"):
            encoded = ciphertext[3:]
            try:
                blob = base64.urlsafe_b64decode(encoded.encode("ascii"))
                nonce, ct = blob[:12], blob[12:]
                aad = f"yulya-key-v2:{user_id}".encode("utf-8")
            except Exception as exc:
                raise InvalidToken("Malformed v2 ciphertext") from exc
            for secret in secrets_to_try:
                try:
                    return AESGCM(self._aes_key(secret)).decrypt(nonce, ct, aad).decode("utf-8")
                except Exception:
                    continue
            raise InvalidToken("Could not decrypt v2 key")
        # Legacy Fernet ciphertext support (zero-downtime migration for existing users)
        for secret in secrets_to_try:
            try:
                return self._fernet(secret).decrypt(ciphertext.encode("utf-8")).decode("utf-8")
            except Exception:
                continue
        raise InvalidToken("Could not decrypt stored API key")


async def verify_google_credential_local(credential: str, client_id: str) -> dict[str, Any]:
    """Verify Google Sign-In ID token locally using Google's official JWKS keys (google-auth)."""
    token = (credential or "").strip()
    if not token or len(token) > 4096 or token.count(".") != 2:
        raise HTTPException(401, "Invalid Google credential format")

    def _verify() -> dict[str, Any]:
        return google_id_token.verify_oauth2_token(token, _GOOGLE_AUTH_REQUEST, audience=client_id)

    try:
        payload = await asyncio.to_thread(_verify)
    except ValueError as exc:
        logger.warning("Google JWT verification rejected: %s", exc)
        raise HTTPException(401, "Invalid or expired Google token") from None
    except Exception as exc:
        logger.warning("Google JWT verification error: %s", exc)
        raise HTTPException(401, "Could not verify Google account") from None

    if payload.get("iss") not in {"accounts.google.com", "https://accounts.google.com"}:
        raise HTTPException(401, "Invalid Google token issuer")
    if payload.get("aud") != client_id:
        raise HTTPException(401, "Google token audience mismatch")
    if payload.get("email_verified") is not True:
        raise HTTPException(401, "Google account email is not verified")
    return payload


def build_sandbox_bridge_html(
    project: dict[str, Any],
    raw_html: str,
    base_href: str,
    app_origin: str,
    project_files: list[dict[str, Any]],
) -> str:
    """Inject strictly origin-bound runtime bridge, escaped SEO metadata, and deferred auto-scripts."""
    target_origin_js = json.dumps(app_origin or "")
    # Modern screenshot library + strictly origin-verified postMessage bridge
    bridge = (
        '<script src="https://cdn.jsdelivr.net/npm/modern-screenshot@4.7.0/dist/index.js" defer></script>\n'
        "<script>\n"
        "(function() {\n"
        f"  var TARGET_ORIGIN = {target_origin_js};\n"
        "  function postToHost(payload) {\n"
        "    if (!TARGET_ORIGIN || window.parent === window) return;\n"
        "    try { window.parent.postMessage(payload, TARGET_ORIGIN); } catch (e) {}\n"
        "  }\n"
        "  window.YulyaSDK = {\n"
        "    submitScore: function(score, meta) {\n"
        "      var n = Number(score);\n"
        "      if (!isFinite(n)) return;\n"
        "      var normMeta = typeof meta === 'string' ? { player_name: meta.slice(0, 24) } : (meta && typeof meta === 'object' ? meta : {});\n"
        "      postToHost({ type: 'yulya:submit-score', score: n, meta: normMeta });\n"
        "    }\n"
        "  };\n"
        "  try {\n"
        "    var _origGetContext = HTMLCanvasElement.prototype.getContext;\n"
        "    HTMLCanvasElement.prototype.getContext = function(type, attribs) {\n"
        "      if (type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl') {\n"
        "        attribs = Object.assign({}, attribs, { preserveDrawingBuffer: true });\n"
        "      }\n"
        "      return _origGetContext.call(this, type, attribs);\n"
        "    };\n"
        "  } catch(glErr) {}\n"
        "  var recentLogs = [];\n"
        "  function pushLog(level, msg) {\n"
        "    recentLogs.push({ level: level, message: String(msg).slice(0, 600), ts: Date.now() });\n"
        "    if (recentLogs.length > 40) recentLogs.shift();\n"
        "  }\n"
        "  window.addEventListener('error', function(e) {\n"
        "    var loc = e.filename ? ' (' + e.filename.split('/').pop() + ':' + e.lineno + ':' + e.colno + ')' : '';\n"
        "    var msg = (e.message || 'Script error') + loc;\n"
        "    pushLog('error', msg);\n"
        "    postToHost({ type: 'yulya:game-error', message: msg, filename: e.filename || '', lineno: e.lineno || 0, colno: e.colno || 0 });\n"
        "  });\n"
        "  window.addEventListener('unhandledrejection', function(e) {\n"
        "    var reason = e.reason && (e.reason.message || e.reason.stack || e.reason) || 'unknown error';\n"
        "    var msg = 'Unhandled Promise Rejection: ' + reason;\n"
        "    pushLog('error', msg);\n"
        "    postToHost({ type: 'yulya:game-error', message: msg, filename: '', lineno: 0 });\n"
        "  });\n"
        "  try {\n"
        "    var _fmt = function(args) {\n"
        "      return Array.prototype.slice.call(args).map(function(a) {\n"
        "        if (typeof a === 'object' && a !== null) { try { return JSON.stringify(a); } catch(_) { return String(a); } }\n"
        "        return String(a);\n"
        "      }).join(' ');\n"
        "    };\n"
        "    var _origLog = console.log;\n"
        "    console.log = function() { _origLog.apply(console, arguments); var m = _fmt(arguments); pushLog('log', m); postToHost({ type: 'yulya:game-log', level: 'log', message: m }); };\n"
        "    var _origWarn = console.warn;\n"
        "    console.warn = function() { _origWarn.apply(console, arguments); var m = _fmt(arguments); pushLog('warn', m); postToHost({ type: 'yulya:game-log', level: 'warn', message: m }); };\n"
        "    var _origErr = console.error;\n"
        "    console.error = function() { _origErr.apply(console, arguments); var m = _fmt(arguments); pushLog('error', m); postToHost({ type: 'yulya:game-log', level: 'error', message: m }); };\n"
        "  } catch(e) {}\n"
        "  var activeKeys = {}; var activeTimers = [];\n"
        "  function releaseAllKeys() {\n"
        "    var relTarget = (document.activeElement && document.activeElement.isConnected && document.activeElement !== document.body) ? document.activeElement : (document.querySelector('canvas') || document.body || window);\n"
        "    for (var k in activeKeys) {\n"
        "      if (activeKeys[k]) {\n"
        "        try {\n"
        "          var evt = new KeyboardEvent('keyup', { key: k, code: activeKeys[k], bubbles: true, cancelable: true, composed: true });\n"
        "          relTarget.dispatchEvent(evt);\n"
        "        } catch(e) {}\n"
        "      }\n"
        "    }\n"
        "    activeKeys = {}; activeTimers.forEach(clearTimeout); activeTimers = [];\n"
        "  }\n"
        "  window.addEventListener('blur', releaseAllKeys);\n"
        "  document.addEventListener('visibilitychange', function() { if (document.hidden) releaseAllKeys(); });\n"
        "  function resolveKeyCode(key) {\n"
        "    if (!key) return { key: ' ', code: 'Space', keyCode: 32 };\n"
        "    var k = String(key); var lk = k.toLowerCase();\n"
        "    if (lk === ' ' || lk === 'space') return { key: ' ', code: 'Space', keyCode: 32 };\n"
        "    if (lk === 'enter') return { key: 'Enter', code: 'Enter', keyCode: 13 };\n"
        "    if (lk === 'escape' || lk === 'esc') return { key: 'Escape', code: 'Escape', keyCode: 27 };\n"
        "    if (lk === 'shift') return { key: 'Shift', code: 'ShiftLeft', keyCode: 16 };\n"
        "    if (lk === 'control' || lk === 'ctrl') return { key: 'Control', code: 'ControlLeft', keyCode: 17 };\n"
        "    if (lk === 'arrowup' || lk === 'up') return { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 };\n"
        "    if (lk === 'arrowdown' || lk === 'down') return { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 };\n"
        "    if (lk === 'arrowleft' || lk === 'left') return { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 };\n"
        "    if (lk === 'arrowright' || lk === 'right') return { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 };\n"
        "    if (k.length === 1 && /[a-zA-Z]/.test(k)) return { key: k, code: 'Key' + k.toUpperCase(), keyCode: k.toUpperCase().charCodeAt(0) };\n"
        "    if (k.length === 1 && /[0-9]/.test(k)) return { key: k, code: 'Digit' + k, keyCode: k.charCodeAt(0) };\n"
        "    return { key: k, code: k, keyCode: 0 };\n"
        "  }\n"
        "  function collectInteractiveDom() {\n"
        "    var items = [];\n"
        "    try {\n"
        "      var nodes = document.querySelectorAll('button, a, input, select, canvas, [role=\"button\"]');\n"
        "      for (var i = 0; i < nodes.length && items.length < 30; i++) {\n"
        "        var el = nodes[i]; var r = el.getBoundingClientRect();\n"
        "        if (r.width < 4 || r.height < 4) continue;\n"
        "        var sel = el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\\s+/).slice(0,2).join('.') : '');\n"
        "        items.push({ tag: el.tagName.toLowerCase(), selector: sel, text: (el.innerText || el.value || '').trim().slice(0, 60), x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2), w: Math.round(r.width), h: Math.round(r.height) });\n"
        "      }\n"
        "    } catch(e) {}\n"
        "    return items;\n"
        "  }\n"
        "  var pickerActive = false; var pickerBox = null;\n"
        "  function ensurePickerBox() {\n"
        "    if (pickerBox) return pickerBox;\n"
        "    pickerBox = document.createElement('div');\n"
        "    pickerBox.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #8b5cf6;background:rgba(139,92,246,0.16);border-radius:4px;display:none;transition:all 60ms ease;';\n"
        "    document.documentElement.appendChild(pickerBox);\n"
        "    return pickerBox;\n"
        "  }\n"
        "  function describeEl(el) {\n"
        "    var cs = window.getComputedStyle(el);\n"
        "    var sel = el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.className && typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\\s+/).slice(0,3).join('.') : '');\n"
        "    return { selector: sel, tag: el.tagName.toLowerCase(), text: (el.innerText || '').trim().slice(0, 120), styles: { color: cs.color, background: cs.backgroundColor, fontSize: cs.fontSize, display: cs.display, padding: cs.padding } };\n"
        "  }\n"
        "  document.addEventListener('mousemove', function(ev) {\n"
        "    if (!pickerActive) return;\n"
        "    var el = document.elementFromPoint(ev.clientX, ev.clientY);\n"
        "    if (!el || el === pickerBox) return;\n"
        "    var r = el.getBoundingClientRect(); var box = ensurePickerBox();\n"
        "    box.style.display = 'block'; box.style.left = r.left + 'px'; box.style.top = r.top + 'px'; box.style.width = r.width + 'px'; box.style.height = r.height + 'px';\n"
        "  }, true);\n"
        "  document.addEventListener('click', function(ev) {\n"
        "    if (!pickerActive) return;\n"
        "    ev.preventDefault(); ev.stopPropagation();\n"
        "    var el = document.elementFromPoint(ev.clientX, ev.clientY);\n"
        "    pickerActive = false;\n"
        "    if (pickerBox) pickerBox.style.display = 'none';\n"
        "    if (el) postToHost({ type: 'yulya:element-picked', element: describeEl(el) });\n"
        "  }, true);\n"
        "  var perfRunning = false; var perfFrames = 0; var perfLast = performance.now();\n"
        "  function perfTick(now) {\n"
        "    if (!perfRunning) return;\n"
        "    perfFrames++;\n"
        "    if (now - perfLast >= 1000) {\n"
        "      var fps = Math.round((perfFrames * 1000) / (now - perfLast));\n"
        "      var memMb = (performance.memory && performance.memory.usedJSHeapSize) ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null;\n"
        "      postToHost({ type: 'yulya:perf-stats', fps: fps, memMb: memMb, domNodes: document.getElementsByTagName('*').length });\n"
        "      perfFrames = 0; perfLast = now;\n"
        "    }\n"
        "    requestAnimationFrame(perfTick);\n"
        "  }\n"
        "  function notifyReady() {\n"
        "    try {\n"
        "      var cCount = document.querySelectorAll('canvas').length;\n"
        "      postToHost({ type: 'yulya:bridge-ready', title: document.title || '', width: window.innerWidth, height: window.innerHeight, hasCanvas: cCount > 0, domNodes: document.getElementsByTagName('*').length });\n"
        "    } catch(e) {}\n"
        "  }\n"
        "  if (document.readyState === 'loading') { document.addEventListener('DOMContentLoaded', notifyReady); }\n"
        "  else { setTimeout(notifyReady, 0); }\n"
        "  window.addEventListener('load', notifyReady);\n"
        "  window.addEventListener('message', function(e) {\n"
        "    if (!TARGET_ORIGIN || e.origin !== TARGET_ORIGIN) return;\n"
        "    if (!e.data || typeof e.data !== 'object') return;\n"
        "    if (e.data.type === 'yulya:release-all-keys') { releaseAllKeys(); return; }\n"
        "    if (e.data.type === 'yulya:set-picker') {\n"
        "      pickerActive = !!e.data.active;\n"
        "      if (!pickerActive && pickerBox) pickerBox.style.display = 'none';\n"
        "      return;\n"
        "    }\n"
        "    if (e.data.type === 'yulya:set-perf') {\n"
        "      var want = !!e.data.active;\n"
        "      if (want && !perfRunning) { perfRunning = true; perfFrames = 0; perfLast = performance.now(); requestAnimationFrame(perfTick); }\n"
        "      else if (!want) { perfRunning = false; }\n"
        "      return;\n"
        "    }\n"
        "    if (e.data.type === 'yulya:get-state') {\n"
        "      var stId = e.data.reqId;\n"
        "      var canvases = Array.prototype.slice.call(document.querySelectorAll('canvas')).map(function(c) { return { id: c.id || '', width: c.width, height: c.height, clientW: c.clientWidth, clientH: c.clientHeight }; });\n"
        "      var bodyTxt = (document.body && document.body.innerText ? document.body.innerText.trim().slice(0, 1200) : '');\n"
        "      postToHost({ type: 'yulya:state-snapshot', reqId: stId, title: document.title || '', width: window.innerWidth, height: window.innerHeight, canvases: canvases, domElements: collectInteractiveDom(), consoleLogs: recentLogs.slice(-30), consoleErrors: recentLogs.filter(function(l) { return l.level === 'error' || l.level === 'warn'; }).slice(-15), textSnippet: bodyTxt });\n"
        "      return;\n"
        "    }\n"
        "    if (e.data.type === 'yulya:eval-code') {\n"
        "      var evalId = e.data.evalId;\n"
        "      function fmtVal(v) { if (v === undefined) return 'undefined'; try { return typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v); } catch(fe) { return String(v); } }\n"
        "      try {\n"
        "        var rawCode = String(e.data.code || '');\n"
        "        var res;\n"
        "        if (/\\bawait\\b/.test(rawCode)) {\n"
        "          var asyncFn;\n"
        "          try { asyncFn = new Function('return (async function(){ return (' + rawCode + '); })()'); }\n"
        "          catch (_) { asyncFn = new Function('return (async function(){ ' + rawCode + ' })()'); }\n"
        "          res = asyncFn();\n"
        "        } else {\n"
        "          res = (0, eval)(rawCode);\n"
        "        }\n"
        "        if (res && typeof res.then === 'function') {\n"
        "          res.then(function(val) { postToHost({ type: 'yulya:eval-result', evalId: evalId, ok: true, output: fmtVal(val) }); })\n"
        "             .catch(function(err) { postToHost({ type: 'yulya:eval-result', evalId: evalId, ok: false, output: String(err && err.message || err) }); });\n"
        "        } else {\n"
        "          postToHost({ type: 'yulya:eval-result', evalId: evalId, ok: true, output: fmtVal(res) });\n"
        "        }\n"
        "      } catch (evalErr) {\n"
        "        postToHost({ type: 'yulya:eval-result', evalId: evalId, ok: false, output: String(evalErr && evalErr.message || evalErr) });\n"
        "      }\n"
        "      return;\n"
        "    }\n"
        "    if (e.data.type === 'yulya:simulate-input') {\n"
        "      var d = e.data; var kind = d.inputKind || 'keydown';\n"
        "      if (kind === 'keydown' || kind === 'keyup' || kind === 'keypress') {\n"
        "        var mapped = resolveKeyCode(d.key);\n"
        "        var evt = new KeyboardEvent(kind, { key: mapped.key, code: mapped.code, keyCode: mapped.keyCode, which: mapped.keyCode, bubbles: true, cancelable: true, composed: true });\n"
        "        var kTarget = (document.activeElement && document.activeElement.isConnected && document.activeElement !== document.body) ? document.activeElement : (document.querySelector('canvas') || document.body || window);\n"
        "        try { kTarget.dispatchEvent(evt); } catch(ke) { try { window.dispatchEvent(evt); } catch(_) {} }\n"
        "        if (kind === 'keydown') {\n"
        "          activeKeys[mapped.key] = mapped.code;\n"
        "          if (d.duration_ms && d.duration_ms > 0) {\n"
        "            var tid = setTimeout(function() {\n"
        "              delete activeKeys[mapped.key];\n"
        "              var upEvt = new KeyboardEvent('keyup', { key: mapped.key, code: mapped.code, keyCode: mapped.keyCode, which: mapped.keyCode, bubbles: true, cancelable: true, composed: true });\n"
        "              var upTarget = (kTarget && kTarget.isConnected) ? kTarget : (document.body || window);\n"
        "              try { upTarget.dispatchEvent(upEvt); } catch(ke2) { try { window.dispatchEvent(upEvt); } catch(_) {} }\n"
        "              postToHost({ type: 'yulya:input-held-released', key: mapped.key });\n"
        "            }, d.duration_ms);\n"
        "            activeTimers.push(tid);\n"
        "          }\n"
        "        } else if (kind === 'keyup') { delete activeKeys[mapped.key]; }\n"
        "      } else if (kind === 'type') {\n"
        "        var inp = null;\n"
        "        if (d.selector) { try { inp = document.querySelector(d.selector); } catch(err) {} }\n"
        "        if (!inp) inp = document.activeElement;\n"
        "        if (inp && (inp.tagName === 'INPUT' || inp.tagName === 'TEXTAREA' || inp.isContentEditable)) {\n"
        "          try {\n"
        "            inp.focus();\n"
        "            var valStr = String(d.text || '');\n"
        "            if (inp.isContentEditable) { inp.textContent = valStr; }\n"
        "            else {\n"
        "              var proto = inp.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;\n"
        "              var setter = Object.getOwnPropertyDescriptor(proto, 'value');\n"
        "              if (setter && setter.set) setter.set.call(inp, valStr); else inp.value = valStr;\n"
        "            }\n"
        "            inp.dispatchEvent(new Event('input', { bubbles: true }));\n"
        "            inp.dispatchEvent(new Event('change', { bubbles: true }));\n"
        "          } catch(te) {}\n"
        "        }\n"
        "      } else if (kind === 'scroll') {\n"
        "        var sx = Number(d.deltaX || 0); var sy = Number(d.deltaY || 240);\n"
        "        var scEl = null;\n"
        "        if (d.selector) { try { scEl = document.querySelector(d.selector); } catch(err) {} }\n"
        "        scEl = scEl || document.elementFromPoint(d.x || window.innerWidth/2, d.y || window.innerHeight/2) || document.body;\n"
        "        try { scEl.dispatchEvent(new WheelEvent('wheel', { deltaX: sx, deltaY: sy, clientX: d.x || window.innerWidth/2, clientY: d.y || window.innerHeight/2, bubbles: true, cancelable: true })); } catch(we) {}\n"
        "        try { window.scrollBy(sx, sy); } catch(se) {}\n"
        "      } else if (kind === 'drag') {\n"
        "        var x1 = Number(d.x || 100); var y1 = Number(d.y || 100); var x2 = Number(d.toX || 300); var y2 = Number(d.toY || 100);\n"
        "        var steps = Math.max(4, Math.min(20, Number(d.steps || 10)));\n"
        "        var dTarget = null;\n"
        "        if (d.selector) { try { dTarget = document.querySelector(d.selector); } catch(err) {} }\n"
        "        dTarget = dTarget || document.elementFromPoint(x1, y1) || document.querySelector('canvas') || document.body;\n"
        "        try { dTarget.dispatchEvent(new PointerEvent('pointerdown', { clientX: x1, clientY: y1, button: 0, buttons: 1, bubbles: true, cancelable: true })); } catch(pe) {}\n"
        "        try { dTarget.dispatchEvent(new MouseEvent('mousedown', { clientX: x1, clientY: y1, button: 0, buttons: 1, bubbles: true, cancelable: true })); } catch(me) {}\n"
        "        for (var si = 1; si <= steps; si++) {\n"
        "          (function(stepIdx) {\n"
        "            var mx = x1 + ((x2 - x1) * stepIdx) / steps; var my = y1 + ((y2 - y1) * stepIdx) / steps;\n"
        "            var dragTid = setTimeout(function() {\n"
        "              try { dTarget.dispatchEvent(new PointerEvent('pointermove', { clientX: mx, clientY: my, buttons: 1, bubbles: true })); } catch(pe2) {}\n"
        "              try { dTarget.dispatchEvent(new MouseEvent('mousemove', { clientX: mx, clientY: my, buttons: 1, bubbles: true })); } catch(me2) {}\n"
        "              if (stepIdx === steps) {\n"
        "                try { dTarget.dispatchEvent(new PointerEvent('pointerup', { clientX: x2, clientY: y2, button: 0, bubbles: true })); } catch(pe3) {}\n"
        "                try { dTarget.dispatchEvent(new MouseEvent('mouseup', { clientX: x2, clientY: y2, button: 0, bubbles: true })); } catch(me3) {}\n"
        "              }\n"
        "            }, stepIdx * 18);\n"
        "            activeTimers.push(dragTid);\n"
        "          })(si);\n"
        "        }\n"
        "      } else if (kind === 'mousemove' || kind === 'mousedown' || kind === 'mouseup' || kind === 'click' || kind === 'dblclick' || kind === 'contextmenu') {\n"
        "        var x = typeof d.x === 'number' ? d.x : (window.innerWidth / 2);\n"
        "        var y = typeof d.y === 'number' ? d.y : (window.innerHeight / 2);\n"
        "        var target = null;\n"
        "        if (d.selector) { try { target = document.querySelector(d.selector); } catch(err) {} }\n"
        "        if (!target && d.text) {\n"
        "          var needle = String(d.text).toLowerCase().trim();\n"
        "          function findBestByText(selectorList, pickDeepest) {\n"
        "            var nodes = document.querySelectorAll(selectorList);\n"
        "            var exactBest = null; var subBest = null; var bestArea = Infinity;\n"
        "            for (var ci = 0; ci < nodes.length; ci++) {\n"
        "              var elC = nodes[ci];\n"
        "              var rc = elC.getBoundingClientRect();\n"
        "              if (rc.width < 2 || rc.height < 2) continue;\n"
        "              var txt = (elC.innerText || elC.value || elC.textContent || '').toLowerCase().trim();\n"
        "              var area = rc.width * rc.height;\n"
        "              if (txt === needle) {\n"
        "                if (!pickDeepest) return elC;\n"
        "                if (!exactBest || area <= bestArea) { exactBest = elC; bestArea = area; }\n"
        "              } else if (needle.length >= 2 && txt.indexOf(needle) !== -1) {\n"
        "                if (!pickDeepest && !subBest) { subBest = elC; }\n"
        "                else if (pickDeepest && (!subBest || area <= bestArea)) { subBest = elC; bestArea = area; }\n"
        "              }\n"
        "            }\n"
        "            return exactBest || subBest;\n"
        "          }\n"
        "          target = findBestByText('button, a, input, select, [role=\"button\"]', false) || findBestByText('h1, h2, h3, h4, span, p, div', true);\n"
        "        }\n"
        "        if (target && typeof target.closest === 'function') {\n"
        "          var btnAncestor = target.closest('button, a, input, [role=\"button\"]');\n"
        "          if (btnAncestor) target = btnAncestor;\n"
        "        }\n"
        "        if (target) {\n"
        "          var rect = target.getBoundingClientRect();\n"
        "          x = rect.left + (rect.width / 2); y = rect.top + (rect.height / 2);\n"
        "          postToHost({ type: 'yulya:target-located', x: x, y: y, label: d.label || d.text || d.selector || 'Button' });\n"
        "        } else { target = document.elementFromPoint(x, y) || document.body; }\n"
        "        var button = d.button || 0;\n"
        "        if (kind === 'mousedown' || kind === 'mouseup' || kind === 'mousemove') {\n"
        "          try { target.dispatchEvent(new PointerEvent(kind === 'mousedown' ? 'pointerdown' : (kind === 'mouseup' ? 'pointerup' : 'pointermove'), { clientX: x, clientY: y, button: button, buttons: kind === 'mousedown' ? 1 : 0, bubbles: true, cancelable: true, view: window })); } catch(pe) {}\n"
        "          try { target.dispatchEvent(new MouseEvent(kind, { clientX: x, clientY: y, button: button, buttons: kind === 'mousedown' ? 1 : 0, bubbles: true, cancelable: true, view: window })); } catch(me) {}\n"
        "        } else if (kind === 'click') {\n"
        "          if (typeof target.focus === 'function') { try { target.focus(); } catch(fe) {} }\n"
        "          var isNativeInteractive = target.tagName && target.tagName !== 'CANVAS' && typeof target.click === 'function';\n"
        "          if (isNativeInteractive) {\n"
        "            try { target.click(); } catch(ce) { try { target.dispatchEvent(new MouseEvent('click', { clientX: x, clientY: y, button: button, bubbles: true, cancelable: true, view: window })); } catch(_) {} }\n"
        "          } else {\n"
        "            try { target.dispatchEvent(new MouseEvent('click', { clientX: x, clientY: y, button: button, bubbles: true, cancelable: true, view: window })); } catch(me) {}\n"
        "          }\n"
        "        } else {\n"
        "          try { target.dispatchEvent(new MouseEvent(kind, { clientX: x, clientY: y, button: button, bubbles: true, cancelable: true, view: window })); } catch(me) {}\n"
        "        }\n"
        "      } else if (kind === 'touchstart' || kind === 'touchmove' || kind === 'touchend') {\n"
        "        var tx = typeof d.x === 'number' ? d.x : (window.innerWidth / 2);\n"
        "        var ty = typeof d.y === 'number' ? d.y : (window.innerHeight / 2);\n"
        "        var tTarget = document.elementFromPoint(tx, ty) || document.body;\n"
        "        try {\n"
        "          var touch = new Touch({ identifier: Date.now(), target: tTarget, clientX: tx, clientY: ty, pageX: tx, pageY: ty, screenX: tx, screenY: ty });\n"
        "          tTarget.dispatchEvent(new TouchEvent(kind, { touches: kind === 'touchend' ? [] : [touch], targetTouches: kind === 'touchend' ? [] : [touch], changedTouches: [touch], bubbles: true, cancelable: true }));\n"
        "        } catch(terr) {\n"
        "          var fallbackKind = kind === 'touchstart' ? 'mousedown' : (kind === 'touchend' ? 'mouseup' : 'mousemove');\n"
        "          tTarget.dispatchEvent(new MouseEvent(fallbackKind, { clientX: tx, clientY: ty, bubbles: true, cancelable: true }));\n"
        "        }\n"
        "      }\n"
        "    } else if (e.data.type === 'yulya:capture-screen') {\n"
        "      var reqId = e.data.reqId;\n"
        "      var domItems = collectInteractiveDom();\n"
        "      var errors = recentLogs.filter(function(l) { return l.level === 'error' || l.level === 'warn'; }).slice(-15);\n"
        "      var settled = false;\n"
        "      function sendCapture(dUrl, hasC, w, h) {\n"
        "        if (settled) return;\n"
        "        settled = true;\n"
        "        postToHost({ type: 'yulya:screen-captured', reqId: reqId, dataUrl: dUrl || '', hasCanvas: hasC, width: w || window.innerWidth, height: h || window.innerHeight, domElements: domItems, consoleErrors: errors });\n"
        "      }\n"
        "      function getSafeBg() {\n"
        "        var bg = '#101114';\n"
        "        try {\n"
        "          var comp = window.getComputedStyle(document.body).backgroundColor;\n"
        "          if (comp && comp !== 'transparent' && comp !== 'rgba(0, 0, 0, 0)') bg = comp;\n"
        "        } catch(err) {}\n"
        "        return bg;\n"
        "      }\n"
        "      function tryCanvas() {\n"
        "        var canvases = Array.prototype.slice.call(document.querySelectorAll('canvas'));\n"
        "        var ranked = [];\n"
        "        for (var ci = 0; ci < canvases.length; ci++) {\n"
        "          var c = canvases[ci];\n"
        "          try {\n"
        "            var cs = window.getComputedStyle(c);\n"
        "            if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) continue;\n"
        "            var r = c.getBoundingClientRect();\n"
        "            var visW = r.width || c.clientWidth || c.width || 0;\n"
        "            var visH = r.height || c.clientHeight || c.height || 0;\n"
        "            if (visW > 20 && visH > 20) ranked.push({ el: c, area: visW * visH });\n"
        "          } catch(ce0) {}\n"
        "        }\n"
        "        ranked.sort(function(a, b) { return b.area - a.area; });\n"
        "        for (var ri = 0; ri < ranked.length; ri++) {\n"
        "          var elC = ranked[ri].el;\n"
        "          try {\n"
        "            var off = document.createElement('canvas'); off.width = 640; off.height = 360;\n"
        "            var octx = off.getContext('2d');\n"
        "            if (octx) {\n"
        "              octx.fillStyle = getSafeBg(); octx.fillRect(0, 0, 640, 360);\n"
        "              var srcW = elC.width || elC.clientWidth || 640; var srcH = elC.height || elC.clientHeight || 360;\n"
        "              var scale = Math.max(640 / srcW, 360 / srcH);\n"
        "              var dw = srcW * scale, dh = srcH * scale;\n"
        "              octx.drawImage(elC, (640 - dw) / 2, (360 - dh) / 2, dw, dh);\n"
        "              var dUrl = off.toDataURL('image/jpeg', 0.82);\n"
        "              if (dUrl && dUrl.length > 500) return dUrl;\n"
        "            }\n"
        "          } catch(ce) {}\n"
        "        }\n"
        "        return '';\n"
        "      }\n"
        "      requestAnimationFrame(function() {\n"
        "        function fallbackCanvas() {\n"
        "          var cUrl = tryCanvas();\n"
        "          sendCapture(cUrl, !!cUrl, cUrl ? 640 : window.innerWidth, cUrl ? 360 : window.innerHeight);\n"
        "        }\n"
        "        var ms = window.modernScreenshot;\n"
        "        function runCapture() {\n"
        "          if (!ms) { fallbackCanvas(); return; }\n"
        "          var capTimer = setTimeout(fallbackCanvas, 1800);\n"
        "          var opts = { type: 'image/jpeg', quality: 0.82, scale: 0.75, backgroundColor: getSafeBg(), width: window.innerWidth, height: window.innerHeight, autoDestruct: true };\n"
        "          var p = (typeof ms.domToJpeg === 'function') ? ms.domToJpeg(document.body, opts) : Promise.reject(new Error('no-domToJpeg'));\n"
        "          p.catch(function() {\n"
        "            if (typeof ms.createContext === 'function' && typeof ms.domToDataUrl === 'function') {\n"
        "              return ms.createContext(document.body, opts).then(function(ctx) { ctx.sandbox = { contentWindow: null, remove: function() {} }; return ms.domToDataUrl(ctx); });\n"
        "            }\n"
        "            return '';\n"
        "          }).then(function(du) {\n"
        "            clearTimeout(capTimer);\n"
        "            if (du && du.length > 500) { sendCapture(du, true, window.innerWidth, window.innerHeight); }\n"
        "            else { fallbackCanvas(); }\n"
        "          }).catch(function() { clearTimeout(capTimer); fallbackCanvas(); });\n"
        "        }\n"
        "        runCapture();\n"
        "      });\n"
        "    }\n"
        "  });\n"
        "})();\n"
        "</script>\n"
    )

    # Rewrite accidental leading-slash references (e.g. src="/app.js?v=2", href="/style.css") to relative paths
    # ONLY when that file actually exists in this project, so <base href> resolves cleanly instead of 404ing!
    known_paths = {str(pf.get("path") or "").lstrip("/") for pf in project_files if pf.get("path")}
    if known_paths:
        raw_html = re.sub(
            r'(src|href)=(["\'])/([^"\'/?#<>][^"\'<>]*)(\2)',
            lambda m: (
                f"{m.group(1)}={m.group(2)}{m.group(3)}{m.group(2)}"
                if m.group(3).split("?", 1)[0].split("#", 1)[0] in known_paths
                else m.group(0)
            ),
            raw_html,
            flags=re.IGNORECASE,
        )

    # Live in-sandbox esbuild-wasm boot loader for TypeScript / React / JSX projects served from play.yulya.me!
    # Uses [^<>]* instead of [^>]* everywhere to guarantee O(N) linear time (zero ReDoS backtracking on malformed HTML).
    ts_files = sorted(
        p for p in known_paths
        if p.lower().endswith((".ts", ".tsx", ".jsx")) and not p.lower().endswith(".d.ts")
    )
    ts_script_re = re.compile(
        r'<script\b[^<>]*\bsrc=["\']([^"\'<>]+\.(?:tsx|ts|jsx))(?:\?[^"\'<>]*)?["\'][^<>]*>\s*</script>',
        re.IGNORECASE,
    )
    ts_script_match = ts_script_re.search(raw_html)
    has_local_js_script = bool(
        re.search(r'<script\b[^<>]*\bsrc=["\'](?!https?://|//)[^"\'<>]+\.(?:m?js)(?:\?[^"\'<>]*)?["\']', raw_html, flags=re.IGNORECASE)
    )
    ts_entry = ""
    if ts_script_match:
        ts_entry = ts_script_match.group(1).lstrip("./")
    elif ts_files and not has_local_js_script:
        for cand in ("main.tsx", "src/main.tsx", "index.tsx", "src/index.tsx", "App.tsx", "src/App.tsx", "app.ts", "main.ts", "src/main.ts"):
            if cand in known_paths:
                ts_entry = cand
                break
        if not ts_entry:
            ts_entry = ts_files[0]

    if ts_entry and ts_entry in known_paths:
        known_list_js = json.dumps(sorted(known_paths))
        entry_js = json.dumps(ts_entry)
        ts_boot_script = (
            '<script type="module" data-yulya-ts-runtime="1">\n'
            "import * as _esbuildMod from 'https://cdn.jsdelivr.net/npm/esbuild-wasm@0.28.2/esm/browser.min.js';\n"
            "(async function() {\n"
            "  const esbuild = (typeof _esbuildMod.initialize === 'function') ? _esbuildMod : _esbuildMod.default;\n"
            f"  const KNOWN = new Set({known_list_js});\n"
            f"  const ENTRY = {entry_js};\n"
            "  const cache = new Map();\n"
            "  function showBuildErr(msg) {\n"
            "    try {\n"
            "      window.dispatchEvent(new ErrorEvent('error', { message: '[TS Runtime] ' + msg }));\n"
            "      const box = document.createElement('pre');\n"
            "      box.style.cssText = 'position:fixed;inset:16px;z-index:2147483646;overflow:auto;padding:18px;border-radius:12px;background:#11131a;color:#fda4af;border:1px solid rgba(244,63,94,0.45);font:13px/1.5 ui-monospace,monospace;white-space:pre-wrap;';\n"
            "      box.textContent = 'TypeScript / JSX Compile Error:\\n\\n' + msg;\n"
            "      (document.body || document.documentElement).appendChild(box);\n"
            "    } catch (_) {}\n"
            "  }\n"
            "  function resolveRel(importer, spec) {\n"
            "    const isRootRel = spec.startsWith('/');\n"
            "    const dir = (!isRootRel && importer && importer.includes('/')) ? importer.slice(0, importer.lastIndexOf('/')) : '';\n"
            "    const rawParts = (dir ? dir + '/' : '') + spec.replace(/^\\//, '');\n"
            "    const out = [];\n"
            "    for (const part of rawParts.split('/')) {\n"
            "      if (!part || part === '.') continue;\n"
            "      if (part === '..') out.pop();\n"
            "      else out.push(part);\n"
            "    }\n"
            "    const base = out.join('/');\n"
            "    const cands = [base, base + '.tsx', base + '.ts', base + '.jsx', base + '.js', base + '.mjs', base + '/index.tsx', base + '/index.ts', base + '/index.jsx', base + '/index.js'];\n"
            "    for (const c of cands) { if (KNOWN.has(c)) return c; }\n"
            "    return null;\n"
            "  }\n"
            "  function loaderFor(p) {\n"
            "    const lp = p.toLowerCase();\n"
            "    if (lp.endsWith('.tsx')) return 'tsx';\n"
            "    if (lp.endsWith('.ts')) return 'ts';\n"
            "    if (lp.endsWith('.jsx')) return 'jsx';\n"
            "    if (lp.endsWith('.css')) return 'css';\n"
            "    if (lp.endsWith('.json')) return 'json';\n"
            "    if (/\\.(glsl|vert|frag|txt|md|svg|csv|obj|mtl)$/.test(lp)) return 'text';\n"
            "    return 'js';\n"
            "  }\n"
            "  const USES_REACT = Array.from(KNOWN).some((k) => /\\.(tsx|jsx)$/i.test(k));\n"
            "  async function fetchSrc(p) {\n"
            "    if (cache.has(p)) return cache.get(p);\n"
            "    const r = await fetch(new URL(p, document.baseURI));\n"
            "    if (!r.ok) throw new Error('Could not load ' + p + ' (' + r.status + ')');\n"
            "    const t = await r.text();\n"
            "    cache.set(p, t);\n"
            "    return t;\n"
            "  }\n"
            "  try {\n"
            "    await esbuild.initialize({ wasmURL: 'https://cdn.jsdelivr.net/npm/esbuild-wasm@0.28.2/esbuild.wasm', worker: false });\n"
            "    const vfsPlugin = {\n"
            "      name: 'yulya-play-vfs',\n"
            "      setup(build) {\n"
            "        build.onResolve({ filter: /.*/ }, (args) => {\n"
            "          if (args.kind === 'entry-point') return { path: args.path, namespace: 'yv' };\n"
            "          if (/^https?:\\/\\//i.test(args.path)) return { path: args.path, external: true };\n"
            "          if (args.path.startsWith('./') || args.path.startsWith('../') || args.path.startsWith('/')) {\n"
            "            const found = resolveRel(args.importer, args.path);\n"
            "            if (found) return { path: found, namespace: 'yv' };\n"
            "            return { errors: [{ text: \"Cannot resolve '\" + args.path + \"' from '\" + args.importer + \"'\" }] };\n"
            "          }\n"
            "          const isReactPkg = (args.path === 'react' || args.path.startsWith('react/') || args.path === 'react-dom' || args.path.startsWith('react-dom/'));\n"
            "          let mapped;\n"
            "          if (isReactPkg) {\n"
            "            mapped = 'https://esm.sh/' + args.path.replace(/^react(?=\\/|$)/, 'react@18.3.1').replace(/^react-dom(?=\\/|$)/, 'react-dom@18.3.1');\n"
            "          } else {\n"
            "            const sep = args.path.includes('?') ? '&' : '?';\n"
            "            mapped = 'https://esm.sh/' + args.path + (USES_REACT ? (sep + 'deps=react@18.3.1,react-dom@18.3.1') : '');\n"
            "          }\n"
            "          return { path: mapped, external: true };\n"
            "        });\n"
            "        build.onLoad({ filter: /.*/, namespace: 'yv' }, async (args) => {\n"
            "          if (/\\.(png|jpe?g|webp|gif|ico|mp3|wav|ogg|m4a|mp4|webm|woff2?|ttf|otf|glb|gltf)$/i.test(args.path)) {\n"
            "            const absUrl = new URL(args.path, document.baseURI).href;\n"
            "            return { contents: 'export default ' + JSON.stringify(absUrl) + ';', loader: 'js' };\n"
            "          }\n"
            "          return { contents: await fetchSrc(args.path), loader: loaderFor(args.path) };\n"
            "        });\n"
            "      },\n"
            "    };\n"
            "    const res = await esbuild.build({ entryPoints: [ENTRY], bundle: true, format: 'esm', jsx: 'automatic', target: ['es2020'], write: false, plugins: [vfsPlugin] });\n"
            "    const cssFile = res.outputFiles.find((f) => f.path.endsWith('.css'));\n"
            "    if (cssFile && cssFile.text) {\n"
            "      const st = document.createElement('style');\n"
            "      st.textContent = cssFile.text;\n"
            "      document.head.appendChild(st);\n"
            "    }\n"
            "    const jsFile = res.outputFiles.find((f) => f.path.endsWith('.js') || !f.path.endsWith('.css'));\n"
            "    if (jsFile && jsFile.text) {\n"
            "      const blobUrl = URL.createObjectURL(new Blob([jsFile.text], { type: 'text/javascript' }));\n"
            "      try { await import(blobUrl); } finally { URL.revokeObjectURL(blobUrl); }\n"
            "    }\n"
            "  } catch (err) {\n"
            "    showBuildErr(err && err.message ? err.message : String(err));\n"
            "  }\n"
            "})();\n"
            "</script>"
        )
        if ts_script_match:
            raw_html = raw_html[: ts_script_match.start()] + ts_boot_script + raw_html[ts_script_match.end() :]
        elif re.search(r"</body>", raw_html, flags=re.IGNORECASE):
            raw_html = re.sub(r"</body>", lambda _: f"{ts_boot_script}\n</body>", raw_html, count=1, flags=re.IGNORECASE)
        else:
            raw_html += "\n" + ts_boot_script

    # Only auto-link omitted root .js files when index.html has NO local <script src=...> AND project isn't TS/JSX.
    # Blindly auto-injecting root .js files as classic scripts crashes ES6 module imports (export/import) and Web Workers!
    has_local_script = bool(re.search(r'<script\b[^<>]*\bsrc=["\'](?!https?://|//)[^"\'<>]+["\']', raw_html, flags=re.IGNORECASE))
    js_injections: list[str] = []
    if not has_local_script and not ts_files:
        for pf in project_files:
            p_name = str(pf.get("path") or "")
            if p_name.endswith(".js") and p_name != "app.js" and "/" not in p_name and "worker" not in p_name.lower():
                if p_name not in raw_html:
                    safe_src = html_lib.escape(quote(p_name, safe=""), quote=True)
                    js_injections.append(f'<script src="{safe_src}" defer></script>')
    if js_injections:
        bridge += "\n".join(js_injections) + "\n"

    # Strictly HTML-escape all user metadata (fixes SEC-03)
    game_title = html_lib.escape(str(project.get("title") or "Game"), quote=True)
    game_desc = html_lib.escape(str(project.get("description") or "Play this game on Yulya Studio Arcade."), quote=True)
    game_creator = html_lib.escape(str(project.get("username") or "creator"), quote=True)
    safe_base = html_lib.escape(base_href, quote=True)

    seo_tags = (
        f'<meta name="description" content="{game_desc}">\n'
        f'<meta property="og:title" content="{game_title} by @{game_creator} — Yulya Studio">\n'
        f'<meta property="og:description" content="{game_desc}">\n'
        f'<meta property="og:type" content="game">\n'
    )
    base_tag = f'<base href="{safe_base}">\n{seo_tags}{bridge}'
    existing_base = re.search(r"<base\b[^<>]*>", raw_html, flags=re.IGNORECASE)
    if existing_base:
        return raw_html[:existing_base.start()] + base_tag + raw_html[existing_base.end():]
    head = re.search(r"<head(?:\s[^<>]*)?>", raw_html, flags=re.IGNORECASE)
    if head:
        return raw_html[:head.end()] + "\n" + base_tag + raw_html[head.end():]
    doctype = re.match(r"^\s*<!doctype\b[^<>]*>", raw_html, flags=re.IGNORECASE)
    if doctype:
        return raw_html[:doctype.end()] + "\n" + base_tag + raw_html[doctype.end():]
    return base_tag + raw_html
