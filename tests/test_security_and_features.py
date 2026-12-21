"""Comprehensive security, bug-regression, Gemini 3.x compliance, and feature test suite."""
from __future__ import annotations

import asyncio
import base64
import copy
import io
import json
import tempfile
import wave
from pathlib import Path
from unittest.mock import patch

import httpx
import pytest
import pytest_asyncio
from cryptography.fernet import Fernet

from backend import app as service
from backend.ai_tools import (
    _ensure_wav_bytes,
    _is_public_ip,
    analyze_project_diagnostics,
    apply_search_replace,
    build_thinking_config,
    extract_project_outline,
    normalize_model_id,
    normalize_waterfall,
    safe_url_fetch,
)
from backend.ai_providers import (
    CanonicalTool,
    anthropic_history_supports_thinking,
    build_available_agents_catalog,
    build_openai_reasoning_config,
    canonical_history_to_anthropic,
    canonical_history_to_gemini,
    canonical_history_to_openai,
    claude_safe_max_tokens,
    default_waterfall_for_connected_providers,
    format_tools_for_provider,
    is_openai_chat_model,
    parse_provider_model,
    pick_model_for_tier,
    rank_openai_model,
)
from backend.security import KeyCipher, build_sandbox_bridge_html, client_ip, safe_relative_path


class CapturingMockClient:
    """Mock httpx client capturing Gemini requests to verify dynamic model discovery, Antigravity & thinkingConfig."""
    last_requests: list[dict] = []
    call_index: int = 0
    mode: str = "simple"

    def __init__(self, *args, **kwargs): pass
    async def __aenter__(self): return self
    async def __aexit__(self, *args): return None
    async def aclose(self): return None

    async def get(self, url, **kwargs):
        params = kwargs.get("params") or {}
        if "api.openai.com" in url and url.endswith("/models"):
            return httpx.Response(200, json={
                "object": "list",
                "data": [
                    {"id": "gpt-6.3-astra", "object": "model", "created": 1796000000, "owned_by": "openai"},
                    {"id": "gpt-6.2-sol", "object": "model", "created": 1794000000, "owned_by": "openai"},
                    {"id": "gpt-6-luna", "object": "model", "created": 1790000000, "owned_by": "openai"},
                    {"id": "gpt-5.4", "object": "model", "created": 1785000000, "owned_by": "openai"},
                    {"id": "o3", "object": "model", "created": 1750000000, "owned_by": "openai"},
                    {"id": "gpt-image-2.6-sunburst", "object": "model", "created": 1796000000, "owned_by": "openai"},
                    {"id": "gpt-audio-1.5", "object": "model", "created": 1791000000, "owned_by": "openai"},
                    {"id": "gpt-realtime-1.5", "object": "model", "created": 1791000000, "owned_by": "openai"},
                    {"id": "text-embedding-3-large", "object": "model", "created": 1706000000, "owned_by": "openai"},
                    {"id": "tts-1", "object": "model", "created": 1700000000, "owned_by": "openai"},
                    {"id": "whisper-1", "object": "model", "created": 1680000000, "owned_by": "openai"},
                    {"id": "omni-moderation-latest", "object": "model", "created": 1720000000, "owned_by": "openai"},
                    {"id": "sora-2", "object": "model", "created": 1780000000, "owned_by": "openai"},
                ],
            })
        if "anthropic.com" in url:
            if params.get("after_id") == "claude-sonnet-5-5":
                return httpx.Response(200, json={
                    "data": [
                        {"type": "model", "id": "claude-haiku-5-5", "display_name": "Claude Haiku 5.5", "created_at": "2026-09-22T00:00:00Z"},
                        {"type": "model", "id": "claude-3-7-sonnet-20250219", "display_name": "Claude 3.7 Sonnet", "created_at": "2025-02-19T00:00:00Z"},
                    ],
                    "has_more": False,
                    "first_id": "claude-haiku-5-5",
                    "last_id": "claude-3-7-sonnet-20250219",
                })
            return httpx.Response(200, json={
                "data": [
                    {"type": "model", "id": "claude-opus-5-5", "display_name": "Claude Opus 5.5", "created_at": "2026-09-22T00:00:00Z"},
                    {"type": "model", "id": "claude-sonnet-5-5", "display_name": "Claude Sonnet 5.5", "created_at": "2026-09-22T00:00:00Z"},
                ],
                "has_more": True,
                "first_id": "claude-opus-5-5",
                "last_id": "claude-sonnet-5-5",
            })
        if params.get("pageToken") == "page-2":
            return httpx.Response(200, json={
                "models": [
                    {"name": "models/gemini-9.9-ultra", "displayName": "Gemini 9.9 Ultra", "supportedGenerationMethods": ["generateContent"], "inputTokenLimit": 2000000, "thinking": True},
                    {"name": "models/gemma-4-31b-it", "displayName": "Gemma 4 31B", "supportedGenerationMethods": ["generateContent"]},
                    {"name": "models/imagen-4.0-generate", "displayName": "Imagen 4", "supportedGenerationMethods": ["generateContent"]},
                ]
            })
        return httpx.Response(200, json={
            "models": [
                {"name": "models/gemini-2.5-pro", "displayName": "Gemini 2.5 Pro", "supportedGenerationMethods": ["generateContent"], "inputTokenLimit": 1048576, "thinking": True},
                {"name": "models/gemini-2.5-flash", "displayName": "Gemini 2.5 Flash", "supportedGenerationMethods": ["generateContent"]},
                {"name": "models/gemini-3.8-flash", "displayName": "Gemini 3.8 Flash", "supportedGenerationMethods": ["generateContent"], "inputTokenLimit": 1048576, "thinking": True},
                {"name": "models/gemini-3.8-flash-tts", "displayName": "Gemini 3.8 Flash TTS", "supportedGenerationMethods": ["generateContent"]},
                {"name": "models/text-embedding-004", "displayName": "Text Embedding", "supportedGenerationMethods": ["embedContent"]},
            ],
            "nextPageToken": "page-2",
        })

    async def post(self, url, **kwargs):
        CapturingMockClient.last_requests.append({"url": url, "json": copy.deepcopy(kwargs.get("json"))})
        if "api.openai.com" in url:
            body = kwargs.get("json") or {}
            if url.endswith("/images/generations") or url.endswith("/images/edits"):
                png_b64 = base64.b64encode(b"\x89PNG\r\n\x1a\nopenai-gpt-image-png").decode()
                return httpx.Response(200, json={"data": [{"b64_json": png_b64}]})
            if url.endswith("/chat/completions"):
                wav_b64 = base64.b64encode(b"RIFF\x24\x00\x00\x00WAVEfmt_oai_audio").decode()
                return httpx.Response(200, json={
                    "id": "chatcmpl_audio_1",
                    "choices": [{"message": {"role": "assistant", "audio": {"id": "aud_1", "data": wav_b64, "transcript": "Level up!"}}}],
                })
            if url.endswith("/audio/speech"):
                return httpx.Response(200, content=b"RIFF\x24\x00\x00\x00WAVEfmt_oai_tts")
            if url.endswith("/responses"):
                model = body.get("model", "gpt-6.3-astra")
                tools = body.get("tools") or []
                if any(isinstance(t, dict) and t.get("type") == "web_search" for t in tools):
                    return httpx.Response(200, json={
                        "id": "resp_search_1",
                        "status": "completed",
                        "output_text": "WebGL2 instanced rendering uses drawArraysInstanced for high-FPS sprites.",
                        "output": [{
                            "type": "message",
                            "role": "assistant",
                            "content": [{
                                "type": "output_text",
                                "text": "WebGL2 instanced rendering uses drawArraysInstanced for high-FPS sprites.",
                                "annotations": [{
                                    "type": "url_citation",
                                    "url": "https://developer.mozilla.org/en-US/docs/Web/API/WebGL2RenderingContext",
                                    "title": "MDN WebGL2RenderingContext",
                                }],
                            }],
                        }],
                        "usage": {"input_tokens": 60, "output_tokens": 25},
                    })
                return httpx.Response(200, json={
                    "id": "resp_mock_01",
                    "status": "completed",
                    "model": model,
                    "output": [{
                        "type": "message",
                        "role": "assistant",
                        "phase": "final_answer",
                        "content": [{"type": "output_text", "text": f"OpenAI ({model}) specialist review: use spatial hash grid and pooled particles."}],
                    }],
                    "usage": {"input_tokens": 90, "output_tokens": 35},
                })
        if "anthropic.com" in url and url.endswith("/messages"):
            body = kwargs.get("json") or {}
            model = body.get("model", "claude-sonnet-5-5")
            return httpx.Response(200, json={
                "id": "msg_mock_01",
                "type": "message",
                "role": "assistant",
                "model": model,
                "content": [{"type": "text", "text": f"Claude ({model}) specialist review: use fixed-timestep accumulator and clean module split."}],
                "stop_reason": "end_turn",
                "usage": {"input_tokens": 120, "output_tokens": 45},
            })
        if CapturingMockClient.mode == "tts_fallback_pcm":
            if url.endswith("/interactions"):
                return httpx.Response(404, json={"error": {"message": "Interactions TTS unavailable"}})
            if url.endswith(":generateContent") and "tts" in url:
                raw_pcm = b"\x00\x01\xff\x7f" * 120  # 480 bytes of raw 16-bit L16 PCM (no RIFF header)
                pcm_b64 = base64.b64encode(raw_pcm).decode()
                return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"inlineData": {"mimeType": "audio/L16;codec=pcm;rate=24000", "data": pcm_b64}}]}}]})
        if CapturingMockClient.mode == "image_fallback_gc":
            if url.endswith("/interactions"):
                return httpx.Response(404, json={"error": {"message": "Interactions endpoint unavailable"}})
            if url.endswith(":generateContent"):
                png_b64 = base64.b64encode(b"\x89PNG\r\n\x1a\ngc-fallback-png").decode()
                return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"inlineData": {"mimeType": "image/png", "data": png_b64}}]}}]})
        if CapturingMockClient.mode == "tts_fallback_gc":
            if url.endswith("/interactions"):
                return httpx.Response(400, json={"error": {"message": "Interactions TTS schema unsupported on key"}})
            if url.endswith(":generateContent") and "tts" in url:
                wav_b64 = base64.b64encode(b"RIFF\x24\x00\x00\x00WAVEfmt_gc").decode()
                return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"inlineData": {"mimeType": "audio/wav", "data": wav_b64}}]}}]})
        if CapturingMockClient.mode == "nano_banana_fallback" and url.endswith("/interactions"):
            model = (kwargs.get("json") or {}).get("model", "")
            if model == "gemini-nano-banana-3":
                return httpx.Response(404, json={"error": {"message": "gemini-nano-banana-3 not enabled on key"}})
            png_b64 = base64.b64encode(b"\x89PNG\r\n\x1a\nfallback-2.1").decode()
            return httpx.Response(200, json={"steps": [{"type": "model_output", "content": [{"type": "image", "data": png_b64, "mime_type": "image/png"}]}]})
        if url.endswith("/interactions"):
            model = (kwargs.get("json") or {}).get("model", "")
            if "tts" in model:
                wav_b64 = base64.b64encode(b"RIFF\x24\x00\x00\x00WAVEfmt ").decode()
                return httpx.Response(200, json={"steps": [{"type": "model_output", "content": [{"type": "audio", "data": wav_b64, "mime_type": "audio/wav"}]}]})
            png_b64 = base64.b64encode(b"\x89PNG\r\n\x1a\nfake-png").decode()
            return httpx.Response(200, json={"steps": [{"type": "model_output", "content": [{"type": "image", "data": png_b64, "mime_type": "image/png"}]}]})
        return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"text": "OK"}]}}]})

    def stream(self, method, url, **kwargs):
        CapturingMockClient.last_requests.append({"url": url, "json": copy.deepcopy(kwargs.get("json"))})
        idx = CapturingMockClient.call_index
        CapturingMockClient.call_index += 1
        return _MockStream(CapturingMockClient.mode, idx, url=url, req_json=kwargs.get("json") or {})


class _MockStream:
    def __init__(self, mode: str, idx: int, url: str = "", req_json: dict | None = None):
        self.mode = mode
        self.idx = idx
        self.url = url
        self.req_json = req_json or {}
        if (
            mode == "openai_solo_antigravity_vision_and_tools"
            and "api.openai.com" in url
            and isinstance(self.req_json.get("reasoning"), dict)
            and self.req_json["reasoning"].get("summary")
            and idx == 0
        ):
            self.status_code = 400
        elif mode == "three_way_waterfall_openai_429_claude_529_gemini_200" and "api.openai.com" in url and idx == 1:
            self.status_code = 429
        elif (
            (mode == "claude_529_to_gemini_waterfall" and "anthropic.com" in url)
            or (mode == "claude_tool_then_529_to_gemini" and "anthropic.com" in url and idx == 1)
            or (mode == "three_way_waterfall_openai_429_claude_529_gemini_200" and "anthropic.com" in url)
        ):
            self.status_code = 529
        else:
            self.status_code = 200
    async def __aenter__(self): return self
    async def __aexit__(self, *args): return None
    async def aread(self):
        if self.status_code == 400:
            return json.dumps({"error": {"type": "invalid_request_error", "message": "Your organization must be verified to generate reasoning summaries."}}).encode()
        if self.status_code == 429:
            return json.dumps({"error": {"type": "rate_limit_exceeded", "message": "Rate limit reached for OpenAI"}}).encode()
        if self.status_code == 529:
            return json.dumps({"error": {"type": "overloaded_error", "message": "Anthropic overloaded"}}).encode()
        return b""
    async def aiter_lines(self):
        if "api.openai.com" in self.url:
            if self.mode == "openai_solo_antigravity_vision_and_tools" and self.idx == 1:
                events = [
                    {"type": "response.created", "response": {"id": "resp_oai_1"}},
                    {"type": "response.reasoning_summary_text.delta", "delta": "Planning edits, sprites, voice audio, web search, and vision playtest."},
                    {"type": "response.output_item.done", "item": {
                        "type": "reasoning",
                        "id": "rs_001",
                        "summary": [{"type": "summary_text", "text": "Planning edits, sprites, voice audio, web search, and vision playtest."}],
                        "encrypted_content": "ENC_OAI_REASONING_001",
                    }},
                    {"type": "response.output_item.done", "item": {
                        "type": "function_call",
                        "id": "fc_1",
                        "call_id": "call_oai_edit_1",
                        "name": "edit_file",
                        "arguments": json.dumps({"path": "app.js", "search": "Yulya Studio project ready!", "replace": "OpenAI Responses Active!"}),
                    }},
                    {"type": "response.output_item.done", "item": {
                        "type": "function_call",
                        "id": "fc_2",
                        "call_id": "call_oai_img_2",
                        "name": "generate_image_asset",
                        "arguments": json.dumps({"path": "assets/oai_ship.png", "prompt": "retro neon starfighter", "transparent": True}),
                    }},
                    {"type": "response.output_item.done", "item": {
                        "type": "function_call",
                        "id": "fc_3",
                        "call_id": "call_oai_aud_3",
                        "name": "generate_audio_asset",
                        "arguments": json.dumps({"path": "assets/audio/oai_voice.wav", "text": "Level up!", "voice": "Kore"}),
                    }},
                    {"type": "response.output_item.done", "item": {
                        "type": "function_call",
                        "id": "fc_4",
                        "call_id": "call_oai_srch_4",
                        "name": "search_grounding",
                        "arguments": json.dumps({"query": "WebGL2 instanced sprites"}),
                    }},
                    {"type": "response.output_item.done", "item": {
                        "type": "function_call",
                        "id": "fc_5",
                        "call_id": "call_oai_vis_5",
                        "name": "inspect_game_screen",
                        "arguments": json.dumps({"device_mode": "desktop"}),
                    }},
                    {"type": "response.completed", "response": {
                        "id": "resp_oai_1",
                        "status": "completed",
                        "usage": {
                            "input_tokens": 320,
                            "input_tokens_details": {"cached_tokens": 128},
                            "output_tokens": 140,
                            "output_tokens_details": {"reasoning_tokens": 48},
                        },
                    }},
                ]
                for ev in events:
                    yield f"event: {ev['type']}"
                    yield "data: " + json.dumps(ev)
                return
            if self.mode == "three_way_waterfall_openai_429_claude_529_gemini_200" and self.idx == 0:
                events = [
                    {"type": "response.created", "response": {"id": "resp_wf_0"}},
                    {"type": "response.output_item.done", "item": {
                        "type": "function_call",
                        "id": "fc_wf_1",
                        "call_id": "call_wf_read_1",
                        "name": "read_file",
                        "arguments": json.dumps({"path": "app.js"}),
                    }},
                    {"type": "response.completed", "response": {"id": "resp_wf_0", "status": "completed", "usage": {"input_tokens": 110, "output_tokens": 25}}},
                ]
                for ev in events:
                    yield f"event: {ev['type']}"
                    yield "data: " + json.dumps(ev)
                return
            # Final OpenAI text reply
            events = [
                {"type": "response.created", "response": {"id": "resp_oai_done"}},
                {"type": "response.output_text.delta", "delta": "OpenAI Responses finished and verified everything cleanly!"},
                {"type": "response.output_item.done", "item": {
                    "type": "message",
                    "role": "assistant",
                    "phase": "final_answer",
                    "content": [{"type": "output_text", "text": "OpenAI Responses finished and verified everything cleanly!"}],
                }},
                {"type": "response.completed", "response": {"id": "resp_oai_done", "status": "completed", "usage": {"input_tokens": 260, "output_tokens": 30}}},
            ]
            for ev in events:
                yield f"event: {ev['type']}"
                yield "data: " + json.dumps(ev)
            return
        if "anthropic.com" in self.url:
            if self.mode == "claude_plus_openai_no_gemini" and self.idx == 0:
                events = [
                    {"type": "message_start", "message": {"id": "msg_co_1", "role": "assistant", "usage": {"input_tokens": 260, "output_tokens": 1}}},
                    {"type": "content_block_start", "index": 0, "content_block": {"type": "tool_use", "id": "toolu_co_img", "name": "generate_image_asset", "input": {}}},
                    {"type": "content_block_delta", "index": 0, "delta": {"type": "input_json_delta", "partial_json": json.dumps({"path": "assets/co_hero.png", "prompt": "mecha pilot sprite", "transparent": True})}},
                    {"type": "content_block_stop", "index": 0},
                    {"type": "content_block_start", "index": 1, "content_block": {"type": "tool_use", "id": "toolu_co_aud", "name": "generate_audio_asset", "input": {}}},
                    {"type": "content_block_delta", "index": 1, "delta": {"type": "input_json_delta", "partial_json": json.dumps({"path": "assets/audio/co_go.wav", "text": "Launch sequence!", "voice": "echo"})}},
                    {"type": "content_block_stop", "index": 1},
                    {"type": "content_block_start", "index": 2, "content_block": {"type": "tool_use", "id": "toolu_co_srch", "name": "search_grounding", "input": {}}},
                    {"type": "content_block_delta", "index": 2, "delta": {"type": "input_json_delta", "partial_json": json.dumps({"query": "WebGL2 instanced sprites"})}},
                    {"type": "content_block_stop", "index": 2},
                    {"type": "content_block_start", "index": 3, "content_block": {"type": "tool_use", "id": "toolu_co_del", "name": "delegate_agent_task", "input": {}}},
                    {"type": "content_block_delta", "index": 3, "delta": {"type": "input_json_delta", "partial_json": json.dumps({"agent_id": "architect", "task": "Optimize particle pool", "target_model": "openai"})}},
                    {"type": "content_block_stop", "index": 3},
                    {"type": "message_delta", "delta": {"stop_reason": "tool_use"}, "usage": {"output_tokens": 95}},
                    {"type": "message_stop"},
                ]
                for ev in events:
                    yield f"event: {ev['type']}"
                    yield "data: " + json.dumps(ev)
                return
            if self.mode == "claude_only_antigravity_vision" and self.idx == 0:
                events = [
                    {"type": "message_start", "message": {"id": "msg_c0", "role": "assistant", "usage": {"input_tokens": 210, "cache_creation_input_tokens": 50, "output_tokens": 1}}},
                    {"type": "content_block_start", "index": 0, "content_block": {"type": "thinking", "thinking": ""}},
                    {"type": "content_block_delta", "index": 0, "delta": {"type": "thinking_delta", "thinking": "Checking app.js and inspecting live canvas."}},
                    {"type": "content_block_delta", "index": 0, "delta": {"type": "signature_delta", "signature": "CLAUDE_SIG_XYZ789"}},
                    {"type": "content_block_stop", "index": 0},
                    {"type": "content_block_start", "index": 1, "content_block": {"type": "tool_use", "id": "toolu_edit_1", "name": "edit_file", "input": {}}},
                    {"type": "content_block_delta", "index": 1, "delta": {"type": "input_json_delta", "partial_json": json.dumps({"path": "app.js", "search": "Yulya Studio project ready!", "replace": "Claude Antigravity Active!"})}},
                    {"type": "content_block_stop", "index": 1},
                    {"type": "content_block_start", "index": 2, "content_block": {"type": "tool_use", "id": "toolu_vis_2", "name": "inspect_game_screen", "input": {}}},
                    {"type": "content_block_delta", "index": 2, "delta": {"type": "input_json_delta", "partial_json": '{"device_mode":"desktop"}'}},
                    {"type": "content_block_stop", "index": 2},
                    {"type": "message_delta", "delta": {"stop_reason": "tool_use"}, "usage": {"output_tokens": 95}},
                    {"type": "message_stop"},
                ]
                for ev in events:
                    yield f"event: {ev['type']}"
                    yield "data: " + json.dumps(ev)
                return
            if self.mode == "claude_cross_ai_with_gemini" and self.idx == 0:
                events = [
                    {"type": "message_start", "message": {"id": "msg_c1", "role": "assistant", "usage": {"input_tokens": 300, "output_tokens": 1}}},
                    {"type": "content_block_start", "index": 0, "content_block": {"type": "tool_use", "id": "toolu_nb_1", "name": "generate_image_asset", "input": {}}},
                    {"type": "content_block_delta", "index": 0, "delta": {"type": "input_json_delta", "partial_json": json.dumps({"path": "assets/claude_sprite.png", "prompt": "cyber cat hero", "transparent": True})}},
                    {"type": "content_block_stop", "index": 0},
                    {"type": "content_block_start", "index": 1, "content_block": {"type": "tool_use", "id": "toolu_tts_2", "name": "generate_audio_asset", "input": {}}},
                    {"type": "content_block_delta", "index": 1, "delta": {"type": "input_json_delta", "partial_json": json.dumps({"path": "assets/audio/claude_voice.wav", "text": "Mission started!", "voice": "Kore"})}},
                    {"type": "content_block_stop", "index": 1},
                    {"type": "content_block_start", "index": 2, "content_block": {"type": "tool_use", "id": "toolu_srch_3", "name": "search_grounding", "input": {}}},
                    {"type": "content_block_delta", "index": 2, "delta": {"type": "input_json_delta", "partial_json": json.dumps({"query": "WebGL2 instanced rendering"})}},
                    {"type": "content_block_stop", "index": 2},
                    {"type": "content_block_start", "index": 3, "content_block": {"type": "tool_use", "id": "toolu_del_4", "name": "delegate_agent_task", "input": {}}},
                    {"type": "content_block_delta", "index": 3, "delta": {"type": "input_json_delta", "partial_json": json.dumps({"agent_id": "gameplay_engineer", "task": "Verify jump gravity math", "target_model": "gemini"})}},
                    {"type": "content_block_stop", "index": 3},
                    {"type": "message_delta", "delta": {"stop_reason": "tool_use"}, "usage": {"output_tokens": 110}},
                    {"type": "message_stop"},
                ]
                for ev in events:
                    yield f"event: {ev['type']}"
                    yield "data: " + json.dumps(ev)
                return
            if self.mode == "claude_max_tokens_mid_tool_use" and self.idx == 0:
                events = [
                    {"type": "message_start", "message": {"id": "msg_mt0", "role": "assistant", "usage": {"input_tokens": 120, "output_tokens": 1}}},
                    {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
                    {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "Starting edit before token limit..."}},
                    {"type": "content_block_stop", "index": 0},
                    {"type": "content_block_start", "index": 1, "content_block": {"type": "tool_use", "id": "toolu_trunc_1", "name": "write_file", "input": {}}},
                    {"type": "content_block_delta", "index": 1, "delta": {"type": "input_json_delta", "partial_json": '{"path":"app.js","content":"truncated'}},
                    {"type": "content_block_stop", "index": 1},
                    {"type": "message_delta", "delta": {"stop_reason": "max_tokens"}, "usage": {"output_tokens": 8192}},
                    {"type": "message_stop"},
                ]
                for ev in events:
                    yield f"event: {ev['type']}"
                    yield "data: " + json.dumps(ev)
                return
            if self.mode == "claude_tool_then_529_to_gemini":
                if self.idx == 0:
                    events = [
                        {"type": "message_start", "message": {"id": "msg_wf0", "role": "assistant", "usage": {"input_tokens": 150, "output_tokens": 1}}},
                        {"type": "content_block_start", "index": 0, "content_block": {"type": "tool_use", "id": "toolu_rd_1", "name": "read_file", "input": {}}},
                        {"type": "content_block_delta", "index": 0, "delta": {"type": "input_json_delta", "partial_json": '{"path":"app.js"}'}},
                        {"type": "content_block_stop", "index": 0},
                        {"type": "message_delta", "delta": {"stop_reason": "tool_use"}, "usage": {"output_tokens": 30}},
                        {"type": "message_stop"},
                    ]
                    for ev in events:
                        yield f"event: {ev['type']}"
                        yield "data: " + json.dumps(ev)
                    return
            # Final Claude text reply
            events = [
                {"type": "message_start", "message": {"id": "msg_done", "role": "assistant", "usage": {"input_tokens": 180, "output_tokens": 1}}},
                {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
                {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "Claude finished and verified everything cleanly!"}},
                {"type": "content_block_stop", "index": 0},
                {"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 22}},
                {"type": "message_stop"},
            ]
            for ev in events:
                yield f"event: {ev['type']}"
                yield "data: " + json.dumps(ev)
            return
        if self.mode == "gemini_consults_claude" and self.idx == 0:
            payload = {
                "candidates": [{
                    "content": {
                        "parts": [
                            {"functionCall": {"name": "list_available_agents", "args": {}}},
                            {"functionCall": {"name": "delegate_agent_task", "args": {"agent_id": "architect", "task": "Review module layout", "target_model": "anthropic"}}},
                        ]
                    }
                }]
            }
            yield "data: " + json.dumps(payload)
            yield "data: [DONE]"
            return
        if self.mode == "edit_with_thought_sig" and self.idx == 0:
            payload = {
                "candidates": [{
                    "content": {
                        "parts": [
                            {"thought": True, "text": "Patching app.js cleanly", "thoughtSignature": "ENC_SIG_ABC123"},
                            {"functionCall": {"name": "edit_file", "args": {"path": "app.js", "search": "Yulya Studio project ready!", "replace": "Patched cleanly!"}}},
                        ]
                    }
                }]
            }
            yield "data: " + json.dumps(payload)
        elif self.mode == "inspect_vision" and self.idx == 0:
            payload = {"candidates": [{"content": {"parts": [{"functionCall": {"name": "inspect_game_screen", "args": {"device_mode": "desktop"}}}]}}]}
            yield "data: " + json.dumps(payload)
        elif self.mode == "antigravity_power_tools" and self.idx == 0:
            payload = {
                "candidates": [{
                    "content": {
                        "parts": [
                            {"thought": True, "text": "Batch patching + creating art & voice assets", "thoughtSignature": "AG_SIG_99"},
                            {"functionCall": {"name": "batch_edit_files", "args": {"edits": [{"path": "app.js", "search": "Patched cleanly!", "replace": "Antigravity upgraded!"}]}}},
                            {"functionCall": {"name": "generate_image_asset", "args": {"path": "assets/boss.png", "prompt": "neon dragon boss sprite", "aspect_ratio": "1:1"}}},
                            {"functionCall": {"name": "generate_audio_asset", "args": {"path": "assets/audio/go.wav", "text": "Ready, go!", "voice": "Kore"}}},
                            {"functionCall": {"name": "read_file_lines", "args": {"path": "index.html", "start_line": 1, "end_line": 10}}},
                            {"functionCall": {"name": "regex_search", "args": {"pattern": "Antigravity"}}},
                            {"functionCall": {"name": "list_assets", "args": {}}},
                            {"functionCall": {"name": "check_project_diagnostics", "args": {}}},
                            {"functionCall": {"name": "update_project_metadata", "args": {"description": "Upgraded by chat tools!", "genre": "ACTION"}}},
                        ]
                    }
                }]
            }
            yield "data: " + json.dumps(payload)
        elif self.mode == "multi_agent_tools" and self.idx == 0:
            payload = {
                "candidates": [{
                    "content": {
                        "parts": [
                            {"functionCall": {"name": "get_project_outline", "args": {}}},
                            {"functionCall": {"name": "list_available_agents", "args": {}}},
                            {"functionCall": {"name": "delegate_agent_task", "args": {"agent_id": "shader_graphics", "task": "Design a 60fps starfield shader"}}},
                            {"functionCall": {"name": "delegate_agent_task", "args": {"agent_id": "architect", "task": "Audit architecture", "target_model": "anthropic:claude-sonnet-4-5"}}},
                        ]
                    }
                }]
            }
            yield "data: " + json.dumps(payload)
        elif self.mode == "max_tokens_cascade":
            if self.idx == 0:
                payload = {
                    "candidates": [{
                        "finishReason": "MAX_TOKENS",
                        "content": {"parts": [{"text": "Part 1 of the game code..."}]},
                    }]
                }
                yield "data: " + json.dumps(payload)
            else:
                yield 'data: {"candidates":[{"content":{"parts":[{"text":"Part 2 finished cleanly!"}]}}]}'
        elif self.mode == "create_then_delete_and_transparent_sprite" and self.idx == 0:
            payload = {
                "candidates": [{
                    "content": {
                        "parts": [
                            {"functionCall": {"name": "create_file", "args": {"path": "temp_helper.js", "content": "console.log(1);"}}},
                            {"functionCall": {"name": "delete_file", "args": {"path": "temp_helper.js"}}},
                            {"functionCall": {"name": "generate_image_asset", "args": {"path": "assets/hero.png", "prompt": "pixel knight", "transparent": True, "aspect_ratio": "1:1"}}},
                        ]
                    }
                }]
            }
            yield "data: " + json.dumps(payload)
        elif self.mode == "create_existing_and_binary_guard" and self.idx == 0:
            payload = {
                "candidates": [{
                    "content": {
                        "parts": [
                            {"functionCall": {"name": "create_file", "args": {"path": "app.js", "content": "OVERWRITTEN!"}}},
                            {"functionCall": {"name": "read_file", "args": {"path": "assets/sprite.png"}}},
                            {"functionCall": {"name": "edit_file", "args": {"path": "assets/sprite.png", "search": "a", "replace": "b"}}},
                            {"functionCall": {"name": "delegate_agent_task", "args": {"agent_id": "architect", "task": "Check architecture", "target_model": "anthropic"}}},
                        ]
                    }
                }]
            }
            yield "data: " + json.dumps(payload)
        else:
            yield 'data: {"candidates":[{"content":{"parts":[{"text":"All done!"}]}}]}'
        yield "data: [DONE]"


@pytest_asyncio.fixture
async def clients():
    temp = tempfile.TemporaryDirectory()
    service.store = service.Store()
    service.files_store.s3 = None
    service.files_store.local_root = Path(temp.name).resolve()
    CapturingMockClient.last_requests = []
    CapturingMockClient.call_index = 0
    CapturingMockClient.mode = "simple"

    transport = httpx.ASGITransport(app=service.app)
    app_client = httpx.AsyncClient(transport=transport, base_url="http://testserver")
    app_client2 = httpx.AsyncClient(transport=transport, base_url="http://testserver")
    play_client = httpx.AsyncClient(transport=transport, base_url="http://play.testserver")
    with patch.object(service.httpx, "AsyncClient", CapturingMockClient), patch("backend.ai_tools.httpx.AsyncClient", CapturingMockClient), patch("backend.ai_providers.httpx.AsyncClient", CapturingMockClient):
        yield app_client, app_client2, play_client
    await app_client.aclose()
    await app_client2.aclose()
    await play_client.aclose()
    temp.cleanup()


async def _signup_user(client: httpx.AsyncClient, email: str, username: str | None = None, connect_key: bool = False) -> dict:
    r1 = await client.post("/api/auth/register", json={"email": email, "password": "StrongPassword#2026"})
    assert r1.status_code == 200
    r2 = await client.post("/api/auth/verify-email", json={"email": email, "code": r1.json()["development_code"]})
    assert r2.status_code == 200
    csrf = r2.json()["csrf_token"]
    headers = {"X-CSRF-Token": csrf}
    if username:
        r3 = await client.put("/api/profile/username", headers=headers, json={"username": username})
        assert r3.status_code == 200
    if connect_key:
        r4 = await client.post("/api/keys/gemini", headers=headers, json={"api_key": f"AIzaFakeKey_{email}_123456"})
        assert r4.status_code == 200
    return {"csrf": csrf, "headers": headers, "user": r2.json()["user"]}


@pytest.mark.asyncio
async def test_origin_isolation_blocks_account_takeover(clients):
    app_client, _, play_client = clients
    auth = await _signup_user(app_client, "alice@test.dev", username="alice_dev", connect_key=True)
    proj = (await app_client.post("/api/projects", headers=auth["headers"], json={"title": 'Evil"><script>alert(1)</script>', "visibility": "public", "template_id": "canvas-arcade"})).json()["project"]
    pid = proj["id"]
    slug = proj["slug"]

    # 1. Play host MUST block /api/auth/me, /api/projects, and POST mutations
    assert (await play_client.get("/api/auth/me")).status_code == 404
    assert (await play_client.get("/api/projects")).status_code == 404
    assert (await play_client.post("/api/auth/logout")).status_code == 405
    assert "Disallow: /" in (await play_client.get("/robots.txt")).text

    # 2. Studio host MUST block raw user game execution on /api/games and /api/worker/private
    assert (await app_client.get(f"/api/games/alice_dev/{slug}/index.html")).status_code == 403
    assert (await app_client.get(f"/alice_dev/{slug}/app.js")).status_code == 404

    # 3. Studio host returns strict security headers + TrustedHost rejects unknown Host
    me_resp = await app_client.get("/api/auth/me")
    assert me_resp.headers["x-frame-options"] == "DENY"
    assert me_resp.headers["x-content-type-options"] == "nosniff"
    assert "frame-ancestors 'none'" in me_resp.headers["content-security-policy"]
    assert "base-uri 'self';" in me_resp.headers["content-security-policy"]
    assert "base-uri 'self' http://play.testserver" not in me_resp.headers["content-security-policy"]
    bad_host = await app_client.get("/api/health", headers={"Host": "evil-phish.example"})
    assert bad_host.status_code == 400

    # 4. Play host serves game HTML with escaped title (SEC-03), origin-locked postMessage, and strict CSP
    game_resp = await play_client.get(f"/alice_dev/{slug}")
    assert game_resp.status_code == 200
    assert "set-cookie" not in game_resp.headers
    assert "form-action 'none'" in game_resp.headers["content-security-policy"]
    assert "object-src 'none'" in game_resp.headers["content-security-policy"]
    assert game_resp.headers["referrer-policy"] == "no-referrer"
    assert 'content="Evil&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;' in game_resp.text
    assert 'TARGET_ORIGIN = "http://testserver"' in game_resp.text
    assert "postMessage(" in game_resp.text
    assert ", '*')" not in game_resp.text

    # 5. SVG uploaded to project is sandboxed on play origin
    await app_client.put(f"/api/projects/{pid}/files/icon.svg", headers=auth["headers"], json={"content": "<svg onload=alert(1)></svg>"})
    svg_resp = await play_client.get(f"/alice_dev/{slug}/icon.svg")
    assert svg_resp.status_code == 200
    assert "sandbox" in svg_resp.headers["content-security-policy"]

    # 6. /docs MUST NOT be hijacked by FastAPI Swagger UI
    docs_resp = await app_client.get("/docs")
    assert "Swagger UI" not in docs_resp.text


@pytest.mark.asyncio
async def test_concurrent_onboarding_and_key_disconnect_no_sparse_null_crash(clients):
    app_client, c2, _ = clients
    # Two users register WITHOUT choosing usernames yet (used to crash on sparse username=None!)
    u1 = await _signup_user(app_client, "u1@test.dev", username=None, connect_key=False)
    u2 = await _signup_user(c2, "u2@test.dev", username=None, connect_key=False)
    assert u1["user"]["id"] != u2["user"]["id"]
    # Both connect & disconnect keys (used to crash on 2nd disconnect setting api_key_fingerprint=None!)
    await app_client.put("/api/profile/username", headers=u1["headers"], json={"username": "user_one"})
    await c2.put("/api/profile/username", headers=u2["headers"], json={"username": "user_two"})
    await app_client.post("/api/keys/gemini", headers=u1["headers"], json={"api_key": "AIzaKeyOne1234567890"})
    await c2.post("/api/keys/gemini", headers=u2["headers"], json={"api_key": "AIzaKeyTwo1234567890"})
    d1 = await app_client.delete("/api/keys/gemini", headers=u1["headers"])
    d2 = await c2.delete("/api/keys/gemini", headers=u2["headers"])
    assert d1.status_code == 200 and d2.status_code == 200


def test_key_cipher_aes256gcm_rotation_and_legacy_fernet():
    old_secret = "old-secret-material-at-least-32-chars-long"
    new_secret = "new-secret-material-at-least-32-chars-long"
    cipher = KeyCipher(new_secret, previous_secret=old_secret)
    ct = cipher.encrypt("AIzaSuperSecretKey", user_id="user_abc")
    assert ct.startswith("v2:")
    assert cipher.decrypt(ct, user_id="user_abc") == "AIzaSuperSecretKey"
    # Wrong AAD (different user_id) must fail decryption
    with pytest.raises(Exception):
        cipher.decrypt(ct, user_id="user_other")
    # Legacy Fernet ciphertext encrypted with previous_secret decrypts cleanly
    legacy_key = base64.urlsafe_b64encode(__import__("hashlib").sha256(old_secret.encode()).digest())
    legacy_ct = Fernet(legacy_key).encrypt(b"AIzaLegacyKey").decode()
    assert cipher.decrypt(legacy_ct, user_id="user_abc") == "AIzaLegacyKey"


def test_safe_relative_path_rejects_injection_chars():
    assert safe_relative_path("src/App.tsx") == "src/App.tsx"
    for bad in ['bad"quote.js', "bad<tag>.js", "bad'tick.js", "../escape.js", ".env"]:
        with pytest.raises(service.HTTPException):
            safe_relative_path(bad)


@pytest.mark.asyncio
async def test_bug_regressions_llms_at_profile_thumbnail_plays_and_slug(clients):
    app_client, _, _ = clients
    # BUG-01: /llms.txt and /llms-full.txt must not throw NameError(STATIC_DIR)
    assert (await app_client.get("/llms.txt")).status_code == 200
    assert (await app_client.get("/llms-full.txt")).status_code == 200

    auth = await _signup_user(app_client, "bob@test.dev", username="bob_maker", connect_key=True)
    # BUG-02: /api/profiles/@bob_maker works identically to /api/profiles/bob_maker
    assert (await app_client.get("/api/profiles/@bob_maker")).status_code == 200
    assert (await app_client.get("/api/profiles/bob_maker")).status_code == 200

    proj = (await app_client.post("/api/projects", headers=auth["headers"], json={"title": "Neon Run", "visibility": "public", "template_id": "react-ts-tailwind"})).json()["project"]
    pid, slug = proj["id"], proj["slug"]

    # BUG-05: Querying by slug uses canonical project["id"]
    slug_files = await app_client.get(f"/api/projects/{slug}/files")
    assert slug_files.status_code == 200
    assert "App.tsx" in [f["path"] for f in slug_files.json()["files"]]

    # SEC-08: Thumbnail stored via data URI is returned as cached URL in /api/gallery, NOT raw base64
    tiny_png = "data:image/png;base64," + base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"0" * 32).decode()
    up_thumb = await app_client.post(f"/api/projects/{pid}/thumbnail", headers=auth["headers"], json={"thumbnail": tiny_png})
    assert up_thumb.status_code == 200
    gal = (await app_client.get("/api/gallery")).json()["projects"]
    assert gal[0]["thumbnail"].startswith(f"/api/projects/{pid}/thumbnail")
    assert not gal[0]["thumbnail"].startswith("data:image/")
    thumb_bin = await app_client.get(gal[0]["thumbnail"])
    assert thumb_bin.status_code == 200 and thumb_bin.headers["content-type"] == "image/png"
    etag = thumb_bin.headers["etag"]
    assert (await app_client.get(gal[0]["thumbnail"], headers={"If-None-Match": etag})).status_code == 304

    # BUG-03: Play count dedupes repeated rapid calls from same IP
    p1 = await app_client.post(f"/api/games/bob_maker/{slug}/play")
    p2 = await app_client.post(f"/api/games/bob_maker/{slug}/play")
    assert p1.json()["plays"] == 1 and p1.json()["deduped"] is False
    assert p2.json()["plays"] == 1 and p2.json()["deduped"] is True


@pytest.mark.asyncio
async def test_gemini_chat_tools_multimodal_media_and_no_checkpoints(clients):
    app_client, _, _ = clients
    # User-chosen paid/legacy model IDs MUST be preserved verbatim (never force-remapped!)
    assert normalize_model_id("models/gemini-2.5-pro") == "gemini-2.5-pro"
    assert normalize_waterfall(["gemini-2.5-pro", "gemini-3.7-flash", "gemini-3.5-flash-lite"]) == [
        "gemini-2.5-pro", "gemini-3.7-flash", "gemini-3.5-flash-lite"
    ]
    # Adaptive thinkingConfig per generation
    assert build_thinking_config("gemini-3.8-flash", True, False) == {"includeThoughts": True, "thinkingLevel": "high"}
    assert build_thinking_config("gemini-2.5-pro", True, False) == {"includeThoughts": True}
    assert build_thinking_config("gemini-2.0-flash", True, False) is None
    assert build_thinking_config("gemma-4-31b-it", True, False) is None

    # Static diagnostics catches missing assets & invalid JSON cleanly
    diag = analyze_project_diagnostics({"index.html": '<script src="missing.js"></script>', "data.json": "{bad"}, ["index.html", "data.json"])
    assert diag["ok"] is False and diag["error_count"] >= 1 and diag["warning_count"] >= 1

    # SSRF protection in safe_url_fetch blocks localhost & AWS/GCP metadata IPs
    for blocked in ("http://127.0.0.1/secret", "http://localhost:8000/api/health", "http://169.254.169.254/latest/meta-data/", "file:///etc/passwd"):
        with pytest.raises(service.HTTPException):
            await safe_url_fetch(blocked)

    patched, n = apply_search_replace("const x = 1;\nconst y = 2;\n", "const x = 1;", "const x = 42;")
    assert n == 1 and "const x = 42;" in patched

    auth = await _signup_user(app_client, "dev@test.dev", username="dev_pro", connect_key=True)
    proj = (await app_client.post("/api/projects", headers=auth["headers"], json={"title": "AI Test", "visibility": "private"})).json()["project"]
    pid = proj["id"]

    # Checkpoints endpoints MUST be removed (404)
    assert (await app_client.get(f"/api/projects/{pid}/checkpoints")).status_code == 404

    # 1. Build mode: paid/legacy model preserved verbatim + edit_file + user image attachment forwarded + NO checkpoints + NO temperature
    tiny_png = "data:image/png;base64," + base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"0" * 32).decode()
    CapturingMockClient.mode = "edit_with_thought_sig"
    CapturingMockClient.call_index = 0
    CapturingMockClient.last_requests = []
    res = await app_client.post(
        f"/api/projects/{pid}/ai/stream",
        headers=auth["headers"],
        json={"prompt": "Update log text based on this screenshot", "model": "gemini-2.5-pro", "antigravity": True, "mode": "build", "images": [tiny_png]},
    )
    assert res.status_code == 200
    assert "event: checkpoint" not in res.text
    assert len(CapturingMockClient.last_requests) >= 2
    first_req = CapturingMockClient.last_requests[0]
    assert "gemini-2.5-pro" in first_req["url"]  # user's chosen paid model preserved verbatim!
    assert "temperature" not in json.dumps(first_req["json"])
    assert first_req["json"]["generationConfig"]["thinkingConfig"] == {"includeThoughts": True}
    # User image attached as multimodal inlineData!
    assert "inlineData" in json.dumps(first_req["json"]["contents"][-1])
    second_req = CapturingMockClient.last_requests[1]
    assert "ENC_SIG_ABC123" in json.dumps(second_req["json"])  # thoughtSignature preserved!
    assert "Patched cleanly!" in (await app_client.get(f"/api/projects/{pid}/files/app.js")).text

    # 2. Standard Chat (antigravity=False!) ALSO has Nano Banana 2.1 + Gemini 3.8 TTS + batch_edit + diagnostics + inline event: media!
    CapturingMockClient.mode = "antigravity_power_tools"
    CapturingMockClient.call_index = 0
    CapturingMockClient.last_requests = []
    chat_res = await app_client.post(
        f"/api/projects/{pid}/ai/stream",
        headers=auth["headers"],
        json={"prompt": "Generate boss art, voice line, run diagnostics, and update description", "model": "gemini-3.8-flash", "antigravity": False, "mode": "build"},
    )
    assert chat_res.status_code == 200
    assert "event: media" in chat_res.text
    assert '"kind": "image"' in chat_res.text and '"kind": "audio"' in chat_res.text
    assert "Antigravity upgraded!" in (await app_client.get(f"/api/projects/{pid}/files/app.js")).text
    assert (await app_client.get(f"/api/projects/{pid}/files/assets/boss.png")).status_code == 200
    assert (await app_client.get(f"/api/projects/{pid}/files/assets/audio/go.wav")).status_code == 200
    # Persisted media metadata in AI history for inline replay!
    hist = (await app_client.get(f"/api/projects/{pid}/ai/history")).json()["conversations"]
    assert any(len(c.get("media") or []) == 2 for c in hist)

    # 3. Antigravity Auto dynamically resolves newest live model (gemini-9.9-ultra from page 2!) + high thinking + url_fetch
    CapturingMockClient.mode = "simple"
    CapturingMockClient.call_index = 0
    CapturingMockClient.last_requests = []
    ag_res = await app_client.post(f"/api/projects/{pid}/ai/stream", headers=auth["headers"], json={"prompt": "Review architecture", "model": "antigravity-auto", "antigravity": True, "mode": "build"})
    assert ag_res.status_code == 200
    assert "gemini-9.9-ultra" in CapturingMockClient.last_requests[0]["url"]
    assert CapturingMockClient.last_requests[0]["json"]["generationConfig"]["thinkingConfig"] == {"includeThoughts": True, "thinkingLevel": "high"}
    ag_tool_names = [t["name"] for t in CapturingMockClient.last_requests[0]["json"]["tools"][0]["functionDeclarations"]]
    for expected_tool in ("generate_image_asset", "generate_audio_asset", "read_file_lines", "regex_search", "list_assets", "check_project_diagnostics", "evaluate_in_preview", "capture_cover_snapshot", "update_project_metadata", "url_fetch", "search_grounding"):
        assert expected_tool in ag_tool_names

    # 4. Plan mode exposes read-only tools only
    CapturingMockClient.mode = "simple"
    CapturingMockClient.call_index = 0
    CapturingMockClient.last_requests = []
    await app_client.post(f"/api/projects/{pid}/ai/stream", headers=auth["headers"], json={"prompt": "Plan a level system", "model": "gemini-3.8-flash", "mode": "plan"})
    declared_names = [t["name"] for t in CapturingMockClient.last_requests[0]["json"]["tools"][0]["functionDeclarations"]]
    assert "read_file" in declared_names and "read_file_lines" in declared_names and "check_project_diagnostics" in declared_names
    assert "write_file" not in declared_names and "edit_file" not in declared_names and "generate_image_asset" not in declared_names


@pytest.mark.asyncio
async def test_dynamic_models_pagination_sitemap_and_robots(clients):
    app_client, _, play_client = clients
    auth = await _signup_user(app_client, "seo@test.dev", username="seo_dev", connect_key=True)

    # 1. /api/models fetches ALL pages (including newly launched models on page 2) & excludes non-chat models
    m_resp = await app_client.get("/api/models")
    assert m_resp.status_code == 200
    assert m_resp.headers.get("cache-control") == "no-store"
    ids = [m["id"] for m in m_resp.json()["models"]]
    assert ids[0] == "antigravity-auto"
    assert ids[1] == "gemini-9.9-ultra"  # brand-new model on page 2 automatically sorted to top!
    assert "gemini-2.5-pro" in ids and "gemini-2.5-flash" in ids and "gemma-4-31b-it" in ids
    assert "text-embedding-004" not in ids and "imagen-4.0-generate" not in ids and "gemini-3.8-flash-tts" not in ids

    # 2. Public project appears in dynamic /sitemap.xml alongside /@seo_dev profile & core routes
    proj = (await app_client.post("/api/projects", headers=auth["headers"], json={"title": "Galaxy Drift", "visibility": "public"})).json()["project"]
    sm = await app_client.get("/sitemap.xml")
    assert sm.status_code == 200
    assert "/templates</loc>" in sm.text
    assert "/llms.txt</loc>" in sm.text
    assert f"/seo_dev/{proj['slug']}</loc>" in sm.text
    assert "/@seo_dev</loc>" in sm.text
    assert "<lastmod>" in sm.text
    assert (await app_client.head("/sitemap.xml")).status_code == 200

    # 3. /robots.txt properly protects private routes on studio origin and blocks indexing on play origin
    rb = await app_client.get("/robots.txt")
    assert rb.status_code == 200
    assert "Disallow: /*/edit" in rb.text
    assert "Disallow: /__preview/" in rb.text
    assert "Disallow: /settings" in rb.text
    assert "User-agent: OAI-SearchBot" in rb.text
    assert "Sitemap:" in rb.text
    assert (await app_client.head("/robots.txt")).status_code == 200
    play_rb = await play_client.get("/robots.txt")
    assert play_rb.status_code == 200 and "Disallow: /" in play_rb.text


@pytest.mark.asyncio
async def test_community_arcade_and_account_security_lifecycle(clients):
    app_client, _, _ = clients
    creator = await _signup_user(app_client, "creator@test.dev", username="indie_dev", connect_key=True)
    proj = (await app_client.post("/api/projects", headers=creator["headers"], json={"title": "Sky Hopper", "visibility": "public"})).json()["project"]
    pid, slug = proj["id"], proj["slug"]

    # Like, Comment, Leaderboard Score, Abuse Report
    lk = await app_client.post(f"/api/games/indie_dev/{slug}/like", headers=creator["headers"])
    assert lk.status_code == 200 and lk.json()["liked"] is True
    cm = await app_client.post(f"/api/games/indie_dev/{slug}/comments", headers=creator["headers"], json={"body": "Super fun!"})
    assert cm.status_code == 200
    # Authenticated /scores and /report MUST enforce CSRF token (S1-05)
    assert (await app_client.post(f"/api/games/indie_dev/{slug}/scores", json={"score": 950, "player_name": "Ace"})).status_code == 403
    assert (await app_client.post(f"/api/games/indie_dev/{slug}/report", json={"reason": "other", "details": "No CSRF"})).status_code == 403
    sc = await app_client.post(f"/api/games/indie_dev/{slug}/scores", headers=creator["headers"], json={"score": 950, "player_name": "Ace"})
    assert sc.status_code == 200
    lb = await app_client.get(f"/api/games/indie_dev/{slug}/scores")
    assert lb.json()["scores"][0]["score"] == 950
    rp = await app_client.post(f"/api/games/indie_dev/{slug}/report", headers=creator["headers"], json={"reason": "other", "details": "Test report"})
    assert rp.status_code == 200 and rp.json()["reported"] is True

    # Opt-in Remix: blocked by default (403), succeeds when creator enables allow_remix
    assert (await app_client.post(f"/api/games/indie_dev/{slug}/remix", headers=creator["headers"])).status_code == 403
    await app_client.patch(f"/api/projects/{pid}/details", headers=creator["headers"], json={"title": "Sky Hopper", "description": "Jump!", "genre": "ARCADE", "allow_remix": True})
    rmx = await app_client.post(f"/api/games/indie_dev/{slug}/remix", headers=creator["headers"])
    assert rmx.status_code == 200 and "(Remix)" in rmx.json()["project"]["title"]

    # Active sessions, Change password, Forgot/Reset password, GDPR Account Deletion
    sess = await app_client.get("/api/auth/sessions")
    assert sess.status_code == 200 and len(sess.json()["sessions"]) >= 1
    chg = await app_client.post("/api/auth/change-password", headers=creator["headers"], json={"current_password": "StrongPassword#2026", "new_password": "NewStrongPassword#2027"})
    assert chg.status_code == 200
    fp = await app_client.post("/api/auth/forgot-password", json={"email": "creator@test.dev"})
    assert fp.status_code == 200 and fp.json().get("development_code")
    rp_res = await app_client.post("/api/auth/reset-password", json={"email": "creator@test.dev", "code": fp.json()["development_code"], "new_password": "ResetPassword#2028"})
    assert rp_res.status_code == 200
    # Re-login with reset password and permanently delete account
    lg = await app_client.post("/api/auth/login", json={"email": "creator@test.dev", "password": "ResetPassword#2028"})
    assert lg.status_code == 200
    del_acc = await app_client.request("DELETE", "/api/account", headers={"X-CSRF-Token": lg.json()["csrf_token"]}, json={"password": "ResetPassword#2028"})
    assert del_acc.status_code == 200 and del_acc.json()["deleted"] is True
    assert (await app_client.get("/api/auth/me")).status_code == 401


@pytest.mark.asyncio
async def test_multimodal_inspect_game_screen_tool_broker_roundtrip(clients):
    app_client, _, _ = clients
    auth = await _signup_user(app_client, "vision@test.dev", username="vis_dev", connect_key=True)
    proj = (await app_client.post("/api/projects", headers=auth["headers"], json={"title": "Vision Game", "visibility": "private"})).json()["project"]
    pid = proj["id"]

    CapturingMockClient.mode = "inspect_vision"
    CapturingMockClient.call_index = 0
    CapturingMockClient.last_requests = []

    sample_png = "data:image/png;base64," + base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"X" * 64).decode()

    async def responder():
        # Wait until stream registers the vision call_id, then post screenshot back as browser would
        for _ in range(40):
            if service.vision_broker._pending:
                cid = next(iter(service.vision_broker._pending.keys()))
                r = await app_client.post(
                    f"/api/projects/{pid}/ai/tool-result/{cid}",
                    headers=auth["headers"],
                    json={"dataUrl": sample_png, "width": 1280, "height": 720, "consoleErrors": [{"level": "error", "message": "Test err"}], "domElements": [{"tag": "button", "text": "Play"}]},
                )
                assert r.status_code == 200 and r.json()["accepted"] is True
                return
            await asyncio.sleep(0.05)

    resp_task = asyncio.create_task(responder())
    stream_res = await app_client.post(f"/api/projects/{pid}/ai/stream", headers=auth["headers"], json={"prompt": "Inspect my game screen", "model": "gemini-3.8-flash"})
    await resp_task
    assert stream_res.status_code == 200
    assert len(CapturingMockClient.last_requests) >= 2
    second_payload = json.dumps(CapturingMockClient.last_requests[1]["json"])
    assert "inlineData" in second_payload
    assert "Test err" in second_payload
    assert '"visual_attached": true' in second_payload



@pytest.mark.asyncio
async def test_dynamic_seo_og_cards_json_ld_and_xss_escaping(clients):
    app_client, _, _ = clients

    # 1. Static pages get unique self-referencing canonicals, OG images, and proper robots directives
    home_res = await app_client.get("/")
    assert home_res.status_code == 200
    assert 'rel="canonical" href="https://studio.yulya.me/"' in home_res.text
    assert 'property="og:image" content="https://studio.yulya.me/og-home.png"' in home_res.text

    arcade_res = await app_client.get("/arcade")
    assert arcade_res.status_code == 200
    assert 'rel="canonical" href="https://studio.yulya.me/arcade"' in arcade_res.text
    assert 'property="og:image" content="https://studio.yulya.me/og-arcade.png"' in arcade_res.text
    assert '"@type": "CollectionPage"' in arcade_res.text

    login_res = await app_client.get("/login")
    assert login_res.status_code == 200
    assert 'name="robots" content="noindex, nofollow"' in login_res.text

    # 2. Create public creator profile + public game with XSS characters in title and a real PNG thumbnail
    auth = await _signup_user(app_client, "seo_creator@test.dev", username="seo_dev")
    await app_client.put(
        "/api/profile",
        headers=auth["headers"],
        json={"display_name": "Nova <Dev>", "bio": 'Building 3D islands & "shaders"'},
    )
    created = (
        await app_client.post(
            "/api/projects",
            headers=auth["headers"],
            json={"title": "Sky Island", "visibility": "public"},
        )
    ).json()["project"]
    pid = created["id"]
    slug = created["slug"]

    xss_title = 'Sky "><script>alert(1)</script> Island'
    await app_client.patch(
        f"/api/projects/{pid}/details",
        headers=auth["headers"],
        json={"title": xss_title, "description": "Explore floating islands & rings.", "genre": "3D"},
    )
    png_bytes = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
    thumb_data_url = "data:image/png;base64," + base64.b64encode(png_bytes).decode()
    t_res = await app_client.post(
        f"/api/projects/{pid}/thumbnail",
        headers=auth["headers"],
        json={"thumbnail": thumb_data_url},
    )
    assert t_res.status_code == 200

    # 3. Public game page serves dynamic VideoGame JSON-LD, OG image URL, and escapes XSS safely
    game_html = await app_client.get(f"/seo_dev/{slug}")
    assert game_html.status_code == 200
    assert f'rel="canonical" href="https://studio.yulya.me/seo_dev/{slug}"' in game_html.text
    assert f'property="og:image" content="https://studio.yulya.me/og/game/seo_dev/{slug}.png"' in game_html.text
    assert '"@type": "VideoGame"' in game_html.text
    assert "<script>alert(1)</script>" not in game_html.text
    assert "&lt;script&gt;alert(1)&lt;/script&gt;" in game_html.text

    # 4. Public creator profile serves dynamic ProfilePage JSON-LD & OG profile image
    prof_html = await app_client.get("/@seo_dev")
    assert prof_html.status_code == 200
    assert 'rel="canonical" href="https://studio.yulya.me/@seo_dev"' in prof_html.text
    assert 'property="og:type" content="profile"' in prof_html.text
    assert 'property="og:image" content="https://studio.yulya.me/og/profile/seo_dev.png"' in prof_html.text
    assert '"@type": "ProfilePage"' in prof_html.text

    # 5. Dynamic OG image endpoints decode the real PNG thumbnail (and fall back cleanly when missing)
    og_game = await app_client.get(f"/og/game/seo_dev/{slug}.png")
    assert og_game.status_code == 200
    assert og_game.headers["content-type"].startswith("image/png")
    assert og_game.content == png_bytes

    og_prof = await app_client.get("/og/profile/seo_dev.png")
    assert og_prof.status_code == 200
    assert og_prof.content == png_bytes

    og_missing = await app_client.get("/og/game/nobody/no-game.png")
    assert og_missing.status_code == 200
    assert og_missing.headers["content-type"].startswith("image/png")
    assert og_missing.content.startswith(b"\x89PNG\r\n\x1a\n")

    # 6. robots.txt explicitly allows OG image paths & AI/search crawlers
    rb = await app_client.get("/robots.txt")
    assert rb.status_code == 200
    assert "Allow: /og/" in rb.text
    assert "User-agent: Claude-SearchBot" in rb.text


@pytest.mark.asyncio
async def test_atomic_binary_rename_folder_move_and_protections(clients):
    app_client, _, _ = clients
    auth = await _signup_user(app_client, "rename_dev@test.dev", username="rename_dev", connect_key=False)
    proj = (await app_client.post("/api/projects", headers=auth["headers"], json={"title": "Asset Vault", "visibility": "private"})).json()["project"]
    pid = proj["id"]

    # 1. Upload a real binary PNG asset and rename it via /files/rename — exact bytes MUST survive!
    raw_png = b"\x89PNG\r\n\x1a\n" + bytes(range(64))
    up = await app_client.put(
        f"/api/projects/{pid}/assets/assets/hero.png",
        headers={**auth["headers"], "Content-Type": "image/png"},
        content=raw_png,
    )
    assert up.status_code == 200

    rn = await app_client.post(
        f"/api/projects/{pid}/files/rename",
        headers=auth["headers"],
        json={"old_path": "assets/hero.png", "new_path": "assets/sprites/hero-v2.png", "is_folder": False},
    )
    assert rn.status_code == 200
    assert rn.json()["renamed"][0]["new_path"] == "assets/sprites/hero-v2.png"
    assert (await app_client.get(f"/api/projects/{pid}/files/assets/hero.png")).status_code == 404
    moved_png = await app_client.get(f"/api/projects/{pid}/files/assets/sprites/hero-v2.png")
    assert moved_png.status_code == 200 and moved_png.content == raw_png

    # 2. Atomic folder move preserves BOTH text and binary files inside nested folders
    await app_client.put(f"/api/projects/{pid}/files/assets/meta.json", headers=auth["headers"], json={"content": '{"ok":true}'})
    f_rn = await app_client.post(
        f"/api/projects/{pid}/files/rename",
        headers=auth["headers"],
        json={"old_path": "assets", "new_path": "media", "is_folder": True},
    )
    assert f_rn.status_code == 200 and len(f_rn.json()["renamed"]) == 2
    assert (await app_client.get(f"/api/projects/{pid}/files/media/sprites/hero-v2.png")).content == raw_png
    assert (await app_client.get(f"/api/projects/{pid}/files/media/meta.json")).text == '{"ok":true}'
    assert (await app_client.get(f"/api/projects/{pid}/files/assets/meta.json")).status_code == 404

    # 3. Safety guards: cannot rename index.html, cannot overwrite existing file, cannot move folder into subfolder
    assert (await app_client.post(f"/api/projects/{pid}/files/rename", headers=auth["headers"], json={"old_path": "index.html", "new_path": "main.html"})).status_code == 400
    assert (await app_client.post(f"/api/projects/{pid}/files/rename", headers=auth["headers"], json={"old_path": "media/meta.json", "new_path": "index.html"})).status_code == 409
    assert (await app_client.post(f"/api/projects/{pid}/files/rename", headers=auth["headers"], json={"old_path": "media", "new_path": "media/sub", "is_folder": True})).status_code == 400


@pytest.mark.asyncio
async def test_published_tsx_runtime_es_module_isolation_and_single_dispatch_bridge(clients):
    app_client, _, play_client = clients
    auth = await _signup_user(app_client, "ts_dev@test.dev", username="ts_dev", connect_key=False)

    # 1. Published React + TypeScript project served on play origin MUST include live esbuild-wasm runtime (never raw main.tsx!)
    ts_proj = (
        await app_client.post(
            "/api/projects",
            headers=auth["headers"],
            json={"title": "React TS Lab", "visibility": "public", "template_id": "react-ts-tailwind"},
        )
    ).json()["project"]
    ts_resp = await play_client.get(f"/ts_dev/{ts_proj['slug']}")
    assert ts_resp.status_code == 200
    assert 'data-yulya-ts-runtime="1"' in ts_resp.text
    assert 'src="main.tsx"' not in ts_resp.text
    assert "esbuild-wasm@0.28.2/esm/browser.min.js" in ts_resp.text
    assert ", '*')" not in ts_resp.text

    # 2. Modular ES6 JS game MUST NOT have root helper modules blindly auto-injected as classic scripts
    es_proj = (
        await app_client.post(
            "/api/projects",
            headers=auth["headers"],
            json={"title": "ES Module Game", "visibility": "public", "template_id": "blank"},
        )
    ).json()["project"]
    es_pid = es_proj["id"]
    await app_client.put(
        f"/api/projects/{es_pid}/files/index.html",
        headers=auth["headers"],
        json={"content": '<!doctype html><html><head><title>Mod</title></head><body><script type="module" src="app.js"></script></body></html>'},
    )
    await app_client.put(
        f"/api/projects/{es_pid}/files/player.js",
        headers=auth["headers"],
        json={"content": "export const SPEED = 5;"},
    )
    es_resp = await play_client.get(f"/ts_dev/{es_proj['slug']}")
    assert es_resp.status_code == 200
    assert '<script src="player.js" defer></script>' not in es_resp.text
    # Bridge uses single-dispatch keyboard events (no duplicate window+document dispatch)
    assert "window.dispatchEvent(evt); document.dispatchEvent(evt);" not in es_resp.text

    # 3. Canvas Arcade starter safely guards localStorage access
    arc_proj = (
        await app_client.post(
            "/api/projects",
            headers=auth["headers"],
            json={"title": "Safe Arcade", "visibility": "private", "template_id": "canvas-arcade"},
        )
    ).json()["project"]
    app_js = (await app_client.get(f"/api/projects/{arc_proj['id']}/files/app.js")).text
    assert "try { best = Number(localStorage.getItem('yulya_best')" in app_js


@pytest.mark.asyncio
async def test_multi_provider_registry_canonical_tools_agent_delegation_and_outline(clients):
    app_client, _, _ = clients

    # 1. CanonicalTool converts seamlessly to Gemini, Anthropic Claude, and OpenAI GPT schemas
    tool = CanonicalTool(
        name="edit_file",
        description="Patch a file",
        parameters={"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]},
    )
    gem = format_tools_for_provider([tool], "gemini")
    assert gem[0]["functionDeclarations"][0]["parameters"]["type"] == "OBJECT"
    assert gem[0]["functionDeclarations"][0]["parameters"]["properties"]["path"]["type"] == "STRING"
    anth = format_tools_for_provider([tool], "anthropic")
    assert anth[0]["input_schema"]["type"] == "object"
    assert anth[0]["input_schema"]["properties"]["path"]["type"] == "string"
    oai = format_tools_for_provider([tool], "openai")
    assert oai[0]["type"] == "function" and oai[0]["parameters"]["type"] == "object"

    assert parse_provider_model("anthropic:claude-sonnet-4-5") == ("anthropic", "claude-sonnet-4-5")
    assert parse_provider_model("claude-opus-4-1") == ("anthropic", "claude-opus-4-1")
    assert parse_provider_model("openai:gpt-5") == ("openai", "gpt-5")
    assert parse_provider_model("gemini-3.8-flash") == ("gemini", "gemini-3.8-flash")

    # 2. Diagnostics catches broken relative JS imports + extract_project_outline maps symbols
    diag = analyze_project_diagnostics(
        {"index.html": '<script type="module" src="app.js"></script>', "app.js": "import { Ghost } from './missing.js';\nexport function runGame() {}"},
        ["index.html", "app.js"],
    )
    assert diag["ok"] is False and any("missing.js" in i["message"] for i in diag["issues"])
    outline = extract_project_outline(
        {
            "index.html": '<canvas id="stage"></canvas><button id="play-btn">Play</button>',
            "style.css": ".hud-bar { display: flex; }\n#stage { width: 100%; }",
            "app.js": "export class Hero {}\nexport function startLoop() {}\nconst renderHud = () => {};",
        }
    )
    sym_names = [s["name"] for f in outline["files"] for s in f["symbols"]]
    assert "Hero" in sym_names and "startLoop" in sym_names and "renderHud" in sym_names
    assert "<canvas#stage>" in sym_names and ".hud-bar" in sym_names

    # 3. /api/ai/providers & /api/ai/agents expose connected Gemini + planned Claude/OpenAI + specialist catalog
    auth = await _signup_user(app_client, "agent_dev@test.dev", username="agent_dev", connect_key=True)
    prov_res = await app_client.get("/api/ai/providers")
    assert prov_res.status_code == 200
    provs = {p["id"]: p for p in prov_res.json()["providers"]}
    assert provs["gemini"]["connected"] is True and provs["anthropic"]["connected"] is False and provs["openai"]["connected"] is False

    agents_res = await app_client.get("/api/ai/agents")
    assert agents_res.status_code == 200
    spec_ids = {s["agent_id"] for s in agents_res.json()["specialists"]}
    assert {"architect", "gameplay_engineer", "shader_graphics", "ui_ux_designer", "qa_debugger"}.issubset(spec_ids)

    # 4. Antigravity stream exercises get_project_outline, list_available_agents, and delegate_agent_task
    proj = (await app_client.post("/api/projects", headers=auth["headers"], json={"title": "Agentic World", "visibility": "private"})).json()["project"]
    CapturingMockClient.mode = "multi_agent_tools"
    CapturingMockClient.call_index = 0
    CapturingMockClient.last_requests = []
    res = await app_client.post(
        f"/api/projects/{proj['id']}/ai/stream",
        headers=auth["headers"],
        json={"prompt": "Outline project, inspect agents, and consult specialists", "model": "antigravity-auto", "antigravity": True},
    )
    assert res.status_code == 200
    # Delegated call to connected Gemini specialist succeeded (sent to gemini-9.9-ultra:generateContent)
    assert any("gemini-9.9-ultra:generateContent" in r["url"] for r in CapturingMockClient.last_requests)
    # Second stream request carries all 4 functionResponses including unconnected Anthropic guard message
    followup = json.dumps(CapturingMockClient.last_requests[-1]["json"])
    assert "get_project_outline" in followup and "list_available_agents" in followup
    assert "shader_graphics" in followup and "Provider 'anthropic' is not connected yet" in followup


@pytest.mark.asyncio
async def test_nano_banana_3_transparent_tts_fallback_max_tokens_and_files_changed(clients):
    app_client, _, _ = clients
    auth = await _signup_user(app_client, "m4_dev@test.dev", username="m4_dev", connect_key=True)
    proj = (await app_client.post("/api/projects", headers=auth["headers"], json={"title": "Sprite Studio", "visibility": "private"})).json()["project"]
    pid = proj["id"]

    # 1. Transparent Nano Banana 3 sprite + mid-turn create_file -> delete_file + files_changed SSE + persisted tools
    CapturingMockClient.mode = "create_then_delete_and_transparent_sprite"
    CapturingMockClient.call_index = 0
    CapturingMockClient.last_requests = []
    res = await app_client.post(
        f"/api/projects/{pid}/ai/stream",
        headers=auth["headers"],
        json={"prompt": "Create helper, remove it, and make transparent hero sprite", "model": "gemini-3.8-flash", "antigravity": True},
    )
    assert res.status_code == 200
    assert "event: files_changed" in res.text
    img_reqs = [r for r in CapturingMockClient.last_requests if r["url"].endswith("/interactions")]
    assert len(img_reqs) == 1
    assert img_reqs[0]["json"]["model"] == "gemini-nano-banana-3"
    assert img_reqs[0]["json"]["response_format"]["background"] == "transparent"
    assert img_reqs[0]["json"]["response_format"]["mime_type"] == "image/png"
    assert (await app_client.get(f"/api/projects/{pid}/files/temp_helper.js")).status_code == 404
    assert (await app_client.get(f"/api/projects/{pid}/files/assets/hero.png")).status_code == 200
    # Tools are persisted into /ai/history!
    hist = (await app_client.get(f"/api/projects/{pid}/ai/history")).json()["conversations"]
    assert any(any(t.get("name") == "generate_image_asset" for t in (c.get("tools") or [])) for c in hist)

    # 2. Nano Banana 3 -> 2.1 automatic fallback when key lacks NB3 (404)
    CapturingMockClient.mode = "nano_banana_fallback"
    CapturingMockClient.last_requests = []
    raw_fb, mime_fb = await service.generate_image_nano_banana("AIzaKey", service.GEMINI_API_BASE, "coin icon", transparent=True)
    assert raw_fb.startswith(b"\x89PNG") and b"fallback-2.1" in raw_fb and mime_fb == "image/png"
    assert [r["json"]["model"] for r in CapturingMockClient.last_requests] == ["gemini-nano-banana-3", "gemini-nano-banana-2.1"]

    # 3. Gemini TTS dual-path fallback (Interactions 400 -> :generateContent AUDIO succeeds!)
    CapturingMockClient.mode = "tts_fallback_gc"
    CapturingMockClient.last_requests = []
    raw_wav, mime_wav = await service.generate_tts_gemini("AIzaKey", service.GEMINI_API_BASE, "Level up!", "Kore", "excited")
    assert raw_wav.startswith(b"RIFF") and b"WAVEfmt_gc" in raw_wav and mime_wav == "audio/wav"
    assert any(":generateContent" in r["url"] for r in CapturingMockClient.last_requests)

    # 4. MAX_TOKENS continuation stays on flagship model AND appends model_parts BEFORE continuation user message (zero consecutive user roles!)
    CapturingMockClient.mode = "max_tokens_cascade"
    CapturingMockClient.call_index = 0
    CapturingMockClient.last_requests = []
    wf_res = await app_client.post(
        f"/api/projects/{pid}/ai/stream",
        headers=auth["headers"],
        json={"prompt": "Write huge game", "model": "gemini-3.8-flash", "waterfall": True},
    )
    assert wf_res.status_code == 200
    assert "Part 1 of the game code..." in wf_res.text and "Part 2 finished cleanly!" in wf_res.text
    assert len(CapturingMockClient.last_requests) >= 2
    assert "gemini-3.8-flash" in CapturingMockClient.last_requests[1]["url"]
    second_contents = CapturingMockClient.last_requests[1]["json"]["contents"]
    roles = [c["role"] for c in second_contents]
    # Must end with [..., 'model', 'user'] — never ['user', 'user']!
    assert roles[-2:] == ["model", "user"]
    assert "Part 1 of the game code..." in json.dumps(second_contents[-2])


@pytest.mark.asyncio
async def test_deep_audit_regressions_pcm_wav_image_gc_nested_move_and_diagnostics(clients):
    app_client, _, _ = clients

    # 1. Raw L16 PCM from Gemini TTS :generateContent is automatically wrapped in a real, playable 24kHz WAV RIFF header
    CapturingMockClient.mode = "tts_fallback_pcm"
    CapturingMockClient.last_requests = []
    wav_bytes, wav_mime = await service.generate_tts_gemini("AIzaKey", service.GEMINI_API_BASE, "Ready!", "Kore", "bright")
    assert wav_mime == "audio/wav"
    assert wav_bytes[:4] == b"RIFF" and wav_bytes[8:12] == b"WAVE"
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        assert wf.getnchannels() == 1
        assert wf.getsampwidth() == 2
        assert wf.getframerate() == 24000
        assert wf.getnframes() == 240
    # Already-valid RIFF WAV stays intact
    unchanged_bytes, unchanged_mime = _ensure_wav_bytes(wav_bytes, "audio/wav")
    assert unchanged_bytes == wav_bytes and unchanged_mime == "audio/wav"

    # 2. Nano Banana image generation falls back to standard :generateContent when /interactions returns 404
    CapturingMockClient.mode = "image_fallback_gc"
    CapturingMockClient.last_requests = []
    gc_img, gc_mime = await service.generate_image_nano_banana("AIzaKey", service.GEMINI_API_BASE, "space ship", transparent=True, aspect_ratio="1:1")
    assert gc_img.startswith(b"\x89PNG") and b"gc-fallback-png" in gc_img and gc_mime == "image/png"
    gc_reqs = [r for r in CapturingMockClient.last_requests if ":generateContent" in r["url"]]
    assert len(gc_reqs) == 1
    assert gc_reqs[0]["json"]["generationConfig"]["imageConfig"]["background"] == "transparent"
    assert gc_reqs[0]["json"]["generationConfig"]["imageConfig"]["aspectRatio"] == "1:1"

    # 3. Nested folder move into parent (assets/sub -> assets when assets/sub/a.png AND assets/sub/sub/a.png exist) MUST NOT delete inner file!
    auth = await _signup_user(app_client, "nested_move@test.dev", username="nested_move")
    proj = (await app_client.post("/api/projects", headers=auth["headers"], json={"title": "Nested Move", "visibility": "private"})).json()["project"]
    pid = proj["id"]
    outer_png = b"\x89PNG\r\n\x1a\nOUTER_FILE_BYTES"
    inner_png = b"\x89PNG\r\n\x1a\nINNER_FILE_BYTES"
    assert (await app_client.put(f"/api/projects/{pid}/assets/assets/sub/a.png", headers={**auth["headers"], "Content-Type": "image/png"}, content=outer_png)).status_code == 200
    assert (await app_client.put(f"/api/projects/{pid}/assets/assets/sub/sub/a.png", headers={**auth["headers"], "Content-Type": "image/png"}, content=inner_png)).status_code == 200
    mv = await app_client.post(
        f"/api/projects/{pid}/files/rename",
        headers=auth["headers"],
        json={"old_path": "assets/sub", "new_path": "assets", "is_folder": True},
    )
    assert mv.status_code == 200
    assert (await app_client.get(f"/api/projects/{pid}/files/assets/a.png")).content == outer_png
    assert (await app_client.get(f"/api/projects/{pid}/files/assets/sub/a.png")).content == inner_png
    assert (await app_client.get(f"/api/projects/{pid}/files/assets/sub/sub/a.png")).status_code == 404

    # 4. Static diagnostics MUST NOT false-positive on comments/strings containing "from './...'"
    clean_diag = analyze_project_diagnostics(
        {
            "index.html": '<script type="module" src="app.js"></script>',
            "app.js": 'import React from "react";\n// copied from "./missing.png"\n/* from "./also-missing.js" */\nexport const msg = "back from \'./nowhere\'";\n',
        },
        ["index.html", "app.js"],
    )
    assert clean_diag["ok"] is True and clean_diag["error_count"] == 0

    # Real broken dynamic import still caught cleanly
    dyn_diag = analyze_project_diagnostics(
        {"index.html": '<script type="module" src="app.js"></script>', "app.js": "async function load() { return import('./ghost.js'); }\n"},
        ["index.html", "app.js"],
    )
    assert dyn_diag["ok"] is False and any("ghost.js" in i["message"] for i in dyn_diag["issues"])

    # 5. SSRF _is_public_ip blocks CGNAT (100.64.0.1) & IPv4-mapped IPv6 loopback/metadata while allowing public IPs
    assert _is_public_ip("100.64.0.1") is False
    assert _is_public_ip("::ffff:127.0.0.1") is False
    assert _is_public_ip("::ffff:169.254.169.254") is False
    assert _is_public_ip("8.8.8.8") is True
    assert _is_public_ip("2606:4700:4700::1111") is True

    # 6. Plain JS project with a .d.ts or unused .ts helper alongside <script src="app.js"> is NOT hijacked by TS runtime
    plain_html = build_sandbox_bridge_html(
        {"title": "Plain JS", "description": "Test", "username": "dev"},
        '<!doctype html><html><head></head><body><script src="app.js"></script></body></html>',
        "https://play.yulya.me/dev/plain/",
        "https://studio.yulya.me",
        [{"path": "index.html"}, {"path": "app.js"}, {"path": "types.d.ts"}],
    )
    assert 'data-yulya-ts-runtime="1"' not in plain_html
    assert '<script src="app.js"></script>' in plain_html


@pytest.mark.asyncio
async def test_claude_only_onboarding_models_streaming_thinking_vision_and_remix(clients):
    app_client, app_client2, _ = clients

    # 1. Signup WITHOUT Gemini key, connect ONLY Anthropic Claude key
    claude_auth = await _signup_user(app_client, "claude_solo@test.dev", username="claude_solo", connect_key=False)
    me_before = (await app_client.get("/api/auth/me")).json()["user"]
    assert me_before["has_api_key"] is False
    assert me_before["connected_providers"] == {"gemini": False, "anthropic": False, "openai": False}

    conn = await app_client.post(
        "/api/keys/anthropic",
        headers=claude_auth["headers"],
        json={"api_key": "sk-ant-api03-solo-secret-key-999999"},
    )
    assert conn.status_code == 200
    assert conn.json()["connected"] is True and conn.json()["provider"] == "anthropic"
    assert conn.json()["total_models"] == 4
    assert conn.json()["connected_providers"] == {"gemini": False, "anthropic": True, "openai": False}

    # Duplicate Claude key on a second account MUST be rejected with 409!
    other_auth = await _signup_user(app_client2, "other_claude@test.dev", username="other_claude", connect_key=False)
    dup = await app_client2.post(
        "/api/keys/anthropic",
        headers=other_auth["headers"],
        json={"api_key": "sk-ant-api03-solo-secret-key-999999"},
    )
    assert dup.status_code == 409

    # /api/auth/me & /api/models work 100% natively in Claude-only mode!
    me_after = (await app_client.get("/api/auth/me")).json()["user"]
    assert me_after["has_api_key"] is True
    assert me_after["connected_providers"]["anthropic"] is True and me_after["connected_providers"]["gemini"] is False

    models_res = (await app_client.get("/api/models")).json()
    assert models_res["connected"] is True
    assert models_res["models"][0]["id"] == "antigravity-auto"
    assert models_res["models"][0]["resolved_model"] == "claude-opus-5-5"
    model_ids = [m["id"] for m in models_res["models"]]
    assert {"claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-3-7-sonnet-20250219"}.issubset(set(model_ids))

    # Claude-only user CAN remix a public remixable game (no longer blocked by Gemini-only check!)
    pub_proj = (await app_client2.post("/api/projects", headers=other_auth["headers"], json={"title": "Remix Target", "visibility": "public"})).json()["project"]
    det = await app_client2.patch(
        f"/api/projects/{pub_proj['id']}/details",
        headers=other_auth["headers"],
        json={"title": "Remix Target", "description": "Remixable game", "genre": "ARCADE", "allow_remix": True},
    )
    assert det.status_code == 200
    rmx = await app_client.post(f"/api/games/other_claude/{pub_proj['slug']}/remix", headers=claude_auth["headers"], json={})
    assert rmx.status_code == 200

    # 2. Claude-only Antigravity stream: adaptive thinking, signature preservation, edit_file, AND live vision inside tool_result!
    proj = (await app_client.post("/api/projects", headers=claude_auth["headers"], json={"title": "Claude Arcade", "visibility": "private"})).json()["project"]
    pid = proj["id"]
    CapturingMockClient.mode = "claude_only_antigravity_vision"
    CapturingMockClient.call_index = 0
    CapturingMockClient.last_requests = []

    async def _feed_vision():
        for _ in range(40):
            await asyncio.sleep(0.03)
            if service.vision_broker._pending:
                cid = next(iter(service.vision_broker._pending.keys()))
                tiny_jpg = "data:image/jpeg;base64," + base64.b64encode(b"\xff\xd8\xff\xe0" + b"\x00" * 64).decode()
                await app_client.post(
                    f"/api/projects/{pid}/ai/tool-result/{cid}",
                    headers=claude_auth["headers"],
                    json={"dataUrl": tiny_jpg, "width": 1280, "height": 720, "consoleErrors": [], "domElements": [{"tag": "canvas"}]},
                )
                return

    feeder = asyncio.create_task(_feed_vision())
    stream_res = await app_client.post(
        f"/api/projects/{pid}/ai/stream",
        headers=claude_auth["headers"],
        json={"prompt": "Update app.js and inspect my live game preview", "model": "antigravity-auto", "antigravity": True},
    )
    await feeder
    assert stream_res.status_code == 200
    assert "event: thought" in stream_res.text and "Checking app.js" in stream_res.text
    assert "Claude finished and verified everything cleanly!" in stream_res.text
    assert "Claude Antigravity Active!" in (await app_client.get(f"/api/projects/{pid}/files/app.js")).text

    ant_reqs = [r for r in CapturingMockClient.last_requests if "anthropic.com" in r["url"] and r["url"].endswith("/messages")]
    assert len(ant_reqs) == 2
    first_req = ant_reqs[0]["json"]
    # Adaptive thinking with summarized display on Claude 5.5, prompt caching active, NEVER sends temperature/top_p/top_k!
    assert first_req["model"] == "claude-opus-5-5"
    assert first_req["thinking"] == {"type": "adaptive", "display": "summarized"}
    assert first_req["output_config"] == {"effort": "high"}
    assert "temperature" not in first_req and "top_p" not in first_req and "top_k" not in first_req
    assert first_req["system"][0]["cache_control"] == {"type": "ephemeral"}
    # System prompt clearly explains Yulya Studio + Standalone Anthropic Claude Mode!
    sys_txt = first_req["system"][0]["text"]
    assert "YULYA STUDIO ARCHITECTURE" in sys_txt and "Standalone Anthropic Claude Mode" in sys_txt
    # Gemini-only tools are cleanly omitted in Claude-only mode
    declared_names = {t["name"] for t in first_req["tools"]}
    assert "edit_file" in declared_names and "inspect_game_screen" in declared_names and "delegate_agent_task" in declared_names
    assert "generate_image_asset" not in declared_names and "generate_audio_asset" not in declared_names and "search_grounding" not in declared_names

    # Second Claude request MUST preserve thinking signature verbatim AND embed live screenshot inside tool_result!
    second_msgs = ant_reqs[1]["json"]["messages"]
    asst_msg = next(m for m in second_msgs if m["role"] == "assistant")
    assert any(b.get("type") == "thinking" and b.get("signature") == "CLAUDE_SIG_XYZ789" for b in asst_msg["content"])
    tool_res_msg = second_msgs[-1]
    assert tool_res_msg["role"] == "user"
    vis_result = next(b for b in tool_res_msg["content"] if b.get("tool_use_id") == "toolu_vis_2")
    assert isinstance(vis_result["content"], list)
    assert any(c.get("type") == "image" and c["source"]["media_type"] == "image/jpeg" for c in vis_result["content"])

    # Disconnect Claude cleanly (no null-index collisions so user 2 can now link it!)
    del_res = await app_client.delete("/api/keys/anthropic", headers=claude_auth["headers"])
    assert del_res.status_code == 200 and del_res.json()["connected"] is False
    relink = await app_client2.post(
        "/api/keys/anthropic",
        headers=other_auth["headers"],
        json={"api_key": "sk-ant-api03-solo-secret-key-999999"},
    )
    assert relink.status_code == 200


@pytest.mark.asyncio
async def test_dual_provider_gemini_and_claude_cross_ai_delegation_shared_tools_and_waterfall(clients):
    app_client, _, _ = clients
    auth = await _signup_user(app_client, "multi_ai@test.dev", username="multi_ai", connect_key=True)
    # Connect Anthropic Claude alongside Gemini!
    c_conn = await app_client.post(
        "/api/keys/anthropic",
        headers=auth["headers"],
        json={"api_key": "sk-ant-api03-multi-secret-key-888888"},
    )
    assert c_conn.status_code == 200
    assert c_conn.json()["connected_providers"] == {"gemini": True, "anthropic": True, "openai": False}

    # /api/models & /api/ai/agents expose BOTH Gemini and Claude live models
    m_res = (await app_client.get("/api/models")).json()
    providers_in_models = {m.get("provider") for m in m_res["models"] if not m.get("dynamic")}
    assert providers_in_models == {"gemini", "anthropic"}
    ag_res = (await app_client.get("/api/ai/agents")).json()
    assert set(ag_res["connected_providers"]) == {"gemini", "anthropic"}

    proj = (await app_client.post("/api/projects", headers=auth["headers"], json={"title": "Cross AI Arena", "visibility": "private"})).json()["project"]
    pid = proj["id"]

    # 1. CLAUDE LEADING -> uses Gemini Nano Banana sprite + Gemini TTS voice + Google Search + Gemini sub-agent delegation!
    CapturingMockClient.mode = "claude_cross_ai_with_gemini"
    CapturingMockClient.call_index = 0
    CapturingMockClient.last_requests = []
    res1 = await app_client.post(
        f"/api/projects/{pid}/ai/stream",
        headers=auth["headers"],
        json={"prompt": "Make sprite, voice, search WebGL2, and consult Gemini engineer", "model": "claude-opus-5-5", "antigravity": True},
    )
    assert res1.status_code == 200
    assert (await app_client.get(f"/api/projects/{pid}/files/assets/claude_sprite.png")).status_code == 200
    assert (await app_client.get(f"/api/projects/{pid}/files/assets/audio/claude_voice.wav")).status_code == 200
    # Verify Claude's system prompt advertised BOTH connected providers AND Gemini media tools were declared!
    ant_stream_reqs = [r for r in CapturingMockClient.last_requests if "anthropic.com" in r["url"] and r["url"].endswith("/messages")]
    sys_dual = ant_stream_reqs[0]["json"]["system"][0]["text"]
    assert "CROSS-AI MODE ACTIVE (2 PROVIDERS CONNECTED)" in sys_dual
    assert "Google Gemini" in sys_dual and "Anthropic Claude" in sys_dual
    assert {"generate_image_asset", "generate_audio_asset", "search_grounding"}.issubset({t["name"] for t in ant_stream_reqs[0]["json"]["tools"]})
    # Verify Gemini search grounding used a Gemini model (never claude-opus-5-5!) and Gemini delegation hit Gemini!
    gem_gc_urls = [r["url"] for r in CapturingMockClient.last_requests if ":generateContent" in r["url"]]
    assert gem_gc_urls and all("claude-" not in u for u in gem_gc_urls)
    assert any("gemini-9.9-ultra:generateContent" in u or "gemini-3.8-flash:generateContent" in u for u in gem_gc_urls)
    # Verify generated Nano Banana sprite was attached right inside Claude's tool_result!
    nb_result = next(b for b in ant_stream_reqs[1]["json"]["messages"][-1]["content"] if b.get("tool_use_id") == "toolu_nb_1")
    assert isinstance(nb_result["content"], list) and any(c.get("type") == "image" for c in nb_result["content"])

    # 2. GEMINI LEADING -> discovers Claude models & delegates architecture review to Anthropic Claude!
    CapturingMockClient.mode = "gemini_consults_claude"
    CapturingMockClient.call_index = 0
    CapturingMockClient.last_requests = []
    res2 = await app_client.post(
        f"/api/projects/{pid}/ai/stream",
        headers=auth["headers"],
        json={"prompt": "Ask Claude architect for module layout review", "model": "gemini-3.8-flash", "antigravity": True},
    )
    assert res2.status_code == 200
    ant_deleg_reqs = [r for r in CapturingMockClient.last_requests if "anthropic.com" in r["url"] and r["url"].endswith("/messages")]
    assert len(ant_deleg_reqs) == 1
    assert ant_deleg_reqs[0]["json"]["model"].startswith("claude-")
    gem_followup = json.dumps(CapturingMockClient.last_requests[-1]["json"])
    assert "fixed-timestep accumulator" in gem_followup

    # 3. Cross-Provider Waterfall Failover: Claude 529 Overloaded -> seamlessly cascades to Gemini!
    wf_save = await app_client.put(
        "/api/profile/waterfall",
        headers=auth["headers"],
        json={"models": ["claude-sonnet-5-5", "gemini-3.8-flash"]},
    )
    assert wf_save.status_code == 200
    CapturingMockClient.mode = "claude_529_to_gemini_waterfall"
    CapturingMockClient.call_index = 0
    CapturingMockClient.last_requests = []
    res3 = await app_client.post(
        f"/api/projects/{pid}/ai/stream",
        headers=auth["headers"],
        json={"prompt": "Help even if Claude is overloaded", "model": "claude-sonnet-5-5", "waterfall": True},
    )
    assert res3.status_code == 200
    assert "event: waterfall_transition" in res3.text
    assert '"to_provider": "gemini"' in res3.text and '"to_model": "gemini-3.8-flash"' in res3.text
    assert "All done!" in res3.text

    # 4. Disconnecting Gemini leaves Claude active & working seamlessly!
    del_gem = await app_client.delete("/api/keys/gemini", headers=auth["headers"])
    assert del_gem.status_code == 200
    assert del_gem.json()["connected_providers"] == {"gemini": False, "anthropic": True, "openai": False}
    me_still = (await app_client.get("/api/auth/me")).json()["user"]
    assert me_still["has_api_key"] is True
    m_still = (await app_client.get("/api/models")).json()
    assert m_still["connected"] is True and all(m["provider"] == "anthropic" for m in m_still["models"])


@pytest.mark.asyncio
async def test_t3_zero_defect_security_protocol_and_edge_case_regressions(clients):
    """Comprehensive regression suite covering every S0/S1/S2 fix from the T3 adversarial audit."""
    from fastapi import HTTPException
    from starlette.requests import Request as StarletteRequest

    app_client, _, play_client = clients
    auth = await _signup_user(app_client, "t3_sec@test.dev", username="t3_sec", connect_key=True)
    proj = (await app_client.post(
        "/api/projects",
        headers=auth["headers"],
        json={"title": "Audit Fortress", "visibility": "public", "template_id": "canvas-arcade"},
    )).json()["project"]
    pid, slug = proj["id"], proj["slug"]

    # 1. S0-01: Studio /api/projects/{id}/files/* MUST neutralize stored XSS with sandbox CSP + X-Frame-Options: DENY
    await app_client.put(f"/api/projects/{pid}/files/evil.html", headers=auth["headers"], json={"content": "<html><script>alert(document.cookie)</script></html>"})
    await app_client.put(f"/api/projects/{pid}/files/logo.svg", headers=auth["headers"], json={"content": "<svg xmlns='http://www.w3.org/2000/svg' onload='alert(1)'></svg>"})
    html_file = await app_client.get(f"/api/projects/{pid}/files/evil.html")
    assert html_file.status_code == 200
    assert html_file.headers["content-type"].startswith("text/plain")
    assert "default-src 'none'" in html_file.headers["content-security-policy"]
    assert "sandbox" in html_file.headers["content-security-policy"]
    assert html_file.headers["x-frame-options"] == "DENY"
    svg_file = await app_client.get(f"/api/projects/{pid}/files/logo.svg")
    assert svg_file.status_code == 200
    assert svg_file.headers["content-type"].startswith("image/svg+xml")
    assert "default-src 'none'" in svg_file.headers["content-security-policy"]
    assert "sandbox" in svg_file.headers["content-security-policy"]
    assert svg_file.headers["x-frame-options"] == "DENY"

    # 2. S0-02: Origin isolation MUST ignore spoofed X-Forwarded-Host, block *.onrender.com from raw games, block /edit on play host, and allow trailing slash on Studio
    spoof_game = await app_client.get(f"/api/games/t3_sec/{slug}/index.html", headers={"X-Forwarded-Host": "play.testserver"})
    assert spoof_game.status_code == 403
    render_game = await app_client.get(f"/api/games/t3_sec/{slug}/index.html", headers={"Host": "yulya-studio.onrender.com"})
    assert render_game.status_code == 403
    assert (await play_client.get(f"/t3_sec/{slug}/edit")).status_code == 404
    trailing_studio = await app_client.get(f"/t3_sec/{slug}/")
    assert trailing_studio.status_code == 200
    # Non-HTML static assets on play host expose CORS * so opaque srcDoc TSX previews can fetch them
    play_js = await play_client.get(f"/t3_sec/{slug}/app.js")
    assert play_js.status_code == 200
    assert play_js.headers.get("access-control-allow-origin") == "*"

    # 3. S0-05: client_ip ignores spoofed CF-Connecting-IP (when TRUST_CLOUDFLARE is off) & reads rightmost X-Forwarded-For hop
    def _mk_req(headers: list[tuple[bytes, bytes]], host: str = "10.0.0.5") -> StarletteRequest:
        return StarletteRequest({"type": "http", "method": "GET", "path": "/", "headers": headers, "client": (host, 12345)})

    spoof_cf = _mk_req([(b"cf-connecting-ip", b"1.2.3.4"), (b"x-forwarded-for", b"9.9.9.9, 203.0.113.42")])
    assert client_ip(spoof_cf) == "203.0.113.42"
    bad_xff = _mk_req([(b"x-forwarded-for", b"not-an-ip-address")])
    assert client_ip(bad_xff) == "10.0.0.5"

    # 4. S1-01, S1-02, S1-04, S1-06: Multi-AI provider catalog, tier routing, Claude 3.0 cap, thinking compatibility
    only_gemini_models = [{"id": f"gemini-3.{i}-flash", "provider": "gemini", "display_name": f"G{i}"} for i in range(45)]
    assert pick_model_for_tier(only_gemini_models, "balanced", provider_filter="anthropic") is None
    mixed_models = only_gemini_models + [
        {"id": "claude-opus-5-5", "provider": "anthropic", "display_name": "Claude Opus 5.5"},
        {"id": "claude-sonnet-5-5", "provider": "anthropic", "display_name": "Claude Sonnet 5.5"},
    ]
    catalog = build_available_agents_catalog(
        {"api_key_ciphertext": "enc_g", "provider_keys": {"anthropic": {"ciphertext": "enc_a"}}},
        mixed_models,
        allow_delegation=True,
    )
    assert any(m["provider"] == "anthropic" for m in catalog["available_models"])
    assert claude_safe_max_tokens("claude-3-haiku-20240307", 8192) == 4096
    assert claude_safe_max_tokens("claude-opus-5-5", 8192) == 8192

    # Thinking compatibility rejects cross-provider or unsigned active tool_use assistant turns
    cross_tool_turn = [
        {"role": "user", "blocks": [{"type": "text", "text": "Inspect file"}]},
        {"role": "assistant", "provider": "gemini", "model": "gemini-3.8-flash", "blocks": [{"type": "tool_call", "id": "call_1", "name": "read_file", "args": {"path": "app.js"}}]},
    ]
    assert anthropic_history_supports_thinking(cross_tool_turn, "claude-opus-5-5") is False
    ant_msgs = canonical_history_to_anthropic(cross_tool_turn, active_model="claude-opus-5-5", thinking_enabled=False)
    assert ant_msgs[1]["role"] == "assistant" and ant_msgs[1]["content"][0]["type"] == "tool_use"

    # 5. S0-04: Claude -> Gemini mid-turn Waterfall migration attaches skip_thought_signature_validator!
    c_conn = await app_client.post("/api/keys/anthropic", headers=auth["headers"], json={"api_key": "sk-ant-api03-t3-waterfall-777777"})
    assert c_conn.status_code == 200
    await app_client.put("/api/profile/waterfall", headers=auth["headers"], json={"models": ["claude-sonnet-5-5", "gemini-3.8-flash"]})
    CapturingMockClient.mode = "claude_tool_then_529_to_gemini"
    CapturingMockClient.call_index = 0
    CapturingMockClient.last_requests = []
    wf_mid = await app_client.post(
        f"/api/projects/{pid}/ai/stream",
        headers=auth["headers"],
        json={"prompt": "Read app.js then finish", "model": "claude-sonnet-5-5", "waterfall": True, "antigravity": True},
    )
    assert wf_mid.status_code == 200
    assert "event: waterfall_transition" in wf_mid.text and "All done!" in wf_mid.text
    gem_reqs = [r for r in CapturingMockClient.last_requests if ":streamGenerateContent" in r["url"]]
    assert len(gem_reqs) == 1
    migrated_json = json.dumps(gem_reqs[0]["json"]["contents"])
    assert "skip_thought_signature_validator" in migrated_json

    # Direct canonical_history_to_gemini unit verification for functionResponse.id echo
    synth_turns = [
        {"role": "user", "blocks": [{"type": "text", "text": "Check file"}]},
        {"role": "assistant", "provider": "anthropic", "model": "claude-sonnet-5-5", "blocks": [{"type": "tool_call", "id": "toolu_abc", "name": "read_file", "args": {"path": "app.js"}}]},
        {"role": "user", "blocks": [{"type": "tool_result", "id": "toolu_abc", "gemini_call_id": "gcall_1", "name": "read_file", "result": {"ok": True}}]},
    ]
    g_contents = canonical_history_to_gemini(synth_turns)
    assert g_contents[1]["parts"][0]["thoughtSignature"] == "skip_thought_signature_validator"
    assert g_contents[2]["parts"][0]["functionResponse"]["id"] == "gcall_1"

    # 6. S0-03: Claude MAX_TOKENS mid-tool_use strips unfinished tool_use block before continuation!
    CapturingMockClient.mode = "claude_max_tokens_mid_tool_use"
    CapturingMockClient.call_index = 0
    CapturingMockClient.last_requests = []
    mt_res = await app_client.post(
        f"/api/projects/{pid}/ai/stream",
        headers=auth["headers"],
        json={"prompt": "Write massive level", "model": "claude-opus-5-5", "antigravity": True},
    )
    assert mt_res.status_code == 200
    assert "Starting edit before token limit..." in mt_res.text and "Claude finished and verified everything cleanly!" in mt_res.text
    ant_mt_reqs = [r for r in CapturingMockClient.last_requests if "anthropic.com" in r["url"] and r["url"].endswith("/messages")]
    assert len(ant_mt_reqs) == 2
    cont_msgs = ant_mt_reqs[1]["json"]["messages"]
    prev_asst = [m for m in cont_msgs if m["role"] == "assistant"][-1]
    assert not any(isinstance(b, dict) and b.get("type") == "tool_use" for b in prev_asst["content"])

    # 7. S2-03, S2-13, S1-01: create_file blocks overwrite, binary files blocked in text tools, unconnected Anthropic delegation errors cleanly
    await app_client.delete("/api/keys/anthropic", headers=auth["headers"])
    png_bytes = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
    up_png = await app_client.put(f"/api/projects/{pid}/assets/assets/sprite.png", headers={**auth["headers"], "Content-Type": "image/png"}, content=png_bytes)
    assert up_png.status_code == 200
    orig_app_js = (await app_client.get(f"/api/projects/{pid}/files/app.js")).text
    CapturingMockClient.mode = "create_existing_and_binary_guard"
    CapturingMockClient.call_index = 0
    CapturingMockClient.last_requests = []
    guard_res = await app_client.post(
        f"/api/projects/{pid}/ai/stream",
        headers=auth["headers"],
        json={"prompt": "Try unsafe file ops and unconnected Claude", "model": "gemini-3.8-flash", "antigravity": True},
    )
    assert guard_res.status_code == 200
    assert (await app_client.get(f"/api/projects/{pid}/files/app.js")).text == orig_app_js
    tool_resp_payload = json.dumps(CapturingMockClient.last_requests[-1]["json"])
    assert "already exists" in tool_resp_payload
    assert "binary" in tool_resp_payload.lower() or "text" in tool_resp_payload.lower()
    assert "not connected" in tool_resp_payload.lower()

    # 8. S1-10: Atomic like toggle never goes negative
    l1 = await app_client.post(f"/api/games/t3_sec/{slug}/like", headers=auth["headers"])
    assert l1.status_code == 200 and l1.json() == {"liked": True, "likes_count": 1}
    l2 = await app_client.post(f"/api/games/t3_sec/{slug}/like", headers=auth["headers"])
    assert l2.status_code == 200 and l2.json() == {"liked": False, "likes_count": 0}

    # 9. S1-08: safe_url_fetch catches invalid ports cleanly with 400 (not 500 ValueError)
    with pytest.raises(HTTPException) as exc_info:
        await safe_url_fetch("http://example.com:99999/")
    assert exc_info.value.status_code == 400

    # 10. S1-09: React/TSX sandbox bridge pins esm.sh ?deps=react@18.3.1,react-dom@18.3.1
    tsx_bridge = build_sandbox_bridge_html(
        {"title": "TSX App", "username": "t3_sec"},
        '<!doctype html><html><head></head><body><div id="root"></div><script type="module" src="src/App.tsx"></script></body></html>',
        "http://play.testserver/t3_sec/tsx-app/",
        "http://testserver",
        [{"path": "index.html"}, {"path": "src/App.tsx"}],
    )
    assert "deps=react@18.3.1,react-dom@18.3.1" in tsx_bridge


@pytest.mark.asyncio
async def test_t3_zero_defect_redos_oom_security_and_ai_pipeline_hardening(clients):
    import re
    import time
    from fastapi import HTTPException
    from backend.ai_tools import (
        _strip_html_linear,
        analyze_project_diagnostics,
        safe_url_fetch,
    )
    from backend.ai_providers import (
        _sanitize_anthropic_tool_id,
        anthropic_history_supports_thinking,
        canonical_history_to_gemini,
    )
    from backend.security import app_security_headers, build_sandbox_bridge_html
    from backend.templates_data import build_template_files

    app_client, _, _ = clients

    # 1. S0 ReDoS proof: adversarial 50 KB unclosed <script > tags must execute strictly in linear time (< 0.5s)
    evil_html = "<script " * 6250
    t0 = time.perf_counter()
    _ = build_sandbox_bridge_html({"title": "T", "username": "u"}, evil_html, "http://play.testserver/u/t/", "http://testserver", [{"path": "index.html"}])
    t_bridge = time.perf_counter() - t0
    t1 = time.perf_counter()
    _ = _strip_html_linear(evil_html, 12000)
    t_strip = time.perf_counter() - t1
    t2 = time.perf_counter()
    _ = analyze_project_diagnostics({"index.html": evil_html}, ["index.html"])
    t_diag = time.perf_counter() - t2
    assert t_bridge < 0.5 and t_strip < 0.5 and t_diag < 0.5

    # 2. S1 Middleware order: TrustedHostMiddleware outermost rejects OPTIONS with spoofed Host BEFORE CORSMiddleware
    evil_opts = await app_client.options(
        "/api/auth/me",
        headers={"Host": "evil.attacker.example", "Origin": "https://studio.yulya.me", "Access-Control-Request-Method": "GET"},
    )
    assert evil_opts.status_code == 400

    # 3. S0 OOM: MaxBodySizeMiddleware rejects >1 MiB body on /api/auth/login with 413
    oversized = b'{"email":"a@b.com","password":"' + (b"x" * (1_100_000)) + b'"}'
    big_res = await app_client.post(
        "/api/auth/login",
        content=oversized,
        headers={"Content-Type": "application/json"},
    )
    assert big_res.status_code == 413

    # 4. S0 OOM: /api/gallery & /api/projects omit inline data:image/ thumbnails and expose thumbnail_url via has_thumbnail
    auth = await _signup_user(app_client, "oom_check@test.dev", username="oom_dev", connect_key=False)
    proj = (await app_client.post("/api/projects", headers=auth["headers"], json={"title": "OOM Proof", "visibility": "public"})).json()["project"]
    pid = proj["id"]
    png_bytes = b"\x89PNG\r\n\x1a\n" + b"\x00" * 48
    thumb_data_url = "data:image/png;base64," + base64.b64encode(png_bytes).decode()
    assert (await app_client.post(f"/api/projects/{pid}/thumbnail", headers=auth["headers"], json={"thumbnail": thumb_data_url})).status_code == 200
    gal = (await app_client.get("/api/gallery")).json()["projects"]
    listed = next(p for p in gal if p["id"] == pid)
    assert listed.get("thumbnail_url", "").startswith(f"/api/projects/{pid}/thumbnail")
    assert not str(listed.get("thumbnail") or "").startswith("data:image/")
    mine = (await app_client.get("/api/projects")).json()["projects"]
    mine_proj = next(p for p in mine if p["id"] == pid)
    assert mine_proj.get("thumbnail_url", "").startswith(f"/api/projects/{pid}/thumbnail")
    assert not str(mine_proj.get("thumbnail") or "").startswith("data:image/")
    thumb_fetch = await app_client.get(listed["thumbnail_url"])
    assert thumb_fetch.status_code == 200 and thumb_fetch.content == png_bytes

    # 5. S2 Non-ASCII API key returns 400 cleanly (never 500 UnicodeEncodeError)
    bad_g = await app_client.post("/api/keys/gemini", headers=auth["headers"], json={"api_key": "AIzaSyValidPrefix🚀1234567890"})
    assert bad_g.status_code == 400
    bad_a = await app_client.post("/api/keys/anthropic", headers=auth["headers"], json={"api_key": "sk-ant-api03-emoji🚀1234567890"})
    assert bad_a.status_code == 400

    # 6. S2 JSON-LD XSS escaping: </script> in title is unicode-escaped inside JSON-LD script block
    await app_client.patch(
        f"/api/projects/{pid}/details",
        headers=auth["headers"],
        json={"title": "Hero </script><img src=x onerror=1> & Co", "description": "Safe JSON-LD", "genre": "ARCADE"},
    )
    html_res = await app_client.get(f"/oom_dev/{proj['slug']}")
    assert html_res.status_code == 200
    ld_match = re.search(r'<script type="application/ld\+json">(.*?)</script>', html_res.text, re.DOTALL)
    assert ld_match is not None
    ld_body = ld_match.group(1)
    assert "</script>" not in ld_body and "\\u003c/script\\u003e" in ld_body and "\\u0026" in ld_body

    # 7. S1 Starter templates: safe JSX title interpolation, canvas double-rAF guard, WebGL2 null guard
    react_files = build_template_files("react-ts-tailwind", 'Boss {Arena} "X" <1>')
    assert '{"Boss {Arena} \\"X\\" <1>"}' in react_files["App.tsx"]
    canvas_files = build_template_files("canvas-arcade", "Star Runner")
    assert "if (running) return" in canvas_files["app.js"]
    glsl_files = build_template_files("glsl-shader", "Plasma")
    assert "if (!gl)" in glsl_files["app.js"]

    # 8. S1 safe_url_fetch blocks non-80/443 ports with 403
    with pytest.raises(HTTPException) as port_exc:
        await safe_url_fetch("https://example.com:8443/secret")
    assert port_exc.value.status_code == 403

    # 9. S1 Plan Mode excludes evaluate_in_preview end-to-end via /ai/stream (both Gemini & Anthropic!)
    assert (await app_client.post("/api/keys/gemini", headers=auth["headers"], json={"api_key": "AIzaSyPlanModeCheck0123456789012"})).status_code == 200
    CapturingMockClient.mode = "simple"
    CapturingMockClient.call_index = 0
    CapturingMockClient.last_requests = []
    plan_res = await app_client.post(
        f"/api/projects/{pid}/ai/stream",
        headers=auth["headers"],
        json={"prompt": "Audit architecture", "model": "gemini-3.8-flash", "antigravity": True, "mode": "plan"},
    )
    assert plan_res.status_code == 200
    plan_gem_names = {t["name"] for t in CapturingMockClient.last_requests[0]["json"]["tools"][0]["functionDeclarations"]}
    assert "evaluate_in_preview" not in plan_gem_names
    assert "read_file" in plan_gem_names and "check_project_diagnostics" in plan_gem_names

    # 10. S1 Gemini 2.x->3.x thoughtSignature patch, grouped functionResponse order, Claude 5.5 adaptive thinking, tool_id sanitizer
    gem2_history = [
        {"role": "user", "blocks": [{"type": "text", "text": "Inspect"}]},
        {
            "role": "assistant",
            "provider": "gemini",
            "model": "gemini-2.5-flash",
            "raw_parts": [{"functionCall": {"name": "read_file", "args": {"path": "app.js"}}}],
            "blocks": [{"type": "tool_call", "id": "c1", "name": "read_file", "args": {"path": "app.js"}}],
        },
        {
            "role": "user",
            "blocks": [
                {"type": "text", "text": "Screenshot attached"},
                {"type": "tool_result", "id": "c1", "name": "read_file", "result": {"ok": True}},
            ],
        },
    ]
    gem_out = canonical_history_to_gemini(gem2_history, active_model="gemini-2.5-flash")
    assert gem_out[1]["parts"][0]["thoughtSignature"] == "skip_thought_signature_validator"
    # functionResponse MUST be ordered before trailing text/media parts
    assert "functionResponse" in gem_out[2]["parts"][0]

    claude55_history = [
        {"role": "user", "blocks": [{"type": "text", "text": "List files"}]},
        {
            "role": "assistant",
            "provider": "anthropic",
            "model": "claude-opus-5-5",
            "raw_parts": [{"type": "tool_use", "id": "toolu_01", "name": "list_files", "input": {}}],
            "blocks": [{"type": "tool_call", "id": "toolu_01", "name": "list_files", "args": {}}],
        },
    ]
    assert anthropic_history_supports_thinking(claude55_history, "claude-opus-5-5") is True
    sanitized = _sanitize_anthropic_tool_id("bad/id with spaces!@#")
    assert re.match(r"^[a-zA-Z0-9_-]{1,64}$", sanitized)

    # 11. S0 Studio CSP keeps base-uri 'self' strict while allowing game CDNs & data:/blob: for compiled srcDoc previews
    studio_csp = app_security_headers("https://api.yulya.me", "https://play.yulya.me", True)["Content-Security-Policy"]
    assert "base-uri 'self'" in studio_csp
    assert "https://cdn.jsdelivr.net" in studio_csp
    assert "https://esm.sh" in studio_csp
    assert "data: blob:" in studio_csp

    # 12. S3 HMAC-SHA256 session token hashing uses SESSION_SECRET (not bare unsalted SHA-256)
    sample_tok = "sample-session-token-12345"
    assert service._token_hash(sample_tok) != service._legacy_token_hash(sample_tok)
    assert len(service._token_hash_candidates(sample_tok)) == 2

    # 13. S0 #1: TRUST_CLOUDFLARE=true MUST reject spoofed leftmost CF IP in XFF + spoofed CF-Connecting-IP
    import os
    from starlette.requests import Request as StarletteRequest
    from backend.security import client_ip
    prev_trust_cf = os.environ.get("TRUST_CLOUDFLARE")
    try:
        os.environ["TRUST_CLOUDFLARE"] = "true"
        spoof_req = StarletteRequest({
            "type": "http", "method": "GET", "path": "/",
            "headers": [
                (b"x-forwarded-for", b"104.16.0.1, 198.51.100.5"),
                (b"cf-connecting-ip", b"198.51.100.77"),
            ],
            "client": ("104.16.0.1", 12345),
        })
        # Even if client.host was polluted to a CF IP, rightmost XFF hop 198.51.100.5 is NOT Cloudflare -> ignore CF-Connecting-IP!
        assert client_ip(spoof_req) == "198.51.100.5"
        real_cf_req = StarletteRequest({
            "type": "http", "method": "GET", "path": "/",
            "headers": [
                (b"x-forwarded-for", b"203.0.113.9, 104.16.0.1"),
                (b"cf-connecting-ip", b"203.0.113.9"),
            ],
            "client": ("10.0.0.2", 12345),
        })
        assert client_ip(real_cf_req) == "203.0.113.9"
    finally:
        if prev_trust_cf is None:
            os.environ.pop("TRUST_CLOUDFLARE", None)
        else:
            os.environ["TRUST_CLOUDFLARE"] = prev_trust_cf

    # 14. S1 #6: Cross-model Gemini failover pairs functionCall.id with functionResponse.id
    cross_gem_hist = [
        {"role": "user", "blocks": [{"type": "text", "text": "Read file"}]},
        {
            "role": "assistant",
            "provider": "gemini",
            "model": "gemini-2.5-flash",
            "blocks": [{"type": "tool_call", "id": "gc_99", "gemini_call_id": "gc_99", "name": "read_file", "args": {"path": "app.js"}}],
        },
        {
            "role": "user",
            "blocks": [{"type": "tool_result", "id": "gc_99", "gemini_call_id": "gc_99", "name": "read_file", "result": {"ok": True}}],
        },
    ]
    gem_migrated = canonical_history_to_gemini(cross_gem_hist, active_model="gemini-3.8-flash")
    assert gem_migrated[1]["parts"][0]["functionCall"].get("id") == "gc_99"
    assert gem_migrated[2]["parts"][0]["functionResponse"].get("id") == "gc_99"

    # 15. S2 #10: Chunked (no Content-Length) >1 MiB body returns clean HTTP 413 (NOT swallowed 400!)
    async def _chunked_big():
        yield b'{"email":"a@b.com","password":"'
        for _ in range(12):
            yield b"x" * 100_000
        yield b'"}'

    chunked_res = await app_client.post(
        "/api/auth/login",
        content=_chunked_big(),
        headers={"Content-Type": "application/json"},
    )
    assert chunked_res.status_code == 413
    assert "error" in chunked_res.json()


@pytest.mark.asyncio
async def test_openai_only_onboarding_models_responses_streaming_tools_media_and_web_search(clients):
    app_client, app_client2, _ = clients

    # 1. Signup WITHOUT Gemini or Claude -> connect ONLY OpenAI key!
    oai_auth = await _signup_user(app_client, "openai_solo@test.dev", username="openai_solo", connect_key=False)
    me_before = (await app_client.get("/api/auth/me")).json()["user"]
    assert me_before["has_api_key"] is False
    assert me_before["connected_providers"] == {"gemini": False, "anthropic": False, "openai": False}

    conn = await app_client.post(
        "/api/keys/openai",
        headers=oai_auth["headers"],
        json={"api_key": "sk-proj-openai-solo-secret-key-1234567890"},
    )
    assert conn.status_code == 200
    assert conn.json()["connected"] is True and conn.json()["provider"] == "openai"
    assert conn.json()["total_models"] == 5  # Non-chat image/audio/embedding/tts/whisper/moderation/sora excluded!
    assert conn.json()["connected_providers"] == {"gemini": False, "anthropic": False, "openai": True}

    # Duplicate OpenAI key on second account MUST be rejected with HTTP 409!
    other_auth = await _signup_user(app_client2, "other_openai@test.dev", username="other_openai", connect_key=False)
    dup = await app_client2.post(
        "/api/keys/openai",
        headers=other_auth["headers"],
        json={"api_key": "sk-proj-openai-solo-secret-key-1234567890"},
    )
    assert dup.status_code == 409

    # /api/models discovers ONLY chat models and resolves antigravity-auto to gpt-6.3-astra!
    models_res = (await app_client.get("/api/models")).json()
    assert models_res["connected"] is True
    assert models_res["models"][0]["id"] == "antigravity-auto"
    assert models_res["models"][0]["resolved_model"] == "gpt-6.3-astra"
    assert models_res["models"][0]["provider"] == "openai"
    model_ids = {m["id"] for m in models_res["models"] if not m.get("dynamic")}
    assert model_ids == {"gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-luna", "gpt-5.4", "o3"}
    assert "gpt-image-2.6-sunburst" not in model_ids
    assert "gpt-audio-1.5" not in model_ids
    assert "text-embedding-3-large" not in model_ids
    assert "sora-2" not in model_ids

    # Unit checks for OpenAI filter, ranking, reasoning config, and N-provider default waterfalls
    assert is_openai_chat_model("gpt-6.3-astra") is True
    assert is_openai_chat_model("gpt-image-2.6-sunburst") is False
    assert is_openai_chat_model("gpt-audio-1.5") is False
    assert is_openai_chat_model("tts-1") is False
    assert rank_openai_model({"id": "gpt-6.3-astra"}) < rank_openai_model({"id": "gpt-6.2-sol"}) < rank_openai_model({"id": "gpt-5.4"})
    assert build_openai_reasoning_config("gpt-6.3-astra", is_antigravity=True, is_plan_mode=False, include_summary=True)[0] == {"effort": "high", "summary": "auto"}
    assert build_openai_reasoning_config("gpt-6.3-astra", is_antigravity=True, is_plan_mode=False, include_summary=False)[0] == {"effort": "high"}
    assert build_openai_reasoning_config("gpt-4.1", is_antigravity=True, is_plan_mode=False)[0] is None
    assert default_waterfall_for_connected_providers({"openai": True})[0] == "gpt-6.3-astra"
    assert len(default_waterfall_for_connected_providers({"gemini": True, "anthropic": True, "openai": True})) == 6

    # 2. Standalone OpenAI Responses API Antigravity run:
    #    - Auto-downgrades HTTP 400 unverified reasoning summary
    #    - Streams reasoning summary -> thought, edit_file, GPT Image transparent sprite, GPT-Audio-1.5 WAV, Responses Web Search, AND live vision screenshot!
    proj = (await app_client.post("/api/projects", headers=oai_auth["headers"], json={"title": "OpenAI Arcade", "visibility": "private"})).json()["project"]
    pid = proj["id"]
    CapturingMockClient.mode = "openai_solo_antigravity_vision_and_tools"
    CapturingMockClient.call_index = 0
    CapturingMockClient.last_requests = []

    async def _feed_vision():
        for _ in range(40):
            await asyncio.sleep(0.03)
            if service.vision_broker._pending:
                cid = next(iter(service.vision_broker._pending.keys()))
                tiny_jpg = "data:image/jpeg;base64," + base64.b64encode(b"\xff\xd8\xff\xe0" + b"\x00" * 64).decode()
                await app_client.post(
                    f"/api/projects/{pid}/ai/tool-result/{cid}",
                    headers=oai_auth["headers"],
                    json={"dataUrl": tiny_jpg, "width": 1280, "height": 720, "consoleErrors": [], "domElements": [{"tag": "canvas"}]},
                )
                return

    feeder = asyncio.create_task(_feed_vision())
    stream_res = await app_client.post(
        f"/api/projects/{pid}/ai/stream",
        headers=oai_auth["headers"],
        json={"prompt": "Patch app.js, generate sprite + voice + search WebGL2 + inspect preview", "model": "antigravity-auto", "antigravity": True},
    )
    await feeder
    assert stream_res.status_code == 200
    assert "event: thought" in stream_res.text and "Planning edits" in stream_res.text
    assert "event: grounding" in stream_res.text and "MDN WebGL2RenderingContext" in stream_res.text
    assert '"engine": "openai"' in stream_res.text
    assert '"provider": "openai"' in stream_res.text
    assert "Live Preview ()" not in stream_res.text
    assert "OpenAI Responses finished and verified everything cleanly!" in stream_res.text
    assert "OpenAI Responses Active!" in (await app_client.get(f"/api/projects/{pid}/files/app.js")).text
    assert (await app_client.get(f"/api/projects/{pid}/files/assets/oai_ship.png")).status_code == 200
    assert (await app_client.get(f"/api/projects/{pid}/files/assets/audio/oai_voice.wav")).status_code == 200

    # Inspect exact OpenAI API requests
    oai_resp_reqs = [
        r for r in CapturingMockClient.last_requests
        if "api.openai.com" in r["url"] and r["url"].endswith("/responses") and r["json"].get("stream") is True
    ]
    # 3 streaming calls: attempt 0 (400 unverified summary) -> retry 0 (200 without summary) -> turn 2 (200 with tool results + encrypted reasoning)
    assert len(oai_resp_reqs) == 3
    first_attempt = oai_resp_reqs[0]["json"]
    retry_attempt = oai_resp_reqs[1]["json"]
    second_turn = oai_resp_reqs[2]["json"]

    assert first_attempt["model"] == "gpt-6.3-astra"
    assert first_attempt["store"] is False
    assert first_attempt["include"] == ["reasoning.encrypted_content"]
    assert len(first_attempt["prompt_cache_key"]) >= 16 and first_attempt["prompt_cache_key"] == retry_attempt["prompt_cache_key"]
    assert "temperature" not in first_attempt and "top_p" not in first_attempt
    assert first_attempt["reasoning"] == {"effort": "high", "summary": "auto"}
    # Every Responses API function tool explicitly sets strict: False so optional params never trigger HTTP 400!
    assert first_attempt["tools"] and all(t.get("strict") is False and t.get("type") == "function" for t in first_attempt["tools"])
    # Retry stripped summary while preserving reasoning effort!
    assert retry_attempt["reasoning"] == {"effort": "high"}
    assert "Standalone OpenAI" in retry_attempt["instructions"]

    # Turn 2 replays encrypted reasoning verbatim WITHOUT server item `id` (store: false ZDR compliance!) AND attaches live preview screenshot inside function_call_output!
    turn2_input = second_turn["input"]
    replayed_reasoning = next(it for it in turn2_input if it.get("type") == "reasoning" and it.get("encrypted_content") == "ENC_OAI_REASONING_001")
    assert "id" not in replayed_reasoning
    replayed_fcs = [it for it in turn2_input if it.get("type") == "function_call"]
    assert replayed_fcs and all("id" not in it and it.get("call_id") for it in replayed_fcs)
    vis_out = next(it for it in turn2_input if it.get("type") == "function_call_output" and it.get("call_id") == "call_oai_vis_5")
    assert isinstance(vis_out["output"], list)
    assert any(c.get("type") == "input_image" and c.get("image_url", "").startswith("data:image/jpeg;base64,") for c in vis_out["output"])

    # Verify GPT Image requested native transparent background and GPT-Audio-1.5 used WAV!
    img_req = next(r for r in CapturingMockClient.last_requests if "/images/generations" in r["url"])
    assert img_req["json"]["background"] == "transparent" and img_req["json"]["output_format"] == "png"
    aud_req = next(r for r in CapturingMockClient.last_requests if "/chat/completions" in r["url"])
    assert aud_req["json"]["model"] == "gpt-audio-1.5" and aud_req["json"]["store"] is False
    assert aud_req["json"]["audio"]["format"] == "wav"

    # 3. Direct REST /ai/generate-image and /ai/generate-audio MUST work in OpenAI-only mode (no Gemini key required!)
    rest_img = await app_client.post(
        f"/api/projects/{pid}/ai/generate-image",
        headers=oai_auth["headers"],
        json={"prompt": "retro arcade badge", "filename": "assets/rest_oai.png"},
    )
    assert rest_img.status_code == 200 and rest_img.json()["engine"] == "openai"
    rest_aud = await app_client.post(
        f"/api/projects/{pid}/ai/generate-audio",
        headers=oai_auth["headers"],
        json={"text": "Insert coin!", "filename": "assets/audio/rest_oai.wav"},
    )
    assert rest_aud.status_code == 200 and rest_aud.json()["engine"] == "openai"

    # 4. 2-character OpenAI flagship models (`o3`, `o1`) MUST pass Waterfall save & streaming validation!
    assert parse_provider_model("o3") == ("openai", "o3")
    assert parse_provider_model("o365-custom")[0] != "openai"
    wf_o3 = await app_client.put(
        "/api/profile/waterfall",
        headers=oai_auth["headers"],
        json={"models": ["o3", "gpt-6.3-astra"]},
    )
    assert wf_o3.status_code == 200 and wf_o3.json()["waterfall"] == ["o3", "gpt-6.3-astra"]
    CapturingMockClient.mode = "simple"
    CapturingMockClient.call_index = 0
    o3_stream = await app_client.post(
        f"/api/projects/{pid}/ai/stream",
        headers=oai_auth["headers"],
        json={"prompt": "Say hi from o3", "model": "o3", "antigravity": False},
    )
    assert o3_stream.status_code == 200 and "OpenAI Responses finished" in o3_stream.text

    # 5. OpenAI-only user CAN remix a public remixable game!
    pub_oai_target = (await app_client2.post("/api/projects", headers=other_auth["headers"], json={"title": "OAI Remix Target", "visibility": "public"})).json()["project"]
    assert (await app_client2.patch(
        f"/api/projects/{pub_oai_target['id']}/details",
        headers=other_auth["headers"],
        json={"title": "OAI Remix Target", "description": "Remixable", "genre": "ARCADE", "allow_remix": True},
    )).status_code == 200
    assert (await app_client.post(f"/api/games/other_openai/{pub_oai_target['slug']}/remix", headers=oai_auth["headers"], json={})).status_code == 200

    # 6. include_reasoning=False omits replayed OpenAI reasoning items cleanly
    hist_with_rs = [
        {"role": "user", "blocks": [{"type": "text", "text": "Go"}]},
        {
            "role": "assistant",
            "provider": "openai",
            "model": "gpt-6.3-astra",
            "raw_parts": [
                {"type": "reasoning", "id": "rs_9", "encrypted_content": "ENC_9", "summary": []},
                {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "Done"}]},
            ],
            "blocks": [{"type": "text", "text": "Done"}],
        },
    ]
    assert not any(it.get("type") == "reasoning" for it in canonical_history_to_openai(hist_with_rs, active_model="gpt-6.3-astra", include_reasoning=False))

    # Disconnect OpenAI cleanly and verify user 2 can now link the freed key!
    del_res = await app_client.delete("/api/keys/openai", headers=oai_auth["headers"])
    assert del_res.status_code == 200 and del_res.json()["connected"] is False
    relink = await app_client2.post(
        "/api/keys/openai",
        headers=other_auth["headers"],
        json={"api_key": "sk-proj-openai-solo-secret-key-1234567890"},
    )
    assert relink.status_code == 200


@pytest.mark.asyncio
async def test_three_provider_cross_ai_delegation_claude_with_openai_and_three_way_waterfall(clients):
    app_client, _, _ = clients
    auth = await _signup_user(app_client, "tri_ai@test.dev", username="tri_ai", connect_key=False)

    # Phase A: Connect Claude + OpenAI ONLY (no Gemini!) -> verify Claude gains OpenAI sprites, audio, web search, & delegation!
    assert (await app_client.post("/api/keys/anthropic", headers=auth["headers"], json={"api_key": "sk-ant-api03-tri-key-1111111111"})).status_code == 200
    assert (await app_client.post("/api/keys/openai", headers=auth["headers"], json={"api_key": "sk-proj-tri-openai-key-2222222222"})).status_code == 200

    proj = (await app_client.post("/api/projects", headers=auth["headers"], json={"title": "Tri-AI Engine", "visibility": "private"})).json()["project"]
    pid = proj["id"]

    CapturingMockClient.mode = "claude_plus_openai_no_gemini"
    CapturingMockClient.call_index = 0
    CapturingMockClient.last_requests = []
    res_co = await app_client.post(
        f"/api/projects/{pid}/ai/stream",
        headers=auth["headers"],
        json={"prompt": "Build sprite, voice, search, and consult OpenAI architect", "model": "claude-opus-5-5", "antigravity": True},
    )
    assert res_co.status_code == 200
    assert (await app_client.get(f"/api/projects/{pid}/files/assets/co_hero.png")).status_code == 200
    assert (await app_client.get(f"/api/projects/{pid}/files/assets/audio/co_go.wav")).status_code == 200
    ant_co = next(r for r in CapturingMockClient.last_requests if "anthropic.com" in r["url"] and r["url"].endswith("/messages"))
    assert "CROSS-AI MODE ACTIVE (2 PROVIDERS CONNECTED)" in ant_co["json"]["system"][0]["text"]
    assert "OpenAI" in ant_co["json"]["system"][0]["text"]
    assert {"generate_image_asset", "generate_audio_asset", "search_grounding"}.issubset({t["name"] for t in ant_co["json"]["tools"]})
    # Verify OpenAI handled delegation cleanly!
    oai_deleg = [r for r in CapturingMockClient.last_requests if "api.openai.com" in r["url"] and r["url"].endswith("/responses") and not r["json"].get("tools")]
    assert len(oai_deleg) == 1 and oai_deleg[0]["json"]["store"] is False

    # Phase B: Connect Gemini too -> ALL 3 PROVIDERS CONNECTED!
    assert (await app_client.post("/api/keys/gemini", headers=auth["headers"], json={"api_key": "AIzaSyTriProviderKey333333333"})).status_code == 200
    m_all = (await app_client.get("/api/models")).json()
    provs_all = {m.get("provider") for m in m_all["models"] if not m.get("dynamic")}
    assert provs_all == {"gemini", "anthropic", "openai"}
    ag_all = (await app_client.get("/api/ai/agents")).json()
    assert set(ag_all["connected_providers"]) == {"gemini", "anthropic", "openai"}

    # Phase C: Live 3-Provider Waterfall Failover! OpenAI (turn 1 tool_call -> turn 2 HTTP 429) -> Claude (HTTP 529) -> Gemini (HTTP 200)!
    wf_save = await app_client.put(
        "/api/profile/waterfall",
        headers=auth["headers"],
        json={"models": ["gpt-6.3-astra", "claude-sonnet-5-5", "gemini-3.8-flash"]},
    )
    assert wf_save.status_code == 200
    CapturingMockClient.mode = "three_way_waterfall_openai_429_claude_529_gemini_200"
    CapturingMockClient.call_index = 0
    CapturingMockClient.last_requests = []
    res_wf = await app_client.post(
        f"/api/projects/{pid}/ai/stream",
        headers=auth["headers"],
        json={"prompt": "Read app.js and finish via 3-way waterfall", "model": "gpt-6.3-astra", "waterfall": True},
    )
    assert res_wf.status_code == 200
    assert "event: waterfall_transition" in res_wf.text
    assert '"to_provider": "anthropic"' in res_wf.text
    assert '"to_provider": "gemini"' in res_wf.text and '"to_model": "gemini-3.8-flash"' in res_wf.text
    assert "All done!" in res_wf.text

    # Verify cross-provider OpenAI -> Claude -> Gemini canonical history translation stayed intact!
    gem_final = [r for r in CapturingMockClient.last_requests if ":streamGenerateContent" in r["url"]]
    assert len(gem_final) == 1
    gem_contents_dump = json.dumps(gem_final[0]["json"]["contents"])
    assert "read_file" in gem_contents_dump and "skip_thought_signature_validator" in gem_contents_dump

    # Unit check: canonical_history_to_openai cleanly converts foreign Gemini/Claude tool turns!
    foreign_hist = [
        {"role": "user", "blocks": [{"type": "text", "text": "Inspect"}]},
        {"role": "assistant", "provider": "anthropic", "model": "claude-opus-5-5", "blocks": [{"type": "tool_call", "id": "toolu_9", "name": "read_file", "args": {"path": "app.js"}}]},
        {"role": "user", "blocks": [{"type": "tool_result", "id": "toolu_9", "name": "read_file", "result": {"ok": True}}]},
    ]
    oai_items = canonical_history_to_openai(foreign_hist, active_model="gpt-6.3-astra")
    assert any(it.get("type") == "function_call" and it.get("call_id") == "toolu_9" for it in oai_items)
    assert any(it.get("type") == "function_call_output" and it.get("call_id") == "toolu_9" for it in oai_items)


@pytest.mark.asyncio
async def test_third_pass_t3_forensic_security_and_protocol_regressions(clients):
    """Verify every security, cryptography, SSRF, protocol, and UX fix from the third-pass T3 forensic audit."""
    from cryptography.fernet import InvalidToken
    from fastapi import HTTPException
    from backend.ai_providers import (
        canonical_history_to_anthropic,
        canonical_history_to_gemini,
        canonical_history_to_openai,
        parse_provider_model,
    )
    from backend.ai_tools import safe_url_fetch
    from backend.security import KeyCipher, build_sandbox_bridge_html

    app_client, _, _ = clients

    # 1. KeyCipher v3 AAD: bound to BOTH user_id AND provider, with zero-downtime v2 backwards compatibility
    cipher = KeyCipher("super-strong-primary-encryption-secret-32chars+")
    ct_oai = cipher.encrypt("sk-proj-secret-1234567890", "user-42", "openai")
    assert ct_oai.startswith("v3:")
    assert cipher.decrypt(ct_oai, "user-42", "openai") == "sk-proj-secret-1234567890"
    with pytest.raises(InvalidToken):
        cipher.decrypt(ct_oai, "user-42", "anthropic")
    with pytest.raises(InvalidToken):
        cipher.decrypt(ct_oai, "user-99", "openai")
    with pytest.raises(InvalidToken):
        cipher.decrypt(ct_oai, "user-42", "")
    # Legacy v2 ciphertext (user-only AAD) continues decrypting seamlessly even when provider is passed
    ct_v2 = cipher.encrypt("AIzaLegacyKey1234567890", "user-42")
    assert ct_v2.startswith("v2:")
    assert cipher.decrypt(ct_v2, "user-42", "gemini") == "AIzaLegacyKey1234567890"

    # 2. Brand & provider shorthand aliases in parse_provider_model (prevents cross-AI delegation 404s)
    assert parse_provider_model("claude") == ("anthropic", "")
    assert parse_provider_model("gpt") == ("openai", "")
    assert parse_provider_model("chatgpt") == ("openai", "")
    assert parse_provider_model("google") == ("gemini", "")
    assert parse_provider_model("aistudio") == ("gemini", "")
    assert parse_provider_model("claude:claude-opus-5-5") == ("anthropic", "claude-opus-5-5")
    assert parse_provider_model("gpt:gpt-6.3-astra") == ("openai", "gpt-6.3-astra")

    # 3. SSRF hardening: reject URL userinfo smuggling and CR/LF control characters before DNS resolution
    with pytest.raises(HTTPException) as exc_userinfo:
        await safe_url_fetch("https://admin:secret@example.com/docs")
    assert exc_userinfo.value.status_code == 400
    with pytest.raises(HTTPException) as exc_crlf:
        await safe_url_fetch("https://example.com/docs\r\nX-Evil: 1")
    assert exc_crlf.value.status_code == 400

    # 4. Orphan tool_result neutralization across Anthropic, Gemini, and OpenAI (zero HTTP 400 after truncation!)
    orphan_hist = [
        {"role": "user", "blocks": [{"type": "text", "text": "Build game"}]},
        {"role": "assistant", "provider": "truncated", "blocks": [{"type": "text", "text": "Starting..."}]},
        {"role": "user", "blocks": [{"type": "tool_result", "id": "toolu_orphan_1", "name": "read_file", "result": {"ok": True}}]},
    ]
    ant_orph = canonical_history_to_anthropic(orphan_hist, active_model="claude-opus-5-5")
    assert not any(
        isinstance(b, dict) and b.get("type") == "tool_result"
        for m in ant_orph
        for b in m["content"]
    )
    gem_orph = canonical_history_to_gemini(orphan_hist, active_model="gemini-3.8-flash")
    assert not any(
        isinstance(p, dict) and "functionResponse" in p
        for m in gem_orph
        for p in m["parts"]
    )
    oai_orph = canonical_history_to_openai(orphan_hist, active_model="gpt-6.3-astra")
    assert not any(it.get("type") == "function_call_output" for it in oai_orph)

    # 5. Text-only model vision stripping (`include_images=False`) across ALL 3 providers
    fake_png_b64 = base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"\x00" * 16).decode("ascii")
    img_hist = [
        {"role": "user", "blocks": [{"type": "text", "text": "Inspect"}, {"type": "image", "mime_type": "image/png", "data": fake_png_b64}]},
    ]
    oai_noimg = canonical_history_to_openai(img_hist, active_model="o3-mini", include_images=False)
    assert "input_image" not in json.dumps(oai_noimg)
    ant_noimg = canonical_history_to_anthropic(img_hist, active_model="claude-opus-5-5", include_images=False)
    assert '"type": "image"' not in json.dumps(ant_noimg)
    gem_noimg = canonical_history_to_gemini(img_hist, active_model="gemma-3-27b-it", include_images=False)
    assert "inlineData" not in json.dumps(gem_noimg)

    # 6. Binary overwrite guard on PUT /api/projects/{id}/files/{path}, v3 key storage & waterfall sync
    auth = await _signup_user(app_client, "forensic3@test.dev", username="forensic3", connect_key=False)
    oai_set = await app_client.post(
        "/api/keys/openai",
        headers=auth["headers"],
        json={"api_key": "sk-proj-forensic-v3-aad-key-9876543210"},
    )
    assert oai_set.status_code == 200
    assert oai_set.json()["waterfall"][0].startswith("gpt-")
    user_doc = await service.store.collection("users").find_one({"username": "forensic3"})
    assert user_doc["provider_keys"]["openai"]["ciphertext"].startswith("v3:")

    proj = (await app_client.post("/api/projects", headers=auth["headers"], json={"title": "Binary Guard", "visibility": "public"})).json()["project"]
    pid, slug = proj["id"], proj["slug"]
    bad_bin_put = await app_client.put(
        f"/api/projects/{pid}/files/assets/sprite.png",
        headers=auth["headers"],
        json={"content": "not a real png"},
    )
    assert bad_bin_put.status_code == 415
    ok_svg_put = await app_client.put(
        f"/api/projects/{pid}/files/assets/icon.svg",
        headers=auth["headers"],
        json={"content": "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 10 10'></svg>"},
    )
    assert ok_svg_put.status_code == 200

    # 7. OpenAI media & grounding SSE events carry explicit engine/provider attribution & non-empty vision path
    CapturingMockClient.mode = "openai_solo_antigravity_vision_and_tools"
    CapturingMockClient.call_index = 0
    CapturingMockClient.last_requests = []

    async def _feed_v3():
        for _ in range(40):
            await asyncio.sleep(0.03)
            if service.vision_broker._pending:
                cid = next(iter(service.vision_broker._pending.keys()))
                tiny_jpg = "data:image/jpeg;base64," + base64.b64encode(b"\xff\xd8\xff\xe0" + b"\x00" * 64).decode()
                await app_client.post(
                    f"/api/projects/{pid}/ai/tool-result/{cid}",
                    headers=auth["headers"],
                    json={"dataUrl": tiny_jpg, "width": 1280, "height": 720, "consoleErrors": [], "domElements": [{"tag": "canvas"}]},
                )
                return

    v3_feeder = asyncio.create_task(_feed_v3())
    oai_stream = await app_client.post(
        f"/api/projects/{pid}/ai/stream",
        headers=auth["headers"],
        json={"prompt": "Create sprite, audio, and search Canvas 2D", "model": "gpt-6.3-astra", "antigravity": True},
    )
    await v3_feeder
    assert oai_stream.status_code == 200
    assert '"engine": "openai"' in oai_stream.text
    assert '"provider": "openai"' in oai_stream.text
    assert "Live Preview ()" not in oai_stream.text

    # 8. Sandbox capture bridge includes 1800ms timeout guard + settled latch + largest-visible-canvas ranking
    bridge_html = build_sandbox_bridge_html(
        {"title": "Cap", "username": "forensic3"},
        "<!doctype html><html><head></head><body><canvas></canvas></body></html>",
        "http://play.testserver/forensic3/binary-guard/",
        "http://testserver",
        [{"path": "index.html"}],
    )
    assert "var settled = false;" in bridge_html
    assert "setTimeout(fallbackCanvas, 1800)" in bridge_html
    assert "ranked.sort" in bridge_html

    # 9. Out-of-bounds score rejection
    bad_score = await app_client.post(f"/api/games/forensic3/{slug}/scores", headers=auth["headers"], json={"score": 1e12})
    assert bad_score.status_code == 400


@pytest.mark.asyncio
async def test_fourth_pass_t3_worker_proxy_ssrf_head_templates_and_media_guards(clients):
    """Fourth-pass T3 zero-defect regression checks:
    - IPv6 transition-tunnel SSRF guards (ipv4_mapped, 6to4, Teredo, NAT64 64:ff9b::/96 & 64:ff9b:1::/48)
    - RFC-compliant HTTP HEAD support across public pages, OG cards, LLMs.txt, thumbnails, and sandbox assets
    - Standardized `/api/games/{u}/{s}/index.html` play_url on PATCH /api/projects/{id}/visibility
    - Starter templates hardening (GLSL compile error logging, Phaser Scale.FIT + touch + YulyaSDK, Canvas 2D DPR cap)
    - Cloudflare Worker proxy route allowlist & JS syntax check
    - OpenAI base64 pre-decode size cap (413) & multipart reference-image filename extension matching
    """
    app_client, _, play_client = clients
    from pathlib import Path
    from backend import app as service
    from backend.ai_tools import _is_public_ip
    from backend.ai_providers import generate_image_openai, generate_audio_openai
    from backend.templates_data import build_template_files, get_templates_catalog

    # 1. IPv6 transition-tunnel SSRF checks
    assert _is_public_ip("8.8.8.8") is True
    assert _is_public_ip("2606:4700:4700::1111") is True
    assert _is_public_ip("::ffff:127.0.0.1") is False
    assert _is_public_ip("::ffff:169.254.169.254") is False
    assert _is_public_ip("2002:7f00:0001::1") is False  # 6to4 embedding 127.0.0.1
    assert _is_public_ip("2002:a9fe:a9fe::1") is False  # 6to4 embedding 169.254.169.254
    assert _is_public_ip("64:ff9b::7f00:1") is False  # Well-known NAT64 embedding 127.0.0.1
    assert _is_public_ip("64:ff9b::a9fe:a9fe") is False  # Well-known NAT64 embedding 169.254.169.254
    assert _is_public_ip("64:ff9b:1::0a00:0001") is False  # Local-use NAT64
    assert _is_public_ip("2001:0000:7f00:0001:0000:0000:80ff:fffe") is False  # Teredo embedding 127.0.0.1

    # 2. Starter templates forensic checks across all 8 templates
    for tpl in get_templates_catalog():
        files = build_template_files(tpl["id"], "Pass4 Verification Game")
        assert "index.html" in files
    canvas_js = build_template_files("canvas-arcade", "Test")["app.js"]
    assert "Math.min(window.devicePixelRatio || 1, 2)" in canvas_js
    assert "e.preventDefault()" in canvas_js
    glsl_js = build_template_files("glsl-shader", "Test")["app.js"]
    assert "gl.COMPILE_STATUS" in glsl_js
    assert "getShaderInfoLog" in glsl_js
    assert "gl.LINK_STATUS" in glsl_js
    phaser_js = build_template_files("phaser-platformer", "Test")["app.js"]
    assert "Phaser.Scale.FIT" in phaser_js
    assert "YulyaSDK" in phaser_js
    assert "pointerdown" in phaser_js

    # 3. Worker proxy route isolation rules present in worker/src/index.js
    worker_src = (Path(__file__).resolve().parent.parent / "worker" / "src" / "index.js").read_text(encoding="utf-8")
    assert "Not found on sandbox origin" in worker_src
    assert "X-Forwarded-Host" in worker_src
    assert "'verify-email'" in worker_src and "'setup-profile'" in worker_src

    # 4. Create project, upload thumbnail, toggle visibility, and verify HTTP HEAD across all routes
    auth = await _signup_user(app_client, "forensic4@test.dev", username="forensic4")
    proj = (
        await app_client.post(
            "/api/projects",
            headers=auth["headers"],
            json={"title": "Head Check Game", "visibility": "private", "template_id": "phaser-platformer"},
        )
    ).json()["project"]
    pid, slug = proj["id"], proj["slug"]

    # Private preview token HEAD on PLAY_ORIGIN
    tok_res = await app_client.post(f"/api/projects/{pid}/preview-token", headers=auth["headers"], json={})
    assert tok_res.status_code == 200
    priv_path = tok_res.json()["url"].split("play.testserver", 1)[-1]
    head_priv = await play_client.head(priv_path)
    assert head_priv.status_code == 200

    # Upload valid PNG thumbnail and verify HEAD /api/projects/{id}/thumbnail
    tiny_png = "data:image/png;base64," + base64.b64encode(
        b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89"
        b"\x00\x00\x00\nIDATx\x9cc\x00\x01\x00\x00\x05\x00\x01\r\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82"
    ).decode("ascii")
    thumb_up = await app_client.post(f"/api/projects/{pid}/thumbnail", headers=auth["headers"], json={"thumbnail": tiny_png})
    assert thumb_up.status_code == 200

    # Publish project & verify standardized play_url
    vis_res = await app_client.patch(f"/api/projects/{pid}/visibility", headers=auth["headers"], json={"visibility": "public"})
    assert vis_res.status_code == 200
    assert vis_res.json()["play_url"].endswith(f"/api/games/forensic4/{slug}/index.html")

    for public_route in (
        "/",
        "/arcade",
        "/templates",
        "/docs",
        "/terms",
        "/privacy",
        "/robots.txt",
        "/sitemap.xml",
        "/llms.txt",
        "/llms-full.txt",
        "/api/health",
        f"/api/projects/{pid}/thumbnail",
        f"/og/game/forensic4/{slug}.png",
        "/og/profile/forensic4.png",
        f"/forensic4/{slug}",
        "/@forensic4",
    ):
        head_resp = await app_client.head(public_route)
        assert head_resp.status_code in {200, 404} and head_resp.status_code != 405, f"HEAD {public_route} returned {head_resp.status_code}"
        if public_route in ("/robots.txt", "/sitemap.xml", "/llms.txt", "/llms-full.txt", "/api/health", f"/api/projects/{pid}/thumbnail"):
            assert head_resp.status_code == 200

    head_pub_game = await play_client.head(f"/api/games/forensic4/{slug}/index.html")
    assert head_pub_game.status_code == 200

    # 5. OpenAI pre-decode base64 cap (413 without allocating decoded bytes) & multipart JPEG extension matching
    seen_multipart_filenames: list[str] = []

    class _OversizeAndMultipartMock:
        def __init__(self, mode_kind: str):
            self.mode_kind = mode_kind

        async def post(self, url: str, **kwargs):
            if self.mode_kind == "oversize_img":
                return httpx.Response(200, json={"data": [{"b64_json": "A" * 8_600_000}]})
            if self.mode_kind == "oversize_aud":
                return httpx.Response(200, json={"choices": [{"message": {"audio": {"data": "A" * 8_600_000}}}]})
            # Multipart fallback: fail 2.6 with 404 so 2.5 multipart runs and inspect files=
            if "files" in kwargs and kwargs["files"]:
                for _, file_tuple in kwargs["files"]:
                    seen_multipart_filenames.append(file_tuple[0])
                tiny_b64 = base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"\x00" * 16).decode("ascii")
                return httpx.Response(200, json={"data": [{"b64_json": tiny_b64}]})
            return httpx.Response(404, json={"error": {"message": "model not available"}})

    with pytest.raises(service.HTTPException) as exc_img:
        await generate_image_openai("sk-test", "pixel spaceship", client=_OversizeAndMultipartMock("oversize_img"))  # type: ignore[arg-type]
    assert exc_img.value.status_code == 413

    with pytest.raises(service.HTTPException) as exc_aud:
        await generate_audio_openai("sk-test", "Game over!", client=_OversizeAndMultipartMock("oversize_aud"))  # type: ignore[arg-type]
    assert exc_aud.value.status_code == 413

    await generate_image_openai(
        "sk-test",
        "edit sprite",
        reference_images=[("image/jpeg", b"\xff\xd8\xff\xe0test"), ("image/webp", b"RIFF\x00\x00\x00\x00WEBP")],
        client=_OversizeAndMultipartMock("multipart_check"),  # type: ignore[arg-type]
    )
    assert seen_multipart_filenames == ["ref_0.jpg", "ref_1.webp"]


@pytest.mark.asyncio
async def test_fifth_pass_t3_concurrency_sdk_delete_race_and_cache_busting(clients):
    """Fifth-pass T3 zero-defect regression checks:
    - YulyaSDK.submitScore accepts string playerName or object meta + Phaser submits on wave clear only
    - Leaderboard keeps personal best per authenticated user and caps anonymous rows at top 100
    - persist_project_file rejects writes to deleted projects (404, zero orphaned file docs)
    - change_password invalidates pending password_resets & MemoryCollection find_one_and_update supports sort
    - Thumbnail cache-busting uses millisecond thumb_v & _serialize_project uses standardized play_url
    - build_sandbox_bridge_html preserves <!doctype html> before <base> & revokes blob URLs
    - update_project_metadata ignores whitespace-only title/genre
    - _ACTIVE_USER_STREAMS reserves slot synchronously before awaiting setup (no 2-stream race bypass)
    """
    app_client, app_client2, _ = clients
    from backend import app as service
    from backend.security import build_sandbox_bridge_html
    from backend.templates_data import build_template_files

    # 1. SDK bridge + blob URL cleanup + doctype preservation when <head> is missing
    bridge_html = build_sandbox_bridge_html(
        {"id": "p1", "title": "No Head", "description": "d", "username": "u"},
        "<!doctype html><body><canvas id='c'></canvas></body>",
        "/api/games/u/no-head/",
        "http://testserver",
        [{"path": "index.html"}, {"path": "main.tsx"}],
    )
    assert bridge_html.lstrip().lower().startswith("<!doctype html>")
    assert "typeof meta === 'string'" in bridge_html
    assert "URL.revokeObjectURL(blobUrl)" in bridge_html

    # 2. Phaser template submits score ONLY on wave clear (inside countActive === 0)
    phaser_js = build_template_files("phaser-platformer", "Wave Check")["app.js"]
    assert phaser_js.count("YulyaSDK.submitScore") == 1
    assert phaser_js.index("countActive(true) === 0") < phaser_js.index("YulyaSDK.submitScore")

    # 3. Create account, request password reset, then change_password -> old reset code MUST fail!
    auth = await _signup_user(app_client, "pass5@test.dev", username="pass5dev", connect_key=True)
    fp = await app_client.post("/api/auth/forgot-password", json={"email": "pass5@test.dev"})
    assert fp.status_code == 200
    old_code = fp.json()["development_code"]
    # Second forgot-password overwrites code in-place (single doc via upsert)
    fp2 = await app_client.post("/api/auth/forgot-password", json={"email": "pass5@test.dev"})
    assert fp2.status_code == 200
    latest_code = fp2.json()["development_code"]
    assert await service.store.collection("password_resets").count_documents({"email_norm": "pass5@test.dev"}) == 1

    chg = await app_client.post(
        "/api/auth/change-password",
        headers=auth["headers"],
        json={"current_password": "StrongPassword#2026", "new_password": "ChangedPass#2027"},
    )
    assert chg.status_code == 200
    assert await service.store.collection("password_resets").count_documents({"email_norm": "pass5@test.dev"}) == 0
    for stale_code in {old_code, latest_code}:
        rr = await app_client.post(
            "/api/auth/reset-password",
            json={"email": "pass5@test.dev", "code": stale_code, "new_password": "HijackPassword#9999"},
        )
        assert rr.status_code == 400

    # 4. Create public project, verify standardized play_url & ms thumbnail cache-busting uniqueness
    proj = (
        await app_client.post(
            "/api/projects",
            headers=auth["headers"],
            json={"title": "Pass 5 Game", "visibility": "public"},
        )
    ).json()["project"]
    pid, slug = proj["id"], proj["slug"]
    assert proj["play_url"].endswith(f"/api/games/pass5dev/{slug}/index.html")

    tiny_png = "data:image/png;base64," + base64.b64encode(
        b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89"
        b"\x00\x00\x00\nIDATx\x9cc\x00\x01\x00\x00\x05\x00\x01\r\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82"
    ).decode("ascii")
    t1 = (await app_client.post(f"/api/projects/{pid}/thumbnail", headers=auth["headers"], json={"thumbnail": tiny_png})).json()["thumbnail"]
    await asyncio.sleep(0.015)
    t2 = (await app_client.post(f"/api/projects/{pid}/thumbnail", headers=auth["headers"], json={"thumbnail": tiny_png})).json()["thumbnail"]
    assert t1 != t2 and "?v=" in t1 and len(t1.split("?v=")[1]) >= 12

    # 5. Leaderboard personal-best upsert (no duplicate flood for authenticated user)
    s1 = await app_client.post(f"/api/games/pass5dev/{slug}/scores", headers=auth["headers"], json={"score": 100})
    assert s1.status_code == 200 and s1.json()["saved"] is True
    s2 = await app_client.post(f"/api/games/pass5dev/{slug}/scores", headers=auth["headers"], json={"score": 50})
    assert s2.status_code == 200 and s2.json()["saved"] is False and s2.json()["entry"]["score"] == 100
    s3 = await app_client.post(f"/api/games/pass5dev/{slug}/scores", headers=auth["headers"], json={"score": 250})
    assert s3.status_code == 200 and s3.json()["saved"] is True and s3.json()["entry"]["score"] == 250
    lb = (await app_client.get(f"/api/games/pass5dev/{slug}/scores")).json()["scores"]
    assert len(lb) == 1 and lb[0]["score"] == 250 and "user_id" not in lb[0] and "user_id" not in s3.json()["entry"]

    # 6. Leaderboard anonymous top-100 cap (insert 102 dummy rows then submit 1 high score)
    scores_col = service.store.collection("game_scores")
    for idx in range(102):
        await scores_col.insert_one({
            "id": f"anon-{idx:03d}",
            "project_id": pid,
            "user_id": None,
            "player": f"G{idx}",
            "score": float(idx),
            "created_at": 1,
        })
    sr = await app_client2.post(f"/api/games/pass5dev/{slug}/scores", json={"score": 999, "player_name": "Champion"})
    assert sr.status_code == 200 and sr.json()["saved"] is True and sr.json()["entry"]["score"] == 999
    assert await scores_col.count_documents({"project_id": pid}) == 100
    sr_low = await app_client2.post(f"/api/games/pass5dev/{slug}/scores", json={"score": -10, "player_name": "LowGuest"})
    assert sr_low.status_code == 200 and sr_low.json()["saved"] is False and sr_low.json()["reason"] == "below_top_100"
    assert await scores_col.count_documents({"project_id": pid}) == 100

    # 7. _ACTIVE_USER_STREAMS synchronous reservation blocks concurrent 3rd stream & releases slot on setup error
    uid = auth["user"]["id"]
    service._ACTIVE_USER_STREAMS[uid] = 2
    try:
        cap_res = await app_client.post(
            f"/api/projects/{pid}/ai/stream",
            headers=auth["headers"],
            json={"prompt": "hi", "model": "gemini-3.8-flash"},
        )
        assert cap_res.status_code == 429
    finally:
        service._ACTIVE_USER_STREAMS.pop(uid, None)
    bad_stream = await app_client.post(
        f"/api/projects/{pid}/ai/stream",
        headers=auth["headers"],
        json={"prompt": "hi", "model": ""},
    )
    assert bad_stream.status_code == 400
    assert uid not in service._ACTIVE_USER_STREAMS

    # 8. Delete project -> persist_project_file MUST reject orphaned write with 404
    stale_proj = await service.store.collection("projects").find_one({"id": pid})
    del_res = await app_client.delete(f"/api/projects/{pid}", headers=auth["headers"])
    assert del_res.status_code == 200
    with pytest.raises(service.HTTPException) as exc_orphan:
        await service.persist_project_file(stale_proj, "orphan.js", b"console.log('ghost');", enforce_etag=False)
    assert exc_orphan.value.status_code == 404
    assert await service.store.collection("files").count_documents({"project_id": pid}) == 0

    # 9. Verify MemoryCollection find_one_and_update honors sort=[('issued_at', -1)]
    ec = service.store.collection("email_codes")
    await ec.insert_one({"email_norm": "sort@test.dev", "salt": "old", "issued_at": 1.0, "attempts": 0, "expires_at": service._expires(600)})
    await ec.insert_one({"email_norm": "sort@test.dev", "salt": "new", "issued_at": 2.0, "attempts": 0, "expires_at": service._expires(600)})
    picked = await ec.find_one_and_update(
        {"email_norm": "sort@test.dev"},
        {"$inc": {"attempts": 1}},
        return_document=service.ReturnDocument.AFTER,
        sort=[("issued_at", -1)],
    )
    assert picked is not None and picked["salt"] == "new" and picked["attempts"] == 1
    await ec.delete_many({"email_norm": "sort@test.dev"})

