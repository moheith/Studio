"""Gemini dynamic model discovery, adaptive thinking config, surgical patching, client tool broker, SSRF-safe URL fetch, diagnostics, and Nano Banana / TTS media generation."""
from __future__ import annotations

import asyncio
import base64
import binascii
import html as html_lib
import io
import ipaddress
import json
import logging
import re
import socket
import time
import uuid
import wave
from typing import Any
from urllib.parse import urlparse

import httpx
from fastapi import HTTPException

logger = logging.getLogger("yulya.ai")

DEFAULT_WATERFALL_MODELS = [
    "gemini-3.8-flash",
    "gemini-3.6-flash",
    "gemini-3.5-flash-lite",
]

# Models that are specialized non-chat endpoints (embeddings, video/image-only, TTS-only, robotics)
NON_CHAT_MODEL_TOKENS = (
    "-tts",
    "embedding",
    "imagen-",
    "veo-",
    "aqa",
    "lyria-",
    "robotics-",
    "nano-banana",
    "-image-generation",
    "-image-preview",
    "-image",
)

API_REVISION_HEADER = "2026-05-20"

ALLOWED_IMAGE_ASPECT_RATIOS = {"1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9"}


def normalize_model_id(model: str) -> str:
    """Clean a model identifier while strictly preserving the exact model the user selected (including paid/legacy models)."""
    return (model or "").strip().removeprefix("models/")


def normalize_waterfall(models: list[str] | None) -> list[str]:
    """Preserve the user's exact configured waterfall order without rewriting model IDs."""
    raw = models or DEFAULT_WATERFALL_MODELS
    out: list[str] = []
    for item in raw:
        if not isinstance(item, str) or not item.strip():
            continue
        norm = normalize_model_id(item)
        if norm and norm not in out:
            out.append(norm)
    return out or list(DEFAULT_WATERFALL_MODELS)


def is_chat_capable_model(model_obj: dict[str, Any]) -> bool:
    """Return True for any text/multimodal chat generation model (automatically accepts future Google models)."""
    methods = model_obj.get("supportedGenerationMethods") or []
    if "generateContent" not in methods:
        return False
    raw_id = normalize_model_id(str(model_obj.get("name") or "")).lower()
    if not raw_id:
        return False
    for token in NON_CHAT_MODEL_TOKENS:
        if token in raw_id:
            return False
    return True


def _version_tuple(model_id: str) -> tuple[int, int]:
    """Extract primary version numbers dynamically so newer model generations sort to the top automatically."""
    m = re.search(r"(?:gemini|gemma|learnlm)[-_](\d+)(?:\.(\d+))?", model_id.lower())
    if m:
        return int(m.group(1)), int(m.group(2) or 0)
    m2 = re.search(r"(\d+)(?:\.(\d+))?", model_id)
    if m2:
        return int(m2.group(1)), int(m2.group(2) or 0)
    return 0, 0


def rank_chat_model(model_row: dict[str, Any]) -> tuple[Any, ...]:
    """Sort key placing newest flagship Gemini chat models first while keeping every model visible."""
    mid = str(model_row.get("id") or "").lower()
    major, minor = _version_tuple(mid)

    if mid.startswith("gemini-"):
        family_rank = 0
    elif mid.startswith("learnlm-"):
        family_rank = 1
    elif mid.startswith("gemma-"):
        family_rank = 2
    else:
        family_rank = 3

    if any(k in mid for k in ("carbon", "argon", "ultra")):
        tier_rank = 0
    elif any(k in mid for k in ("pro", "neon")) and "lite" not in mid:
        tier_rank = 1
    elif any(k in mid for k in ("flash", "hydrogen")) and "lite" not in mid:
        tier_rank = 2
    elif "lite" in mid:
        tier_rank = 3
    else:
        tier_rank = 4

    is_dated = 1 if re.search(r"-\d{2}-\d{2,4}$|-\d{3}$", mid) else 0
    return (family_rank, -major, -minor, tier_rank, is_dated, mid)


async def fetch_all_chat_models(
    api_key: str,
    gemini_api_base: str,
    client: httpx.AsyncClient | None = None,
) -> list[dict[str, Any]]:
    """Fetch ALL pages of chat-capable models from Google Gemini API automatically (no 50-model truncation)."""
    owns_client = client is None
    if owns_client:
        client = httpx.AsyncClient(timeout=15.0)
    assert client is not None

    seen_ids: set[str] = set()
    rows: list[dict[str, Any]] = []
    page_token: str | None = None

    try:
        for _ in range(5):
            params: dict[str, Any] = {"pageSize": 1000}
            if page_token:
                params["pageToken"] = page_token
            resp = await client.get(
                f"{gemini_api_base}/models",
                headers={"x-goog-api-key": api_key},
                params=params,
            )
            if resp.status_code == 429:
                raise HTTPException(429, "Gemini API rate limit reached")
            if resp.status_code != 200:
                err_msg = ""
                try:
                    err_msg = resp.json().get("error", {}).get("message", "")
                except Exception:
                    pass
                out_status = 400 if resp.status_code in {400, 401, 403} else 502
                raise HTTPException(
                    out_status,
                    f"Could not load Gemini models ({resp.status_code}): {err_msg}"
                    if err_msg
                    else f"Could not load Gemini models (HTTP {resp.status_code})",
                )
            payload = resp.json()
            for m in payload.get("models", []):
                if not is_chat_capable_model(m):
                    continue
                mid = normalize_model_id(str(m.get("name") or ""))
                if not mid or mid in seen_ids:
                    continue
                seen_ids.add(mid)
                rows.append(
                    {
                        "id": mid,
                        "display_name": m.get("displayName") or mid,
                        "description": (m.get("description") or "")[:240],
                        "version": m.get("version") or "",
                        "input_token_limit": m.get("inputTokenLimit"),
                        "output_token_limit": m.get("outputTokenLimit"),
                        "thinking": bool(m.get("thinking")),
                    }
                )
            page_token = payload.get("nextPageToken")
            if not page_token:
                break
    finally:
        if owns_client:
            await client.aclose()

    rows.sort(key=rank_chat_model)
    return rows


def pick_best_chat_model(models: list[dict[str, Any]]) -> str | None:
    """Choose the strongest live Gemini chat model available on the user's API key."""
    if not models:
        return None
    ranked = sorted(models, key=rank_chat_model)
    for row in ranked:
        mid = str(row.get("id") or "").lower()
        if mid.startswith("gemini-") and "lite" not in mid and "exp" not in mid:
            return str(row["id"])
    for row in ranked:
        mid = str(row.get("id") or "").lower()
        if mid.startswith("gemini-"):
            return str(row["id"])
    return str(ranked[0]["id"])


def build_thinking_config(model_id: str, is_antigravity: bool, is_plan_mode: bool) -> dict[str, Any] | None:
    """Build model-safe thinkingConfig so Antigravity streams deep thoughts without causing 400 errors on 2.0/2.5/Gemma."""
    mid = normalize_model_id(model_id).lower()
    if not mid.startswith("gemini-"):
        return None
    major, minor = _version_tuple(mid)
    if major >= 3:
        if is_antigravity:
            return {"includeThoughts": True, "thinkingLevel": "high"}
        if is_plan_mode:
            return {"includeThoughts": True, "thinkingLevel": "medium"}
        return {"includeThoughts": True}
    if major == 2 and minor >= 5 and is_antigravity:
        return {"includeThoughts": True}
    return None


def apply_search_replace(content: str, search: str, replace: str) -> tuple[str, int]:
    """Apply a surgical literal search-and-replace patch safely."""
    if not search:
        raise HTTPException(400, "edit_file requires a non-empty 'search' block")
    count = content.count(search)
    if count == 1:
        return content.replace(search, replace, 1), 1
    if count > 1:
        raise HTTPException(
            409,
            f"The search block matched {count} locations. Include 2-3 more surrounding lines so the patch target is unique.",
        )
    norm_content = content.replace("\r\n", "\n")
    norm_search = search.replace("\r\n", "\n")
    norm_replace = replace.replace("\r\n", "\n")
    norm_count = norm_content.count(norm_search)
    if norm_count == 1:
        return norm_content.replace(norm_search, norm_replace, 1), 1
    if norm_count > 1:
        raise HTTPException(
            409,
            f"The search block matched {norm_count} locations after newline normalization. Include more surrounding lines.",
        )
    raise HTTPException(
        400,
        "Could not find the exact 'search' block in the file. Call read_file or read_file_lines first to inspect current contents.",
    )


def analyze_project_diagnostics(file_texts: dict[str, str], all_paths: list[str]) -> dict[str, Any]:
    """Run fast, zero-dependency static diagnostics across HTML/JSON/JS/TS project files."""
    issues: list[dict[str, Any]] = []
    path_set = set(all_paths)
    has_ts = any(p.lower().endswith((".ts", ".tsx", ".jsx")) for p in all_paths)

    if "index.html" not in path_set:
        issues.append({"severity": "error", "path": "index.html", "message": "Missing root index.html entrypoint."})

    # Validate JSON files
    for p, txt in file_texts.items():
        if p.lower().endswith(".json"):
            try:
                json.loads(txt)
            except json.JSONDecodeError as exc:
                issues.append({"severity": "error", "path": p, "line": exc.lineno, "message": f"Invalid JSON: {exc.msg}"})

    # Validate local references & script module compatibility in HTML files ([^<>]* prevents quadratic ReDoS)
    ref_re = re.compile(r'''<(?:script|link|img|audio|video|source)\b[^<>]*\b(?:src|href)=["']([^"'<>]+)["']''', re.IGNORECASE)
    classic_script_re = re.compile(r'''<script(?![^<>]*\btype=["']module["'])[^<>]*\bsrc=["']([^"'<>]+)["']''', re.IGNORECASE)

    def _resolve_rel_path(base_file: str, ref_spec: str) -> str:
        raw = ref_spec.split("?", 1)[0].split("#", 1)[0].strip()
        if not raw:
            return ""
        if raw.startswith("/"):
            raw_parts = raw.lstrip("/").split("/")
        else:
            bdir = base_file.rsplit("/", 1)[0] if "/" in base_file else ""
            raw_parts = (f"{bdir}/{raw}" if bdir else raw).split("/")
        resolved: list[str] = []
        for seg in raw_parts:
            if not seg or seg == ".":
                continue
            if seg == "..":
                if resolved:
                    resolved.pop()
            else:
                resolved.append(seg)
        return "/".join(resolved)

    for p, txt in file_texts.items():
        if not p.lower().endswith((".html", ".htm")):
            continue
        for match in ref_re.finditer(txt):
            raw_ref = match.group(1).strip()
            if not raw_ref or raw_ref.startswith(("http://", "https://", "//", "data:", "blob:", "#", "mailto:", "javascript:")):
                continue
            clean_ref = _resolve_rel_path(p, raw_ref)
            if clean_ref and clean_ref not in path_set:
                line_no = txt[: match.start()].count("\n") + 1
                issues.append({"severity": "warning", "path": p, "line": line_no, "message": f"Referenced local asset '{raw_ref}' does not exist in project files."})
        for match in classic_script_re.finditer(txt):
            ref = _resolve_rel_path(p, match.group(1).strip())
            if ref in file_texts:
                js_body = file_texts[ref]
                if re.search(r"^\s*(?:import|export)\s+", js_body, re.MULTILINE):
                    issues.append({
                        "severity": "error",
                        "path": p,
                        "message": f"'{ref}' uses ES module import/export syntax but is loaded without type=\"module\" in {p}.",
                    })
        open_scripts = len(re.findall(r"<script\b", txt, re.IGNORECASE))
        close_scripts = len(re.findall(r"</script>", txt, re.IGNORECASE))
        if open_scripts != close_scripts:
            issues.append({"severity": "error", "path": p, "message": f"Mismatched <script> tags ({open_scripts} open vs {close_scripts} closed)."})

    # Check common JS/TS pitfalls & broken relative ES imports (line-anchored & comment-stripped to avoid false positives/ReDoS)
    block_comment_re = re.compile(r"/\*[\s\S]*?\*/")
    line_comment_re = re.compile(r"(^|[\s;{(])//[^\n]*", re.MULTILINE)
    static_import_re = re.compile(
        r'''^\s*(?:import|export)\s+(?:type\s+)?(?:[^;"'\n]{1,320}\s+from\s+)?["'](\.\.?/[^"'\n]+)["']''',
        re.MULTILINE,
    )
    dynamic_import_re = re.compile(
        r'''\bimport\s*\(\s*["'](\.\.?/[^"'\n]+)["']\s*\)''',
    )
    for p, txt in file_texts.items():
        if p.lower().endswith((".js", ".mjs", ".ts", ".tsx", ".jsx")):
            if "document.write(" in txt:
                issues.append({"severity": "warning", "path": p, "message": "Avoid document.write(); update DOM nodes directly instead."})
            # Strip comments while preserving newlines so line numbers stay accurate
            stripped = block_comment_re.sub(lambda m: "\n" * m.group(0).count("\n"), txt)
            stripped = line_comment_re.sub(lambda m: m.group(1), stripped)
            seen_imports: set[tuple[int, str]] = set()
            for regex in (static_import_re, dynamic_import_re):
                for im in regex.finditer(stripped):
                    spec = im.group(1).split("?", 1)[0].split("#", 1)[0]
                    line_no = stripped[: im.start()].count("\n") + 1
                    key = (line_no, spec)
                    if key in seen_imports:
                        continue
                    seen_imports.add(key)
                    cand_base = _resolve_rel_path(p, spec)
                    candidates = [
                        cand_base,
                        f"{cand_base}.ts",
                        f"{cand_base}.tsx",
                        f"{cand_base}.jsx",
                        f"{cand_base}.js",
                        f"{cand_base}.mjs",
                        f"{cand_base}/index.ts",
                        f"{cand_base}/index.tsx",
                        f"{cand_base}/index.js",
                    ]
                    if not any(c in path_set for c in candidates):
                        issues.append({
                            "severity": "error",
                            "path": p,
                            "line": line_no,
                            "message": f"Broken relative import '{spec}' — target file does not exist in project.",
                        })

    return {
        "ok": not any(i["severity"] == "error" for i in issues),
        "error_count": sum(1 for i in issues if i["severity"] == "error"),
        "warning_count": sum(1 for i in issues if i["severity"] == "warning"),
        "issues": issues[:40],
        "has_typescript_bundle": has_ts,
        "total_files": len(all_paths),
    }


def extract_project_outline(file_texts: dict[str, str]) -> dict[str, Any]:
    """Extract compact structural symbols (functions, classes, components, exports, CSS selectors, HTML IDs) across project files."""
    js_sym_re = re.compile(
        r"^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\s+([A-Za-z_$][\w$]*)|class\s+([A-Za-z_$][\w$]*)|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)\s*=>|function\b|React\.memo|React\.forwardRef))",
        re.MULTILINE,
    )
    html_id_re = re.compile(r'''<([a-zA-Z][\w-]*)\b[^<>]*\bid=["']([^"'<>]+)["']''')
    css_sel_re = re.compile(r"^\s*([.#@][A-Za-z0-9_.:,\s>+~-]{1,64})\s*\{", re.MULTILINE)

    outline: list[dict[str, Any]] = []
    for path in sorted(file_texts.keys()):
        txt = file_texts[path]
        line_count = txt.count("\n") + 1
        low = path.lower()
        symbols: list[dict[str, Any]] = []
        if low.endswith((".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx")):
            for m in js_sym_re.finditer(txt):
                name = m.group(1) or m.group(2) or m.group(3)
                if not name:
                    continue
                kind = "function" if m.group(1) else ("class" if m.group(2) else "const")
                line_no = txt[: m.start()].count("\n") + 1
                symbols.append({"name": name, "kind": kind, "line": line_no})
                if len(symbols) >= 40:
                    break
        elif low.endswith((".html", ".htm")):
            for m in html_id_re.finditer(txt):
                line_no = txt[: m.start()].count("\n") + 1
                symbols.append({"name": f"<{m.group(1)}#{m.group(2)}>", "kind": "dom-id", "line": line_no})
                if len(symbols) >= 35:
                    break
        elif low.endswith(".css"):
            for m in css_sel_re.finditer(txt):
                line_no = txt[: m.start()].count("\n") + 1
                symbols.append({"name": m.group(1).strip(), "kind": "selector", "line": line_no})
                if len(symbols) >= 35:
                    break
        outline.append({"path": path, "lines": line_count, "symbols": symbols})
    return {"files": outline, "total_files": len(outline)}


_NAT64_WELL_KNOWN_NET = ipaddress.ip_network("64:ff9b::/96")
_NAT64_LOCAL_NET = ipaddress.ip_network("64:ff9b:1::/48")


def _is_public_ip(ip_str: str) -> bool:
    try:
        addr = ipaddress.ip_address(ip_str)
        if isinstance(addr, ipaddress.IPv6Address):
            if addr in _NAT64_WELL_KNOWN_NET or addr in _NAT64_LOCAL_NET:
                return False
            if addr.ipv4_mapped is not None:
                return _is_public_ip(str(addr.ipv4_mapped))
            if addr.sixtofour is not None:
                return _is_public_ip(str(addr.sixtofour))
            if addr.teredo is not None:
                server_ip, client_ip_addr = addr.teredo
                return _is_public_ip(str(server_ip)) and _is_public_ip(str(client_ip_addr))
        return bool(
            addr.is_global
            and not addr.is_private
            and not addr.is_loopback
            and not addr.is_link_local
            and not addr.is_multicast
            and not addr.is_reserved
            and not addr.is_unspecified
        )
    except ValueError:
        return False


def _strip_html_linear(raw_html: str, max_chars: int) -> str:
    """Strictly O(N) single-pass HTML-to-text stripper (immune to regex AND stdlib HTMLParser quadratic unclosed-tag stalls)."""
    n = len(raw_html)
    lower = raw_html.lower()
    out: list[str] = []
    out_len = 0
    limit = max_chars + 128
    i = 0
    skip_tags = ("script", "style", "noscript", "svg")
    while i < n and out_len < limit:
        lt = raw_html.find("<", i)
        if lt == -1:
            chunk = raw_html[i:]
            out.append(chunk)
            out_len += len(chunk)
            break
        if lt > i:
            chunk = raw_html[i:lt]
            out.append(chunk)
            out_len += len(chunk)
            if out_len >= limit:
                break
        # Find the closing '>' of this tag, but if another '<' appears first, treat '<' as malformed text start and advance
        gt = raw_html.find(">", lt + 1)
        next_lt = raw_html.find("<", lt + 1)
        if gt == -1:
            break
        if next_lt != -1 and next_lt < gt:
            i = next_lt
            continue
        tag_inner = lower[lt + 1 : gt].lstrip()
        # Extract tag name (up to whitespace or '/')
        matched_skip = ""
        for stag in skip_tags:
            if tag_inner.startswith(stag) and (
                len(tag_inner) == len(stag) or tag_inner[len(stag)] in " \t\r\n/>"
            ):
                matched_skip = stag
                break
        if matched_skip and not tag_inner.rstrip().endswith("/"):
            close_pat = f"</{matched_skip}"
            close_pos = lower.find(close_pat, gt + 1)
            if close_pos == -1:
                break
            close_gt = raw_html.find(">", close_pos + len(close_pat))
            if close_gt == -1:
                break
            out.append(" ")
            out_len += 1
            i = close_gt + 1
            continue
        out.append(" ")
        out_len += 1
        i = gt + 1

    text = html_lib.unescape("".join(out))
    return " ".join(text.split())[:max_chars]


async def safe_url_fetch(url: str, max_chars: int = 16000) -> dict[str, Any]:
    """SSRF-hardened fetcher allowing the AI agent to read public documentation, APIs, or CDN manifests safely."""
    clean_url = (url or "").strip()
    if not clean_url or len(clean_url) > 2048 or any(ord(c) < 32 or ord(c) == 127 for c in clean_url):
        raise HTTPException(400, "url_fetch URL contains invalid control characters or exceeds length limit")
    parsed = urlparse(clean_url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise HTTPException(400, "url_fetch requires a valid public http:// or https:// URL")
    if parsed.username is not None or parsed.password is not None:
        raise HTTPException(400, "url_fetch does not allow embedded credentials in URLs")
    try:
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
    except ValueError:
        raise HTTPException(400, "url_fetch URL contains an invalid port")
    if port not in {80, 443}:
        raise HTTPException(403, "url_fetch only allows standard HTTP/HTTPS ports (80, 443)")
    raw_host = parsed.hostname.lower().strip(".")
    if not raw_host:
        raise HTTPException(400, "url_fetch URL has an empty hostname")
    try:
        host = raw_host if ":" in raw_host else raw_host.encode("idna").decode("ascii")
    except Exception:
        raise HTTPException(400, "url_fetch URL contains an invalid hostname")
    if host in {"localhost", "127.0.0.1", "0.0.0.0", "::1"} or host.endswith((".local", ".internal", ".localhost")):
        raise HTTPException(403, "Blocked private or local hostname")

    loop = asyncio.get_running_loop()
    try:
        infos = await loop.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except Exception:
        raise HTTPException(400, f"Could not resolve hostname '{host}'")
    if not infos:
        raise HTTPException(400, f"Could not resolve hostname '{host}'")
    ipv4_ips: list[str] = []
    ipv6_ips: list[str] = []
    seen_ips: set[str] = set()
    for info in infos:
        ip_str = str(info[4][0])
        if not _is_public_ip(ip_str):
            raise HTTPException(403, "Access to private, loopback, or metadata IP addresses is blocked")
        if ip_str in seen_ips:
            continue
        seen_ips.add(ip_str)
        if info[0] == socket.AF_INET:
            ipv4_ips.append(ip_str)
        else:
            ipv6_ips.append(ip_str)
    # Prefer IPv4 first so IPv4-only containers (e.g. Render Free) don't 502 on dual-stack AAAA records
    ordered_ips = (ipv4_ips + ipv6_ips)[:4]
    if not ordered_ips:
        raise HTTPException(400, f"Could not resolve public IP for '{host}'")

    default_port = 443 if parsed.scheme == "https" else 80
    header_host = f"[{host}]" if ":" in host else host
    orig_netloc = f"{header_host}:{port}" if port != default_port else header_host
    path_and_query = (parsed.path or "/") + (f"?{parsed.query}" if parsed.query else "")

    max_download_bytes = 262_144  # Hard 256 KiB streaming cap prevents OOM on Render Free 512 MB workers
    buf = bytearray()
    truncated_stream = False
    status_code = 0
    ctype = ""
    last_conn_err: Exception | None = None

    try:
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(10.0, connect=5.0),
            follow_redirects=False,
            trust_env=False,
        ) as client:
            for idx_ip, pinned_ip in enumerate(ordered_ips):
                pinned_host = f"[{pinned_ip}]" if ":" in pinned_ip else pinned_ip
                pinned_netloc = f"{pinned_host}:{port}" if port != default_port else pinned_host
                pinned_url = f"{parsed.scheme}://{pinned_netloc}{path_and_query}"
                buf.clear()
                truncated_stream = False
                try:
                    async with client.stream(
                        "GET",
                        pinned_url,
                        headers={
                            "Host": orig_netloc,
                            "User-Agent": "YulyaStudioBot/3.0 (+https://studio.yulya.me)",
                            "Accept": "text/html,application/json,text/plain,*/*;q=0.8",
                        },
                        extensions={"sni_hostname": host} if parsed.scheme == "https" else None,
                    ) as resp:
                        # Verify connected peer IP BEFORE exposing any HTTP status or redirect Location header
                        try:
                            net_stream = resp.extensions.get("network_stream")
                            if net_stream is not None and hasattr(net_stream, "get_extra_info"):
                                peer = net_stream.get_extra_info("peername")
                                if isinstance(peer, tuple) and peer and not _is_public_ip(str(peer[0])):
                                    raise HTTPException(403, "Blocked connection to non-public peer IP")
                        except HTTPException:
                            raise
                        except Exception:
                            pass
                        status_code = resp.status_code
                        ctype = (resp.headers.get("content-type") or "").lower()
                        if status_code in {301, 302, 303, 307, 308}:
                            loc = resp.headers.get("location", "")
                            return {"url": clean_url, "status": status_code, "redirect_to": loc, "note": "Redirect returned; call url_fetch on the target URL if public."}
                        if status_code >= 400:
                            return {"url": clean_url, "status": status_code, "error": f"Remote server returned HTTP {status_code}"}
                        async for chunk in resp.aiter_bytes(chunk_size=16384):
                            if not chunk:
                                continue
                            remaining = max_download_bytes - len(buf)
                            if remaining <= 0:
                                truncated_stream = True
                                break
                            if len(chunk) > remaining:
                                buf.extend(chunk[:remaining])
                                truncated_stream = True
                                break
                            buf.extend(chunk)
                    last_conn_err = None
                    break
                except httpx.ConnectError as exc:
                    last_conn_err = exc
                    if idx_ip + 1 < len(ordered_ips):
                        continue
                    raise
    except HTTPException:
        raise
    except httpx.TimeoutException:
        raise HTTPException(504, f"Timed out fetching '{host}'")
    except httpx.HTTPError:
        raise HTTPException(502, f"Could not connect to '{host}'")
    if last_conn_err is not None:
        raise HTTPException(502, f"Could not connect to '{host}'")

    raw_text = bytes(buf).decode("utf-8", "replace")[:120000]
    if "html" in ctype:
        excerpt = _strip_html_linear(raw_text, max_chars=max_chars)
    else:
        excerpt = raw_text[:max_chars]

    return {
        "url": clean_url,
        "status": status_code,
        "content_type": ctype.split(";")[0],
        "content": excerpt,
        "truncated": truncated_stream or len(raw_text) > max_chars,
    }


class VisionToolBroker:
    """Bounded async rendezvous for browser-to-server client tools (inspect_game_screen, evaluate_in_preview, capture_cover_snapshot)."""

    def __init__(self, max_pending: int = 200, max_per_user: int = 8) -> None:
        self._pending: dict[str, tuple[str, str, asyncio.Future[dict[str, Any]], float]] = {}
        self._max_pending = max_pending
        self._max_per_user = max_per_user

    def _prune(self) -> None:
        now = time.time()
        expired = [cid for cid, (_, _, fut, ts) in self._pending.items() if fut.done() or now - ts > 60]
        for cid in expired:
            self._pending.pop(cid, None)

    def register(self, user_id: str, project_id: str) -> tuple[str, asyncio.Future[dict[str, Any]]]:
        self._prune()
        user_entries = [(cid, ts) for cid, (uid, _, _, ts) in self._pending.items() if uid == user_id]
        if len(user_entries) >= self._max_per_user:
            oldest_user_cid = min(user_entries, key=lambda kv: kv[1])[0]
            _, _, old_fut, _ = self._pending.pop(oldest_user_cid)
            if not old_fut.done():
                old_fut.cancel()
        if len(self._pending) >= self._max_pending:
            oldest = min(self._pending.items(), key=lambda kv: kv[1][3])[0]
            _, _, old_fut, _ = self._pending.pop(oldest)
            if not old_fut.done():
                old_fut.cancel()
        call_id = uuid.uuid4().hex
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[dict[str, Any]] = loop.create_future()
        self._pending[call_id] = (user_id, project_id, fut, time.time())
        return call_id, fut

    def resolve(self, call_id: str, user_id: str, project_id: str, payload: dict[str, Any]) -> bool:
        entry = self._pending.get(call_id)
        if not entry:
            return False
        owner_uid, owner_pid, fut, _ = entry
        if owner_uid != user_id or owner_pid != project_id:
            return False
        self._pending.pop(call_id, None)
        if not fut.done():
            fut.set_result(payload)
            return True
        return False

    def release(self, call_id: str) -> None:
        entry = self._pending.pop(call_id, None)
        if entry and not entry[2].done():
            entry[2].cancel()


vision_broker = VisionToolBroker()


def parse_data_url_image(data_url: str, max_bytes: int = 2_500_000) -> tuple[str, str] | None:
    """Validate and extract (mime_type, base64_data) from a browser image data URL with magic-byte verification."""
    if not data_url or not isinstance(data_url, str):
        return None
    m = re.match(r"^data:(image/(?:jpeg|jpg|png|webp|gif));base64,([A-Za-z0-9+/=\s]+)$", data_url.strip())
    if not m:
        return None
    mime_type = "image/jpeg" if m.group(1) == "image/jpg" else m.group(1)
    b64 = re.sub(r"\s+", "", m.group(2))
    approx_bytes = (len(b64) * 3) // 4
    if approx_bytes == 0 or approx_bytes > max_bytes:
        return None
    try:
        raw = base64.b64decode(b64, validate=True)
    except Exception:
        return None
    if not raw or len(raw) > max_bytes:
        return None
    # Verify genuine image magic headers matching declared MIME type
    valid_magic = (
        (mime_type == "image/png" and raw.startswith(b"\x89PNG\r\n\x1a\n"))
        or (mime_type == "image/jpeg" and raw.startswith(b"\xff\xd8\xff"))
        or (mime_type == "image/webp" and len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP")
        or (mime_type == "image/gif" and raw[:6] in (b"GIF87a", b"GIF89a"))
    )
    if not valid_magic:
        return None
    return mime_type, b64


def _decode_media_b64(b64_str: str, max_bytes: int = 10_000_000) -> bytes | None:
    if not isinstance(b64_str, str) or not b64_str:
        return None
    if len(b64_str) > (max_bytes * 4) // 3 + 16:
        return None
    try:
        raw = base64.b64decode(b64_str)
    except (binascii.Error, ValueError):
        return None
    if not raw or len(raw) > max_bytes:
        return None
    return raw


def _extract_interaction_media(data: dict[str, Any], media_kind: str, default_mime: str) -> tuple[bytes, str] | None:
    """Extract base64 image/audio bytes from either Interactions API steps or generateContent candidates."""
    for step in reversed(data.get("steps", []) or []):
        if step.get("type") != "model_output":
            continue
        for block in reversed(step.get("content", []) or []):
            if block.get("type") == media_kind and block.get("data"):
                raw = _decode_media_b64(block["data"])
                if raw is None:
                    continue
                mime = block.get("mime_type") or default_mime
                return raw, mime
    for cand in data.get("candidates", []) or []:
        for part in (cand.get("content") or {}).get("parts", []) or []:
            inline = part.get("inlineData") or part.get("inline_data")
            if inline and inline.get("data"):
                mime = inline.get("mimeType") or inline.get("mime_type") or default_mime
                if (media_kind == "image" and mime.startswith("image/")) or (media_kind == "audio" and mime.startswith("audio/")):
                    raw = _decode_media_b64(inline["data"])
                    if raw is not None:
                        return raw, mime
    return None


def _ensure_wav_bytes(raw: bytes, mime: str) -> tuple[bytes, str]:
    """Wrap raw L16 PCM bytes returned by Gemini TTS (:generateContent) in a valid 44-byte RIFF WAV header."""
    if not raw:
        return raw, "audio/wav"
    # Already a real WAV / OGG / MP3 (ID3 or MPEG frame sync) / FLAC container
    is_mpeg_sync = len(raw) >= 2 and raw[0] == 0xFF and (raw[1] & 0xE0) == 0xE0
    if raw[:4] in (b"RIFF", b"OggS", b"fLaC") or raw[:3] == b"ID3" or is_mpeg_sync:
        clean_mime = mime.split(";", 1)[0].strip() if mime else "audio/wav"
        return raw, (clean_mime if clean_mime.startswith("audio/") else "audio/wav")
    low_mime = (mime or "").lower()
    # Gemini REST TTS natively returns raw signed 16-bit little-endian mono PCM (e.g. audio/L16;codec=pcm;rate=24000)
    rate = 24000
    rate_match = re.search(r"rate\s*=\s*(\d{4,6})", low_mime)
    if rate_match:
        parsed_rate = int(rate_match.group(1))
        if 8000 <= parsed_rate <= 96000:
            rate = parsed_rate
    # Ensure even byte count for 16-bit PCM frames
    pcm_data = raw if len(raw) % 2 == 0 else raw[:-1]
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(rate)
        wf.writeframes(pcm_data)
    return buf.getvalue(), "audio/wav"


async def generate_image_nano_banana(
    api_key: str,
    gemini_api_base: str,
    prompt: str,
    model: str = "gemini-nano-banana-3",
    aspect_ratio: str | None = None,
    reference_images: list[tuple[str, bytes]] | None = None,
    transparent: bool = False,
) -> tuple[bytes, str]:
    """Generate or edit PNG/JPEG/WebP sprites (Nano Banana 3 transparent alpha + Interactions & generateContent fallback)."""
    clean_model = normalize_model_id(model) or "gemini-nano-banana-3"
    if not re.fullmatch(r"[a-zA-Z0-9._-]{3,100}", clean_model) or ".." in clean_model:
        raise HTTPException(400, "Invalid image generation model identifier")
    candidates = list(
        dict.fromkeys(
            (["gemini-nano-banana-3", clean_model, "gemini-nano-banana-2.1"] if transparent else [clean_model, "gemini-nano-banana-3", "gemini-nano-banana-2.1"])
        )
    )
    input_blocks: list[dict[str, Any]] = []
    gc_parts: list[dict[str, Any]] = []
    if reference_images:
        for ref_mime, ref_bytes in reference_images[:4]:
            b64_ref = base64.b64encode(ref_bytes).decode("ascii")
            input_blocks.append(
                {
                    "type": "image",
                    "mime_type": ref_mime,
                    "data": b64_ref,
                }
            )
            gc_parts.append({"inlineData": {"mimeType": ref_mime, "data": b64_ref}})
    prompt_text = prompt.strip()
    valid_ratio = aspect_ratio.strip() if (aspect_ratio and aspect_ratio.strip() in ALLOWED_IMAGE_ASPECT_RATIOS) else None
    if valid_ratio:
        prompt_text = f"{prompt_text} (Aspect ratio: {valid_ratio})"
    if transparent:
        prompt_text = f"{prompt_text} (Isolated game sprite on a clean transparent alpha background)"
    input_blocks.append({"type": "text", "text": prompt_text})
    gc_parts.append({"text": prompt_text})

    last_err = "Try again later"
    last_status = 502
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(90.0, connect=20.0)) as client:
            # Path A: Interactions REST API
            for idx, cand_model in enumerate(candidates):
                body: dict[str, Any] = {
                    "model": cand_model,
                    "input": input_blocks,
                }
                if cand_model == "gemini-nano-banana-3" and (transparent or valid_ratio):
                    rf: dict[str, Any] = {"type": "image", "mime_type": "image/png"}
                    if transparent:
                        rf["background"] = "transparent"
                    if valid_ratio:
                        rf["aspect_ratio"] = valid_ratio
                    body["response_format"] = rf
                elif valid_ratio:
                    body["generation_config"] = {"image_config": {"aspect_ratio": valid_ratio}}

                resp = await client.post(
                    f"{gemini_api_base}/interactions",
                    headers={
                        "x-goog-api-key": api_key,
                        "Content-Type": "application/json",
                        "Api-Revision": API_REVISION_HEADER,
                    },
                    json=body,
                )
                if resp.status_code == 429:
                    raise HTTPException(429, "Gemini API rate limit reached while generating image")
                if resp.status_code < 400:
                    extracted = _extract_interaction_media(resp.json(), "image", "image/png")
                    if extracted:
                        return extracted
                    last_err = f"{cand_model} returned no image payload"
                    continue

                last_status = resp.status_code
                try:
                    last_err = resp.json().get("error", {}).get("message", "") or f"HTTP {resp.status_code}"
                except Exception:
                    last_err = f"HTTP {resp.status_code}"
                if resp.status_code in {400, 404, 422, 500, 503} and idx + 1 < len(candidates):
                    logger.info("Nano Banana fallback from %s (%s) -> %s", cand_model, resp.status_code, candidates[idx + 1])
                    continue
                break

            # Path B: Standard :generateContent native image fallback (supports Nano Banana 3/2.1, 3.1-flash-image, 2.5-flash-image)
            if last_status in {400, 404, 422, 500, 502, 503}:
                gc_candidates = list(
                    dict.fromkeys([*candidates, "gemini-3.1-flash-image", "gemini-2.5-flash-image"])
                )
                for gc_model in gc_candidates:
                    gen_cfg: dict[str, Any] = {"responseModalities": ["TEXT", "IMAGE"]}
                    img_cfg: dict[str, Any] = {}
                    if valid_ratio:
                        img_cfg["aspectRatio"] = valid_ratio
                    if transparent and gc_model == "gemini-nano-banana-3":
                        img_cfg["background"] = "transparent"
                    if img_cfg:
                        gen_cfg["imageConfig"] = img_cfg
                    gc_body = {
                        "contents": [{"role": "user", "parts": gc_parts}],
                        "generationConfig": gen_cfg,
                    }
                    fb_resp = await client.post(
                        f"{gemini_api_base}/models/{gc_model}:generateContent",
                        headers={"x-goog-api-key": api_key, "Content-Type": "application/json"},
                        json=gc_body,
                    )
                    if fb_resp.status_code == 429:
                        raise HTTPException(429, "Gemini API rate limit reached while generating image")
                    if fb_resp.status_code < 400:
                        extracted = _extract_interaction_media(fb_resp.json(), "image", "image/png")
                        if extracted:
                            return extracted
                    else:
                        last_status = fb_resp.status_code
                        try:
                            last_err = fb_resp.json().get("error", {}).get("message", "") or f"HTTP {fb_resp.status_code}"
                        except Exception:
                            last_err = f"HTTP {fb_resp.status_code}"
    except HTTPException:
        raise
    except httpx.TimeoutException:
        raise HTTPException(504, "Image generation timed out waiting for Gemini")
    except httpx.HTTPError:
        raise HTTPException(502, "Could not connect to Gemini for image generation")

    raise HTTPException(502, f"Image generation failed ({last_status}): {last_err}")


async def generate_tts_gemini(
    api_key: str,
    gemini_api_base: str,
    text: str,
    voice: str = "Kore",
    style: str = "clear and expressive",
    model: str = "gemini-3.8-flash-tts",
) -> tuple[bytes, str]:
    """Generate playable WAV voice audio via Gemini TTS Interactions REST API with :generateContent + PCM-to-WAV fallback."""
    clean_model = normalize_model_id(model) or "gemini-3.8-flash-tts"
    if not re.fullmatch(r"[a-zA-Z0-9._-]{3,100}", clean_model) or ".." in clean_model:
        raise HTTPException(400, "Invalid speech synthesis model identifier")
    safe_voice = re.sub(r"[^A-Za-z0-9_-]", "", voice or "Kore") or "Kore"
    clean_style = (style or "clear and expressive").strip()[:120]
    clean_text = text.strip()

    interactions_body = {
        "model": clean_model,
        "input": [
            {
                "type": "user_input",
                "content": [
                    {
                        "type": "text",
                        "text": clean_text,
                        "annotations": [
                            {
                                "type": "speech_metadata",
                                "style": clean_style,
                            }
                        ],
                    }
                ],
            }
        ],
        "response_format": {"type": "audio"},
        "generation_config": {
            "speech_config": [{"voice": safe_voice}],
        },
    }

    last_status = 502
    last_err = "Try again later"
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(60.0, connect=20.0)) as client:
            # Path A: Interactions REST API
            resp = await client.post(
                f"{gemini_api_base}/interactions",
                headers={
                    "x-goog-api-key": api_key,
                    "Content-Type": "application/json",
                    "Api-Revision": API_REVISION_HEADER,
                },
                json=interactions_body,
            )
            if resp.status_code == 429:
                raise HTTPException(429, "Gemini API rate limit reached while generating speech")
            if resp.status_code < 400:
                extracted = _extract_interaction_media(resp.json(), "audio", "audio/wav")
                if extracted:
                    return _ensure_wav_bytes(extracted[0], extracted[1])
            else:
                last_status = resp.status_code
                try:
                    last_err = resp.json().get("error", {}).get("message", "") or f"HTTP {resp.status_code}"
                except Exception:
                    last_err = f"HTTP {resp.status_code}"

            # Path B: Standard :generateContent AUDIO fallback across TTS models (auto-wraps raw L16 PCM in a valid WAV header!)
            tts_fallback_models = list(dict.fromkeys([clean_model, "gemini-3.8-flash-tts", "gemini-3.1-flash-tts", "gemini-2.5-flash-preview-tts"]))
            for tts_mod in tts_fallback_models:
                gc_body = {
                    "contents": [
                        {
                            "role": "user",
                            "parts": [
                                {
                                    "text": f"Speak in a {clean_style} tone: {clean_text}" if "2.5" in tts_mod else clean_text,
                                }
                            ],
                        }
                    ],
                    "generationConfig": {
                        "responseModalities": ["AUDIO"],
                        "speechConfig": {
                            "voiceConfig": {
                                "prebuiltVoiceConfig": {"voiceName": safe_voice},
                            }
                        },
                    },
                }
                fb_resp = await client.post(
                    f"{gemini_api_base}/models/{tts_mod}:generateContent",
                    headers={"x-goog-api-key": api_key, "Content-Type": "application/json"},
                    json=gc_body,
                )
                if fb_resp.status_code == 429:
                    raise HTTPException(429, "Gemini API rate limit reached while generating speech")
                if fb_resp.status_code < 400:
                    extracted = _extract_interaction_media(fb_resp.json(), "audio", "audio/wav")
                    if extracted:
                        return _ensure_wav_bytes(extracted[0], extracted[1])
                else:
                    last_status = fb_resp.status_code
                    try:
                        last_err = fb_resp.json().get("error", {}).get("message", "") or f"HTTP {fb_resp.status_code}"
                    except Exception:
                        last_err = f"HTTP {fb_resp.status_code}"
    except HTTPException:
        raise
    except httpx.TimeoutException:
        raise HTTPException(504, "Speech generation timed out waiting for Gemini")
    except httpx.HTTPError:
        raise HTTPException(502, "Could not connect to Gemini for speech generation")

    raise HTTPException(502, f"Speech generation failed ({last_status}): {last_err}")
