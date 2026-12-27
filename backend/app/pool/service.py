"""The platform's model relay: one OpenAI-compatible door in front of the
harness platform's model quota.

The problem it solves: every harness CLI carries its own provider credentials
and its own idea of how to talk to a model.  A window whose provider is dead
cannot work, and a window whose provider is expensive burns money.  The relay
turns "who has quota" into "what can I call":

* one public protocol (OpenAI chat completions, plus an Anthropic-compatible
  surface so the Claude CLI can be pointed at it) in front of *several*
  upstream protocols;
* the upstream key is injected **server side** -- a harness that uses the
  relay holds only the relay's own token, never a provider key;
* every request is accounted per upstream, so the office can say "this work
  was paid for by that quota".

What the relay deliberately does **not** do: it does not run tasks, does not
claim work, and does not speak for any harness.  The execution slot stays with
the CLI; only the model behind it is shared.
"""

from __future__ import annotations

import copy
import json
import time
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx

from app.config import settings
from app.net import http_client
from app.pool import user_keys
from app.pool.balance import cached_balances
from app.pool.inventory import build_inventory, cached_minimax_quota
from app.pool.sources import (
    ANTHROPIC,
    CLI,
    OPENAI_CHAT,
    OPENAI_RESPONSES,
    Upstream,
    discover_upstreams,
    pool_config_path,
)
from app.pool.translate import (
    anthropic_response_to_openai,
    anthropic_response_to_stream,
    anthropic_stream_to_openai_stream,
    anthropic_stream_to_responses_stream,
    anthropic_to_openai,
    chat_stream_to_responses_stream,
    chat_to_responses,
    message_text,
    openai_response_to_anthropic,
    openai_to_anthropic,
    responses_stream_to_openai_stream,
    responses_to_chat,
    text_to_responses_stream,
)
from app.usage.cli_reported import read_reported_records

# Parsed usage snapshots keyed by the ledgers' (path, mtime_ns, size). Polling
# the observatory used to re-read and re-parse the whole usage log twice per
# request even when nothing had changed; unchanged ledgers now hit this cache.
_USAGE_CACHE: dict[str, tuple[tuple[object, ...], dict[str, Any]]] = {}
_USAGE_CACHE_LIMIT = 16

#: How long a discovered upstream list / model list is reused.
DISCOVERY_TTL_SECONDS = 30.0


def _upstream_headers(upstream: Any, credential: str | None, *, accept: str = "") -> dict[str, str]:
    """The headers a request to this upstream carries.

    A key the user gave the platform may need extra headers (some gateways
    check the User-Agent or a session header before they answer -- Cloudflare
    error 1010 is the usual one).  Those headers belong to the key, so they
    are stored with it and sent with every request to that upstream.
    """
    headers: dict[str, str] = {"Content-Type": "application/json"}
    if accept:
        headers["Accept"] = accept
    if credential:
        headers["Authorization"] = f"Bearer {credential}"
    extra = getattr(upstream, "extra", None) or {}
    for name, value in (extra.get("headers") or {}).items():
        headers[str(name)] = str(value)
    return headers


def harness_of(consumer: str) -> str:
    """Which harness is spending this quota ("harness/pi" -> "pi")."""
    text = str(consumer or "")
    if text.startswith("harness/"):
        return text[len("harness/") :]
    return ""


def _normalize_chat_data(data: dict[str, Any]) -> dict[str, Any]:
    """Put the text a model said back where the protocol says it belongs.

    Some models answer **entirely in the reasoning field** and leave
    ``content`` empty (the local ollama's thinking models do exactly that).
    A caller that asked for text then sees nothing: the agent loop calls it
    "no output" and the CLI gives up, while the model had answered perfectly
    well (2026-11-17 真机走查：五个成员 CLI 一起"没有回答")。

    Only fires when ``content`` is empty, so a model that answers in both
    fields (thinking *and* answer) is untouched.
    """
    for choice in data.get("choices") or []:
        if not isinstance(choice, dict):
            continue
        message = choice.get("message")
        if not isinstance(message, dict):
            continue
        text = message_text(message)
        if text and not str(message.get("content") or "").strip():
            message["content"] = text
            message.pop("reasoning", None)
            message.pop("reasoning_content", None)
    return data


def _normalize_chunk_payload(payload: str) -> str:
    """One SSE data payload -> the same payload with the text where it belongs."""
    try:
        chunk = json.loads(payload)
    except (TypeError, ValueError):
        return payload
    if not isinstance(chunk, dict):
        return payload
    for choice in chunk.get("choices") or []:
        if not isinstance(choice, dict):
            continue
        delta = choice.get("delta")
        if not isinstance(delta, dict):
            continue
        text = message_text(delta)
        if text and not str(delta.get("content") or "").strip():
            delta["content"] = text
            delta.pop("reasoning", None)
            delta.pop("reasoning_content", None)
    return json.dumps(chunk, ensure_ascii=False)


def _sse_events(lines: Iterator[str]) -> Iterator[str]:
    """Re-emit an upstream's SSE events in the shape SSE requires.

    Every event must be followed by a blank line.  ``iter_lines()`` eats those
    blanks, so passing the lines through verbatim **glues the events together**
    ("}{") and a strict client fails to parse them -- the Pi CLI said exactly
    that: "malformed server-sent event JSON"（2026-11-17 真机走查）。

    While we are here: the text is put back where the protocol says it
    belongs (see :func:`_normalize_chunk_payload`).
    """
    for raw in lines:
        text = str(raw or "").strip()
        if not text:
            continue
        if text.startswith("data:"):
            payload = text[len("data:") :].strip()
            if payload and payload != "[DONE]":
                payload = _normalize_chunk_payload(payload)
            yield "data: " + payload + "\n\n"
        else:
            yield text + "\n\n"


#: 同一模型 id 被几家上游同时提供时，**按这个顺序**挑一家：越靠前越不花钱。
#: 与路由自己的档位顺序一致（free → reserve → metered → user）：先用免费的，
#: 再用订阅兜底，用到按量已经是最后的选择，而"用户自己的 key"排在最后 ——
#: 那笔钱的门是"用户点头"，平台不自己动。
_TIER_RANK = {"free": 0, "reserve": 1, "metered": 2, "user": 3}


def _tier_rank(entry: dict[str, Any]) -> int:
    tier = str(entry.get("tier") or "").strip().lower()
    return _TIER_RANK.get(tier, len(_TIER_RANK))


class PoolError(RuntimeError):
    """The relay cannot serve this request as asked."""

    def __init__(
        self,
        message: str,
        *,
        status: int = 502,
        code: str = "relay_error",
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.details = details


@dataclass(frozen=True, slots=True)
class Route:
    """Where a request goes."""

    upstream: Upstream
    model: str
    #: The model name the upstream knows it by (may differ from the alias).
    upstream_model: str


@dataclass(slots=True)
class Usage:
    """One accounted request."""

    at: str
    model: str
    upstream: str
    protocol: str
    status: int
    duration_ms: int
    prompt_tokens: int = 0
    completion_tokens: int = 0
    #: 缓存命中的 token（读缓存）。
    cached_tokens: int = 0
    #: False when the CLI did not report its usage at all -- then the zeros
    #: are the absence of a number, not a measurement.
    usage_reported: bool = True
    #: Some providers count **credits** instead of tokens.  That is their own
    #: unit; the platform keeps it rather than inventing a token rate.
    credits: float | None = None
    #: The CLI's own session id, when it reports one: it makes the record
    #: traceable back to the CLI's own store.
    session_id: str | None = None
    #: Which harness spent the quota (the pool's caller).
    consumer: str = ""
    note: str = ""
    #: 这次请求走的是**哪一档**额度（free / reserve / metered / user）。
    #:
    #: 为什么记它：用量日志原来只记"谁、花了多少 token"，不记"那笔是免费的还是
    #: 收费的" —— 于是事后没人能自证"这次验证没花按量的钱"。2026-10-29 那次
    #: （98 次请求 / 1010 万输入 token 全走了一条收费模型）就是靠人肉发现的。
    tier: str = ""


#: The discovery caches live in the module, not on the service.
#:
#: The pool service is built per request, so an instance-level TTL would never
#: be hit: every read of the pool would re-read the CLIs' configuration and
#: re-probe the upstreams for their model lists (a network round trip each).
#: The key says what the discovery depends on, so two different homes (or two
#: different relay port sets) never share an answer.
_DISCOVERY: dict[tuple[Any, ...], tuple[float, list[Upstream]]] = {}
_MODELS: dict[tuple[Any, ...], tuple[float, list[dict[str, Any]]]] = {}


def invalidate_discovery() -> None:
    """Forget the cached upstream list and model list.

    Called when something the discovery reads **changes** -- today that is the
    user adding or removing one of their own keys.  Without this, a key added
    a second ago could stay invisible for up to the discovery TTL, and the
    worker would be told "no upstream serves that model" instead of "the user
    has to say yes".
    """
    _DISCOVERY.clear()
    _MODELS.clear()


def _usage_blobs(event: dict[str, Any]) -> list[dict[str, Any]]:
    """Every usage object in one SSE event, wherever the protocol puts it.

    The Responses API puts it under ``response.usage``, the chat API at the
    top level, and the Anthropic API under ``message.usage`` (the input
    arrives in ``message_start``, the output in ``message_delta``).
    """
    found: list[dict[str, Any]] = []
    usage = event.get("usage")
    if isinstance(usage, dict):
        found.append(usage)
    for key in ("response", "message"):
        holder = event.get(key)
        if isinstance(holder, dict) and isinstance(holder.get("usage"), dict):
            found.append(holder["usage"])
    return found


def _cached_tokens(usage: dict[str, Any]) -> int:
    """缓存**命中**的 token 数：各家协议把它放在不同的地方。

    * OpenAI chat: ``usage.prompt_tokens_details.cached_tokens``
    * OpenAI Responses: ``usage.input_tokens_details.cached_tokens``
    * Anthropic: ``usage.cache_read_input_tokens``

    只认**读**缓存（命中）。写缓存（``cache_creation_input_tokens``）不算命中。
    """
    details = usage.get("prompt_tokens_details") or usage.get("input_tokens_details")
    if isinstance(details, dict):
        value = details.get("cached_tokens")
        if isinstance(value, int | float):
            return int(value)
    for key in ("cache_read_input_tokens", "cached_tokens"):
        value = usage.get(key)
        if isinstance(value, int | float):
            return int(value)
    return 0


class _UsageSniffer:
    """Watch an SSE stream for the usage the upstream reports.

    The streamed paths used to account **zero** tokens: the upstream puts
    the usage in the last event, and the pool was yielding those lines
    without looking.  That made the metered tier's spend invisible -- the
    one number the pool is supposed to own.
    """

    def __init__(self) -> None:
        self.prompt = 0
        self.completion = 0
        #: 缓存命中的 token（读缓存）。没有就是 0 —— 那是「provider 没报」，
        #: 不是「一次都没命中」，两者的区别在汇总时说。
        self.cached = 0

    def feed(self, line: str) -> None:
        text = line.strip()
        if not text.startswith("data:"):
            return
        payload = text[5:].strip()
        if not payload or payload == "[DONE]":
            return
        try:
            event = json.loads(payload)
        except ValueError:
            return
        if not isinstance(event, dict):
            return
        for usage in _usage_blobs(event):
            self.prompt = max(
                self.prompt, int(usage.get("input_tokens") or usage.get("prompt_tokens") or 0)
            )
            self.completion = max(
                self.completion,
                int(usage.get("output_tokens") or usage.get("completion_tokens") or 0),
            )
            self.cached = max(self.cached, _cached_tokens(usage))

    def watched(self, lines: Iterator[str]) -> Iterator[str]:
        for line in lines:
            self.feed(line)
            yield line


class PoolService:
    """Routing, translation and accounting for the platform's model pool."""

    def __init__(
        self,
        *,
        home: Path | None = None,
        usage_path: Path | None = None,
        relay_ports: tuple[int, ...] = (8848,),
        timeout: float = 300.0,
    ) -> None:
        self.home = home
        self.usage_path = (
            usage_path
            if usage_path is not None
            else Path(settings.data_dir) / "pool" / "usage.jsonl"
        )
        self.relay_ports = relay_ports
        self.timeout = timeout
        self._upstreams: list[Upstream] = []
        self._upstreams_at = 0.0
        self._models: list[dict[str, Any]] = []
        self._models_at = 0.0

    # ------------------------------------------------------------ discovery

    def upstreams(self, *, refresh: bool = False) -> list[Upstream]:
        now = time.monotonic()
        key = self._discovery_key()
        cached = _DISCOVERY.get(key)
        if refresh or cached is None or now - cached[0] > DISCOVERY_TTL_SECONDS:
            found = discover_upstreams(self.home, relay_ports=self.relay_ports)
            _DISCOVERY[key] = (now, found)
            self._upstreams = found
            self._upstreams_at = now
        else:
            self._upstreams = cached[1]
            self._upstreams_at = cached[0]
        return self._upstreams

    def _discovery_key(self) -> tuple[Any, ...]:
        """What the discovery depends on -- the cache is shared, so the key must say it.

        The **data dir** is part of it since 2026-10-23: the user's own keys
        live under it (``data/user-keys/``), so two data dirs are two different
        sets of upstreams.  Leaving it out meant one data dir's keys could be
        served to another (and the keys of a *different* test/run leak in).
        """
        return (
            str(self.home),
            self.relay_ports,
            str(pool_config_path().resolve()),
            str(settings.data_dir),
        )

    def models(self, *, refresh: bool = False) -> list[dict[str, Any]]:
        """The unified model list: every model the relay can serve, and from where.

        The list is what a client sees in ``GET /v1/models``; each entry keeps
        the upstream it belongs to so the office can show whose quota a model
        would spend.
        """
        now = time.monotonic()
        key = self._discovery_key()
        cached = _MODELS.get(key)
        if not refresh and cached is not None and now - cached[0] <= DISCOVERY_TTL_SECONDS:
            self._models = cached[1]
            self._models_at = cached[0]
            return self._models
        entries: list[dict[str, Any]] = []
        # 同一个模型 id 可能被**几家上游**同时提供：用户的 MiniMax 订阅
        # （``minimax``，兜底档）与 opencode 自己配的那个中转（``opencode:minimax``，
        # 按量档）都叫 ``MiniMax-M3.1-Flash-Preview``。以前"先发现的那家赢"，于是
        # 按量的那条把订阅那条**遮住了** —— 界面按量要点头，池子也按量花钱，而用户
        # 明明有一份订阅额度在那里（2026-11-17 真机走查实测）。
        #
        # 现在按**档位**选：便宜的那家赢（free → reserve → metered → user）。
        # 同档位仍然先发现的那家赢（顺序不变，行为可预期）。
        by_id: dict[str, dict[str, Any]] = {}
        for upstream in self.upstreams(refresh=refresh):
            names = list(upstream.models)
            if not names and upstream.protocol in (OPENAI_CHAT, OPENAI_RESPONSES):
                names = self._probe_models(upstream)
            for name in names:
                entry = {
                    "id": name,
                    "object": "model",
                    "owned_by": upstream.name,
                    "upstream": upstream.name,
                    "protocol": upstream.protocol,
                    "tier": upstream.tier,
                    "source": upstream.origin,
                    "note": upstream.note,
                }
                current = by_id.get(name)
                if current is None or _tier_rank(entry) < _tier_rank(current):
                    by_id[name] = entry
        entries = list(by_id.values())
        self._models = entries
        self._models_at = time.monotonic()
        _MODELS[key] = (self._models_at, entries)
        return entries

    def _probe_models(self, upstream: Upstream) -> list[str]:
        """Ask an OpenAI-compatible upstream what it has."""
        headers = {"Accept": "application/json"}
        credential = upstream.credential_value()
        if credential:
            headers["Authorization"] = f"Bearer {credential}"
        candidates = [upstream.base_url + "/models"]
        if upstream.protocol == OPENAI_RESPONSES:
            # The codex chain serves its catalogue under /v1.
            candidates.insert(0, upstream.base_url + "/v1/models")
        for url in candidates:
            try:
                with http_client(timeout=8.0) as client:
                    response = client.get(url, headers=headers)
            except httpx.HTTPError:
                continue
            if response.status_code >= 400:
                continue
            try:
                document = response.json()
            except ValueError:
                continue
            data = document.get("data") if isinstance(document, dict) else None
            if not isinstance(data, list):
                continue
            names: list[str] = []
            for item in data:
                if isinstance(item, dict) and isinstance(item.get("id"), str):
                    names.append(item["id"])
            if names:
                return names
        return []

    # -------------------------------------------------------------- routing

    def _guard_user_upstream(
        self, upstream: Upstream, *, model: str = "", harness_id: str = ""
    ) -> None:
        """A user's own key is only spent when the user said yes.

        Without this the pool would happily spend somebody's own money the
        moment a model matched -- which is exactly what "asking" is supposed
        to prevent.  So an unapproved key is **asked about** (the office shows
        the question) and the request is refused with a reason a worker can
        act on.
        """
        if upstream.tier != user_keys.USER_TIER:
            return
        key_id = str(upstream.extra.get("key_id") or "")
        if not key_id:
            return
        if user_keys.approved(key_id, harness_id):
            return
        user_keys.raise_request(
            key_id=key_id,
            reason=(
                "the free and metered quotas could not serve this request; "
                "the platform asked the user about their own key"
            ),
            model=model,
        )
        raise PoolError(
            "this model would be served with the user's own key, and the user has "
            "not said yes yet (the office is asking)",
            status=409,
            code="pool_user_key_pending",
        )

    def route(self, model: str, *, harness_id: str = "") -> Route:
        """Find the upstream that serves ``model``.

        The name may be plain (``gpt-6.1-sol``) or prefixed with the relay's
        own namespace (``relay/gpt-6.1-sol``) -- clients that need to be
        explicit can be, clients that just want a model can be lazy.
        """
        wanted = str(model or "").strip()
        if wanted.startswith("relay/"):
            wanted = wanted[len("relay/") :]
        if not wanted:
            raise PoolError("model is required", status=400, code="relay_model_required")
        entries = self.models()
        for entry in entries:
            if entry["id"] == wanted:
                upstream = self._upstream_by_name(str(entry["upstream"]))
                if upstream is None:
                    break
                self._guard_user_upstream(upstream, model=wanted, harness_id=harness_id)
                return Route(upstream=upstream, model=wanted, upstream_model=wanted)
        lowered = wanted.lower()
        for entry in entries:
            if str(entry["id"]).lower() == lowered:
                upstream = self._upstream_by_name(str(entry["upstream"]))
                if upstream is not None:
                    self._guard_user_upstream(
                        upstream, model=str(entry["id"]), harness_id=harness_id
                    )
                    return Route(upstream=upstream, model=wanted, upstream_model=str(entry["id"]))
        known = ", ".join(str(entry["id"]) for entry in entries[:12]) or "(none discovered)"
        raise PoolError(
            f"no upstream serves model {wanted!r}; available: {known}",
            status=404,
            code="relay_model_not_found",
        )

    def _upstream_by_name(self, name: str) -> Upstream | None:
        for upstream in self.upstreams():
            if upstream.name == name:
                return upstream
        return None

    # ------------------------------------------------------------- requests

    def chat_completions(self, payload: dict[str, Any], *, consumer: str = "") -> dict[str, Any]:
        """Serve an OpenAI chat completion from whichever upstream has the model."""
        route = self.route(str(payload.get("model") or ""), harness_id=harness_of(consumer))
        upstream = route.upstream
        if upstream.protocol == CLI:
            return self._cli_chat(route, payload, consumer=consumer)
        credential = upstream.credential_value()
        headers = _upstream_headers(upstream, credential)
        body = dict(payload)
        body["model"] = route.upstream_model
        notes: list[str] = []
        started = time.monotonic()
        if upstream.protocol == ANTHROPIC:
            body, notes = openai_to_anthropic(body)
            url = upstream.base_url + "/v1/messages"
        elif upstream.protocol == OPENAI_RESPONSES:
            # The chain speaks the Responses API only; the caller speaks chat.
            body = chat_to_responses(body)
            url = upstream.base_url + "/responses"
        else:
            url = upstream.base_url + "/chat/completions"
        try:
            with http_client(timeout=self.timeout) as client:
                response = client.post(url, json=body, headers=headers)
        except httpx.HTTPError as exc:
            raise PoolError(f"upstream {upstream.name} is unreachable: {exc}") from exc
        if response.status_code >= 400:
            raise PoolError(
                f"upstream {upstream.name} refused the request ({response.status_code}): "
                f"{response.text[:300]}",
                status=response.status_code,
                code="relay_upstream_rejected",
            )
        try:
            data = response.json()
        except ValueError as exc:
            raise PoolError(f"upstream {upstream.name} answered with a non-JSON body") from exc
        if upstream.protocol == ANTHROPIC:
            data = anthropic_response_to_openai(data, model=route.model)
        elif upstream.protocol == OPENAI_RESPONSES:
            data = responses_to_chat(data, model=route.model)
        else:
            # 文本归位：只回 reasoning 的模型，正文得回到 content 里（见助手函数）。
            data = _normalize_chat_data(data)
        self._account(
            Usage(
                at=_now(),
                model=route.model,
                upstream=upstream.name,
                protocol=upstream.protocol,
                tier=upstream.tier,
                status=response.status_code,
                duration_ms=int((time.monotonic() - started) * 1000),
                prompt_tokens=int((data.get("usage") or {}).get("prompt_tokens") or 0),
                completion_tokens=int((data.get("usage") or {}).get("completion_tokens") or 0),
                consumer=consumer,
                note="; ".join(notes),
            )
        )
        return data

    def messages_stream(self, payload: dict[str, Any], *, consumer: str = "") -> Iterator[str]:
        # Anthropic stream: the Claude CLI always asks for one.
        # The upstream is asked WITHOUT streaming (a chat upstream would
        # answer with an SSE body, which the relay could not read as JSON),
        # so take one complete answer and hand it over as the event
        # sequence the Claude CLI parses.
        body = dict(payload)
        body.pop("stream", None)
        data = self.messages(body, consumer=consumer)
        yield from anthropic_response_to_stream(data)

    def messages(self, payload: dict[str, Any], *, consumer: str = "") -> dict[str, Any]:
        """Serve an Anthropic messages request (the Claude CLI's protocol)."""
        route = self.route(str(payload.get("model") or ""), harness_id=harness_of(consumer))
        upstream = route.upstream
        if upstream.protocol == CLI:
            return self._cli_chat(route, payload, consumer=consumer, protocol="anthropic")
        credential = upstream.credential_value()
        headers = _upstream_headers(upstream, credential)
        body = dict(payload)
        body["model"] = route.upstream_model
        notes: list[str] = []
        started = time.monotonic()
        if upstream.protocol == ANTHROPIC:
            url = upstream.base_url + "/v1/messages"
        else:
            body, notes = anthropic_to_openai(body)
            if upstream.protocol == OPENAI_RESPONSES:
                body = chat_to_responses(body)
                url = upstream.base_url + "/responses"
            else:
                url = upstream.base_url + "/chat/completions"
        try:
            with http_client(timeout=self.timeout) as client:
                response = client.post(url, json=body, headers=headers)
        except httpx.HTTPError as exc:
            raise PoolError(f"upstream {upstream.name} is unreachable: {exc}") from exc
        if response.status_code >= 400:
            raise PoolError(
                f"upstream {upstream.name} refused the request ({response.status_code}): "
                f"{response.text[:300]}",
                status=response.status_code,
                code="relay_upstream_rejected",
            )
        try:
            data = response.json()
        except ValueError as exc:
            raise PoolError(f"upstream {upstream.name} answered with a non-JSON body") from exc
        if upstream.protocol != ANTHROPIC:
            if upstream.protocol == OPENAI_RESPONSES:
                data = responses_to_chat(data, model=route.model)
            data = openai_response_to_anthropic(data, model=route.model)
        self._account(
            Usage(
                at=_now(),
                model=route.model,
                upstream=upstream.name,
                protocol=upstream.protocol,
                tier=upstream.tier,
                status=response.status_code,
                duration_ms=int((time.monotonic() - started) * 1000),
                prompt_tokens=int((data.get("usage") or {}).get("input_tokens") or 0),
                completion_tokens=int((data.get("usage") or {}).get("output_tokens") or 0),
                consumer=consumer,
                note="; ".join(notes),
            )
        )
        return data

    def responses(self, payload: dict[str, Any], *, consumer: str = "") -> dict[str, Any]:
        """Serve an OpenAI *Responses* request (the codex CLI's protocol).

        For an upstream that speaks the Responses API this is a pass-through;
        for a chat-only upstream the request is translated down and the answer
        translated back, so one model list can serve both CLI families.
        """
        route = self.route(str(payload.get("model") or ""), harness_id=harness_of(consumer))
        upstream = route.upstream
        credential = upstream.credential_value()
        headers = _upstream_headers(upstream, credential)
        body = dict(payload)
        body["model"] = route.upstream_model
        started = time.monotonic()
        if upstream.protocol == OPENAI_RESPONSES:
            url = upstream.base_url + "/responses"
        else:
            chat_payload = _responses_to_chat(payload)
            if upstream.protocol == ANTHROPIC:
                chat_payload, _ = openai_to_anthropic(chat_payload)
                url = upstream.base_url + "/v1/messages"
            else:
                url = upstream.base_url + "/chat/completions"
            body = chat_payload
        try:
            with http_client(timeout=self.timeout) as client:
                response = client.post(url, json=body, headers=headers)
        except httpx.HTTPError as exc:
            raise PoolError(f"upstream {upstream.name} is unreachable: {exc}") from exc
        if response.status_code >= 400:
            raise PoolError(
                f"upstream {upstream.name} refused the request ({response.status_code}): "
                f"{response.text[:300]}",
                status=response.status_code,
                code="relay_upstream_rejected",
            )
        try:
            data = response.json()
        except ValueError as exc:
            raise PoolError(f"upstream {upstream.name} answered with a non-JSON body") from exc
        if upstream.protocol != OPENAI_RESPONSES:
            data = _chat_to_responses(data, model=route.model)
        self._account(
            Usage(
                at=_now(),
                model=route.model,
                upstream=upstream.name,
                protocol=upstream.protocol,
                tier=upstream.tier,
                status=response.status_code,
                duration_ms=int((time.monotonic() - started) * 1000),
                prompt_tokens=int((data.get("usage") or {}).get("input_tokens") or 0),
                completion_tokens=int((data.get("usage") or {}).get("output_tokens") or 0),
                consumer=consumer,
            )
        )
        return data

    # ------------------------------------------------------------ streaming

    def _stream_setup(self, route: Route, payload: dict[str, Any], *, target: str):
        """The url, body and headers for a streaming call.

        ``target`` is the protocol the *caller* speaks ("chat" or
        "responses"); the upstream may speak another one, and the translation
        layer sits between.
        """
        upstream = route.upstream
        credential = upstream.credential_value()
        headers = _upstream_headers(upstream, credential, accept="text/event-stream")
        body = dict(payload)
        if upstream.protocol == ANTHROPIC:
            if target == "responses":
                # 调用方说 Responses、上游只会 chat 协议：先把 Responses 请求
                # **降级**成 chat，再翻成 Anthropic。这里以前调的是反方向的
                # ``chat_to_responses`` —— 于是发出去的 body 只有 ``input``、
                # 没有 ``messages``，上游一律 400（2026-11-26 实测："Invalid
                # input: expected array, received undefined", param=messages）。
                # 同一个 400 也让 codex 经池子做 refine/review 时"流断开"。
                body = _responses_to_chat(body)
            body, _ = openai_to_anthropic(body)
            url = upstream.base_url + "/v1/messages"
        elif upstream.protocol == OPENAI_RESPONSES:
            if target == "chat":
                body = chat_to_responses(body)
            url = upstream.base_url + "/responses"
        else:
            if target == "responses":
                # 与上面 Anthropic 那条同一个方向：Responses 调用方 → chat 上游，
                # 必须 **降级** 成 chat（``messages``），不是升级成 Responses。
                body = _responses_to_chat(body)
            url = upstream.base_url + "/chat/completions"
        # 转换函数返回的是新 dict，``model`` 与 ``stream`` 要在转换之后落定，
        # 否则被上游 model id 覆盖或干脆丢掉（上游于是回非流式）。
        body["model"] = route.upstream_model
        body["stream"] = True
        return url, body, headers

    def _upstream_lines(
        self, url: str, body: dict[str, Any], headers: dict[str, str]
    ) -> Iterator[str]:
        with (
            http_client(timeout=self.timeout) as client,
            client.stream("POST", url, json=body, headers=headers) as response,
        ):
            if response.status_code >= 400:
                detail = response.read().decode(errors="replace")[:300]
                raise PoolError(
                    f"the upstream refused the request ({response.status_code}): {detail}",
                    status=response.status_code,
                    code="pool_upstream_rejected",
                )
            for raw in response.iter_lines():
                if raw:
                    yield raw

    def chat_completions_stream(
        self, payload: dict[str, Any], *, consumer: str = ""
    ) -> Iterator[str]:
        """Streamed chat completions from whichever upstream has the model."""
        route = self.route(str(payload.get("model") or ""), harness_id=harness_of(consumer))
        upstream = route.upstream
        if upstream.protocol == CLI:
            # A CLI slot answers in one go; the caller still gets a stream.
            answer = self._cli_chat(route, payload, consumer=consumer)
            text = str((answer["choices"][0]["message"] or {}).get("content") or "")
            yield (
                "data: "
                + json.dumps(
                    {
                        "id": "chatcmpl-pool",
                        "object": "chat.completion.chunk",
                        "created": 0,
                        "model": route.model,
                        "choices": [
                            {"index": 0, "delta": {"content": text}, "finish_reason": None}
                        ],
                    },
                    ensure_ascii=False,
                )
                + "\n\n"
            )
            # The stream has to **end** the way an OpenAI-compatible client
            # expects: a last chunk carrying ``finish_reason`` before ``[DONE]``.
            # Without it the client sees the stream stop mid-answer and calls
            # it a broken response -- the OpenCode CLI did exactly that and
            # retried the same request for ever.
            yield (
                "data: "
                + json.dumps(
                    {
                        "id": "chatcmpl-pool",
                        "object": "chat.completion.chunk",
                        "created": 0,
                        "model": route.model,
                        "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                    },
                    ensure_ascii=False,
                )
                + "\n\n"
            )
            yield "data: [DONE]\n\n"
            return
        url, body, headers = self._stream_setup(route, payload, target="chat")
        started = time.monotonic()
        sniffer = _UsageSniffer()
        lines = sniffer.watched(self._upstream_lines(url, body, headers))
        if upstream.protocol == ANTHROPIC:
            stream = anthropic_stream_to_openai_stream(lines, model=route.model)
        elif upstream.protocol == OPENAI_RESPONSES:
            stream = responses_stream_to_openai_stream(lines, model=route.model)
        else:
            stream = lines
        # SSE 的事件分隔由池子补齐（上游的空行在 iter_lines 里被吃掉了）。
        yield from _sse_events(stream)
        self._account(
            Usage(
                at=_now(),
                model=route.model,
                upstream=upstream.name,
                protocol=upstream.protocol,
                tier=upstream.tier,
                status=200,
                duration_ms=int((time.monotonic() - started) * 1000),
                prompt_tokens=sniffer.prompt,
                completion_tokens=sniffer.completion,
                cached_tokens=sniffer.cached,
                consumer=consumer,
                note="streamed",
            )
        )

    def responses_stream(self, payload: dict[str, Any], *, consumer: str = "") -> Iterator[str]:
        """Streamed OpenAI Responses from whichever upstream has the model.

        The codex CLI is a Responses client: it asks for ``/responses`` and
        expects the Responses event stream, so the pool has to be able to
        *produce* that shape -- from a chat upstream, from an Anthropic
        upstream, or by passing the chain's own stream through.
        """
        route = self.route(str(payload.get("model") or ""), harness_id=harness_of(consumer))
        upstream = route.upstream
        if upstream.protocol == CLI:
            answer = self._cli_chat(route, payload, consumer=consumer)
            text = str((answer["choices"][0]["message"] or {}).get("content") or "")
            # The Responses protocol is a sequence, not a single completion
            # event: a client that only receives `response.completed` renders
            # an empty turn (the Codex CLI did, and the answer was lost).
            yield from text_to_responses_stream(text, model=route.model)
            return
        url, body, headers = self._stream_setup(route, payload, target="responses")
        started = time.monotonic()
        sniffer = _UsageSniffer()
        lines = sniffer.watched(self._upstream_lines(url, body, headers))
        if upstream.protocol == ANTHROPIC:
            stream = anthropic_stream_to_responses_stream(lines, model=route.model)
        elif upstream.protocol == OPENAI_CHAT:
            stream = chat_stream_to_responses_stream(lines, model=route.model)
        else:
            stream = lines
        yield from stream
        self._account(
            Usage(
                at=_now(),
                model=route.model,
                upstream=upstream.name,
                protocol=upstream.protocol,
                tier=upstream.tier,
                status=200,
                duration_ms=int((time.monotonic() - started) * 1000),
                prompt_tokens=sniffer.prompt,
                completion_tokens=sniffer.completion,
                cached_tokens=sniffer.cached,
                consumer=consumer,
                note="streamed (responses)",
            )
        )

    # ----------------------------------------------------------- CLI slots

    def refuse_tools_for_cli(
        self, route: Route, payload: dict[str, Any], *, window: str = ""
    ) -> None:
        """带上工具定义的请求不许打到 CLI 槽位上。

        这一跳把另一个 CLI 当模型用，它只能回一段文字，回不了 ``tool_calls``；
        而它的提示词里写着「Do not use tools, do not read or write files, do not
        run commands」（对「问一句话」是对的）。旧版照单全收的代价是把 agent 弄残：
        2026-10-29 实测 pi 被路由到额度池后，每一条活都回「我无法在『不许用工具』
        的前提下完成这个任务」，10 次领活、0 次交付。

        **为什么单独一个方法**：拒绝必须在**开流之前**发生。``chat_completions_stream``
        是生成器，函数体要等第一次迭代才跑 —— 在生成器里抛错时响应头已经发出去了，
        调用方看到的是「连接被关闭」，而不是这句话。2026-10-30 实测：qwen 指向
        free 档时只拿到 ``UND_ERR_SOCKET: other side closed``，绕了几圈才查到是这个
        原因。所以路由层先调这里，再决定要不要开流。

        ``window``/工具名进 ``details``：回复原文要被保留，同时下次一眼能看出
        「是哪个窗口、带了哪几个工具」才撞上的，而不是只知道选错了档。
        """
        upstream = route.upstream
        tools = payload.get("tools")
        if not tools:
            return
        if getattr(upstream, "protocol", "") != CLI and getattr(upstream, "cli", None) is None:
            # This channel is a REAL API model (the local ollama, a provider
            # endpoint): the tool definitions have to go to it as they are.
            # The check used to refuse EVERY streaming request that carried
            # tools, whatever the upstream was -- and the reason said "served by
            # a CLI slot" while the upstream was the local ollama (2026-11-17
            # real-machine walkthrough: all five member CLIs hit this and the
            # reason was the opposite of the truth).
            return
        tool_names = [
            str((item.get("function") or {}).get("name") or "")
            for item in tools
            if isinstance(item, dict)
        ]
        raise PoolError(
            f"{route.model} 由一个 CLI 当模型来服务（{upstream.name}），这一跳只能回文字、"
            "回不了 tool_calls；带着 "
            f"{len(tools)} 个工具定义来用它，会让调用方以为自己不许用工具。"
            "请给这个窗口换一个真 provider 的模型（额度池里非 CLI 上游的那一档）。",
            status=502,
            # 给自己一个 code：调用方与人都要能一眼认出这是"选错档"，而不是
            # "池子抽风"。没有 code 时对外只有一句 "could not serve"。
            code="relay_cli_cannot_use_tools",
            details={
                "window": window,
                "model": route.model,
                "upstream": upstream.name,
                "tools": [name for name in tool_names if name],
            },
        )

    def _cli_chat(
        self,
        route: Route,
        payload: dict[str, Any],
        *,
        consumer: str = "",
        protocol: str = "openai",
    ) -> dict[str, Any]:
        """Answer from a CLI slot: the CLI is the only client allowed to spend it.

        The answer is wrapped in the protocol the caller asked for, so a Claude
        CLI and an OpenAI client can both spend the same quota.

        **不能服务带工具定义的请求**：这一跳把另一个 CLI 当模型用，它只能回一段
        文字，回不了 `tool_calls`。以前这里照单全收，代价是**把 agent 弄残**：
        CLI-as-model 的提示词里有「Do not use tools, do not read or write files,
        do not run commands」（`CLI_MODEL_PREAMBLE`，对「问一句话」是对的），这句
        混进调用方自己的系统提示词里之后，调用方就真的相信自己不许用工具 ——
        2026-10-29 实测：pi 被路由到额度池后，每一条活都回「我无法在『不许用工具』
        的前提下完成这个任务」，10 次领活、0 次交付。

        所以这里**明确拒绝**，而不是回一段看起来正常的文字：少一次静默的失灵。
        """
        upstream = route.upstream
        if upstream.cli is None:
            raise PoolError(f"upstream {upstream.name} has no CLI slot", status=500)
        self.refuse_tools_for_cli(route, payload, window=consumer)
        started = time.monotonic()
        try:
            report = upstream.cli.run(_messages_of(payload))
        except RuntimeError as exc:
            raise PoolError(f"the CLI slot {upstream.name} failed: {exc}") from exc
        duration = int((time.monotonic() - started) * 1000)
        usage = report.get("usage")
        answer = str(report.get("text") or "")
        self._account(
            Usage(
                at=_now(),
                model=route.model,
                upstream=upstream.name,
                protocol=upstream.protocol,
                tier=upstream.tier,
                status=200,
                duration_ms=duration,
                prompt_tokens=int((usage or {}).get("prompt_tokens") or 0),
                completion_tokens=int((usage or {}).get("completion_tokens") or 0),
                cached_tokens=_cached_tokens(usage or {}),
                # The CLI did not report its usage: say so, instead of
                # recording a zero that reads as "this call was free".
                usage_reported=usage is not None,
                credits=report.get("credits"),
                session_id=report.get("session_id"),
                consumer=consumer,
                note="served by the CLI slot",
            )
        )
        if protocol == "anthropic":
            return {
                "id": "msg_pool",
                "type": "message",
                "role": "assistant",
                "model": route.model,
                "content": [{"type": "text", "text": answer}],
                "stop_reason": "end_turn",
                "stop_sequence": None,
                "usage": {"input_tokens": 0, "output_tokens": 0},
            }
        return {
            "id": "chatcmpl-pool",
            "object": "chat.completion",
            "created": 0,
            "model": route.model,
            "choices": [
                {
                    "index": 0,
                    "message": {"role": "assistant", "content": answer},
                    "finish_reason": "stop",
                }
            ],
            "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
        }

    # ----------------------------------------------------------- accounting

    def _account(self, usage: Usage) -> None:
        # 自己的 key：用户点的是"用一次"，那就**只花这一次**。
        # 放在记账之前：记账失败（磁盘满、路径不对）也不该让这次授权留着 ——
        # 留着就等于"用户点了一次，平台可以一直花"。
        if usage.upstream.startswith("user:"):
            user_keys.spend_once(usage.upstream.split(":", 1)[1])
        if self.usage_path is None:
            return
        try:
            self.usage_path.parent.mkdir(parents=True, exist_ok=True)
            with self.usage_path.open("a", encoding="utf-8") as handle:
                handle.write(
                    json.dumps(
                        {
                            "at": usage.at,
                            "model": usage.model,
                            "upstream": usage.upstream,
                            "protocol": usage.protocol,
                            "tier": usage.tier,
                            "status": usage.status,
                            "duration_ms": usage.duration_ms,
                            "prompt_tokens": usage.prompt_tokens,
                            "completion_tokens": usage.completion_tokens,
                            "cached_tokens": usage.cached_tokens,
                            "usage_reported": usage.usage_reported,
                            "credits": usage.credits,
                            "session_id": usage.session_id,
                            "consumer": usage.consumer,
                            "note": usage.note,
                        },
                        ensure_ascii=False,
                    )
                    + "\n"
                )
        except OSError:
            # Accounting must never break a request.
            pass

    def rosters(self) -> dict[str, list[str]]:
        """What every CLI says it can run (the catalogue, not a tier).

        Read-only: a listing costs no quota.  The office uses it to say "the
        CLI can do this too, but nobody said what it costs".
        """
        from app.pool.sources import discover_cli_rosters

        try:
            return discover_cli_rosters()
        except Exception:  # noqa: BLE001 - a silent CLI is silence, not a guess
            return {}

    def inventory(self) -> dict[str, Any]:
        """What is **left** in each tier, not just what was spent.

        Only the reserve tier (the MiniMax subscription) has a balance that
        can be asked for; the others say so rather than showing a number the
        platform made up.  See :mod:`app.pool.inventory`.
        """
        upstreams = self.upstreams()
        return build_inventory(
            upstreams=upstreams,
            models=self.models(),
            usage=self.usage_summary(),
            quota=self._quota_reading(upstreams),
            balances=cached_balances(upstreams),
        )

    def _quota_reading(self, upstreams: list[Upstream]) -> dict[str, Any]:
        """The MiniMax subscription's remaining, read at most every few minutes.

        No MiniMax upstream means no probe at all: there is nothing to ask
        about, and asking anyway would only cost a round trip.
        """
        if not any(str(getattr(upstream, "tier", "")) == "reserve" for upstream in upstreams):
            return {}
        return cached_minimax_quota()

    def _usage_signature(self) -> tuple[object, ...]:
        if self.usage_path is None:
            return ()
        entries: list[object] = []
        for path in (
            self.usage_path,
            self.usage_path.parent / "usage-corrections.jsonl",
            self.usage_path.parent / "usage-reported.jsonl",
        ):
            try:
                stat = path.stat()
                entries.append((str(path), stat.st_mtime_ns, stat.st_size))
            except OSError:
                entries.append((str(path), None, None))
        return tuple(entries)

    def _cached_usage(self, key: str, compute: Callable[[], dict[str, Any]]) -> dict[str, Any]:
        signature = self._usage_signature()
        cache_key = f"{key}:{self.usage_path}"
        entry = _USAGE_CACHE.get(cache_key)
        if entry is not None and entry[0] == signature:
            return copy.deepcopy(entry[1])
        value = compute()
        if len(_USAGE_CACHE) >= _USAGE_CACHE_LIMIT and cache_key not in _USAGE_CACHE:
            _USAGE_CACHE.pop(next(iter(_USAGE_CACHE)))
        _USAGE_CACHE[cache_key] = (signature, copy.deepcopy(value))
        return value

    def usage_timeline(self, *, hours: int = 24) -> dict[str, Any]:
        hours = max(1, min(int(hours), 24 * 14))
        return self._cached_usage(
            f"timeline:{hours}", lambda: self._usage_timeline_compute(hours=hours)
        )

    def _usage_timeline_compute(self, *, hours: int = 24) -> dict[str, Any]:
        """The quota spend over time, hour by hour.

        A total is not enough to answer "已用额度": the human needs to see
        **when** it was spent.  "Did we just burn through this window's
        quota?" is a question about time, not about a sum -- and a sum
        cannot tell a burst from a trickle.
        """
        hours = max(1, min(int(hours), 24 * 14))
        now = datetime.now(UTC).replace(minute=0, second=0, microsecond=0)
        start = now - timedelta(hours=hours - 1)
        buckets: dict[str, dict[str, Any]] = {}
        for index in range(hours):
            at = (start + timedelta(hours=index)).isoformat()
            buckets[at] = {
                "at": at,
                "requests": 0,
                "prompt_tokens": 0,
                "completion_tokens": 0,
                "cached_tokens": 0,
                "upstreams": {},
                "consumers": {},
                #: 每个窗口（consumer）在这个小时里烧了多少 token。
                "consumer_tokens": {},
                #: 成员**自报**的那部分（自带模型跑的活），同样按小时分桶。
                "reported_consumer_tokens": {},
            }
        outside = 0
        if self.usage_path is not None and self.usage_path.exists():
            try:
                lines = self.usage_path.read_text(encoding="utf-8").splitlines()
            except OSError:
                lines = []
            for line in lines:
                if not line.strip():
                    continue
                try:
                    record = json.loads(line)
                except ValueError:
                    continue
                stamp = _parse_timestamp(str(record.get("at") or ""))
                if stamp is None:
                    continue
                key = stamp.replace(minute=0, second=0, microsecond=0).isoformat()
                bucket = buckets.get(key)
                if bucket is None:
                    outside += 1
                    continue
                bucket["requests"] += 1
                bucket["prompt_tokens"] += int(record.get("prompt_tokens") or 0)
                bucket["completion_tokens"] += int(record.get("completion_tokens") or 0)
                bucket["cached_tokens"] += int(record.get("cached_tokens") or 0)
                upstream = str(record.get("upstream") or "?")
                bucket["upstreams"][upstream] = bucket["upstreams"].get(upstream, 0) + 1
                consumer = str(record.get("consumer") or "?")
                bucket["consumers"][consumer] = bucket["consumers"].get(consumer, 0) + 1
                spent = bucket["consumer_tokens"].setdefault(
                    consumer,
                    {"prompt_tokens": 0, "completion_tokens": 0, "cached_tokens": 0},
                )
                spent["prompt_tokens"] += int(record.get("prompt_tokens") or 0)
                spent["completion_tokens"] += int(record.get("completion_tokens") or 0)
                spent["cached_tokens"] += int(record.get("cached_tokens") or 0)
        # 成员自报的那部分：同一份账，按小时分桶，**不混进**额度池的总数。
        for record in read_reported_records(self._reported_home()):
            stamp = _parse_timestamp(str(record.get("at") or ""))
            if stamp is None:
                continue
            key = stamp.replace(minute=0, second=0, microsecond=0).isoformat()
            bucket = buckets.get(key)
            if bucket is None:
                continue
            consumer = str(record.get("consumer") or "")
            if not consumer:
                continue
            spent = bucket["reported_consumer_tokens"].setdefault(
                consumer,
                {"prompt_tokens": 0, "completion_tokens": 0, "cached_tokens": 0},
            )
            spent["prompt_tokens"] += int(record.get("prompt_tokens") or 0)
            spent["completion_tokens"] += int(record.get("completion_tokens") or 0)
            spent["cached_tokens"] += int(record.get("cached_tokens") or 0)
        return {
            "bucket": "hour",
            "hours": hours,
            "from": start.isoformat(),
            "to": now.isoformat(),
            "outside_window": outside,
            "buckets": list(buckets.values()),
        }

    def _reported_by_consumer(self) -> dict[str, dict[str, Any]]:
        """「成员自报」那本账：按窗口汇总。

        与额度池那本**分开**：这些调用没有走过额度池，不该算进「额度池花了多少」。
        """
        found: dict[str, dict[str, Any]] = {}
        for record in read_reported_records(self._reported_home()):
            consumer = str(record.get("consumer") or "")
            if not consumer:
                continue
            spent = found.setdefault(
                consumer,
                {
                    "requests": 0,
                    "prompt_tokens": 0,
                    "completion_tokens": 0,
                    "cached_tokens": 0,
                },
            )
            spent["requests"] += 1
            spent["prompt_tokens"] += int(record.get("prompt_tokens") or 0)
            spent["completion_tokens"] += int(record.get("completion_tokens") or 0)
            spent["cached_tokens"] += int(record.get("cached_tokens") or 0)
        for spent in found.values():
            spent["cache_hit_rate"] = (
                round(spent["cached_tokens"] / spent["prompt_tokens"], 4)
                if spent["prompt_tokens"] > 0
                else None
            )
        return found

    def _reported_home(self) -> Path:
        """「成员自报」那本账所在的数据目录。"""
        if self.usage_path is not None:
            return self.usage_path.parent.parent
        return Path(settings.data_dir)

    def _corrections(self) -> dict[tuple[str, str, str, str], dict[str, Any]]:
        """The corrections the pool's own log needs.

        A record written before the pool learned to read a stream's usage says
        ``0`` tokens -- and **0 is a false statement**: the tokens were never
        counted, not counted as none.  A correction says so, and the summary
        then reports "not recorded" instead of a zero that would read as
        "this call was free".
        """
        if self.usage_path is None:
            return {}
        path = self.usage_path.parent / "usage-corrections.jsonl"
        if not path.exists():
            return {}
        found: dict[tuple[str, str, str, str], dict[str, Any]] = {}
        try:
            lines = path.read_text(encoding="utf-8").splitlines()
        except OSError:
            return {}
        for line in lines:
            if not line.strip():
                continue
            try:
                record = json.loads(line)
            except ValueError:
                continue
            key = (
                str(record.get("at") or ""),
                str(record.get("upstream") or ""),
                str(record.get("model") or ""),
                str(record.get("consumer") or ""),
            )
            found[key] = record
        return found

    def usage_summary(self) -> dict[str, Any]:
        return self._cached_usage("summary", self._usage_summary_compute)

    def _usage_summary_compute(self) -> dict[str, Any]:
        """Whose quota was spent, and by whom.

        Two views, because both questions matter: *which quota* was spent (the
        upstream) and *who* spent it (the consuming harness).
        """
        summary: dict[str, dict[str, Any]] = {}
        consumers: dict[str, dict[str, Any]] = {}
        if self.usage_path is None or not self.usage_path.exists():
            return {
                "upstreams": summary,
                "consumers": consumers,
                "requests": 0,
                "tokens_unknown": 0,
            }
        corrections = self._corrections()
        requests = 0
        unknown = 0
        # **按档位分的那本账**：这一条能回答"这次验证有没有花按量的钱"。
        # 老记录没有档位（那时还不记），归到"未记录" —— 不猜，也不当成免费。
        by_tier: dict[str, dict[str, int]] = {}
        # 「成员自报」那本账（成员用自带模型跑的活，平台不在那条链路上）。
        # 单独一栏：**额度池的数不掺它** —— 否则「额度池用了多少」就说不清了。
        reported = self._reported_by_consumer()
        try:
            for line in self.usage_path.read_text(encoding="utf-8").splitlines():
                if not line.strip():
                    continue
                try:
                    record = json.loads(line)
                except ValueError:
                    continue
                requests += 1
                upstream = str(record.get("upstream") or "?")
                model = str(record.get("model") or "?")
                consumer = str(record.get("consumer") or "?")
                bucket = summary.setdefault(
                    upstream,
                    {
                        "requests": 0,
                        "prompt_tokens": 0,
                        "completion_tokens": 0,
                        "cached_tokens": 0,
                        "tokens_unknown": 0,
                        "credits": 0.0,
                        "models": {},
                        "consumers": {},
                    },
                )
                bucket["requests"] += 1
                credits = record.get("credits")
                if isinstance(credits, int | float):
                    bucket["credits"] = round(bucket.get("credits", 0.0) + float(credits), 9)
                corrected = corrections.get(
                    (str(record.get("at") or ""), upstream, model, consumer)
                )
                prompt_tokens = int(record.get("prompt_tokens") or 0)
                completion_tokens = int(record.get("completion_tokens") or 0)
                if (
                    corrected is not None
                    or record.get("usage_reported") is False
                    or not (prompt_tokens or completion_tokens)
                ):
                    # The tokens were never counted: say "not recorded", not 0.
                    # A record with no tokens at all is that too -- a call
                    # always uses some, so zero means "not counted".
                    unknown += 1
                    bucket["tokens_unknown"] += 1
                else:
                    bucket["prompt_tokens"] += prompt_tokens
                    bucket["completion_tokens"] += completion_tokens
                    bucket["cached_tokens"] += int(record.get("cached_tokens") or 0)
                bucket["models"][model] = bucket["models"].get(model, 0) + 1
                bucket["consumers"][consumer] = bucket["consumers"].get(consumer, 0) + 1
                tier = str(record.get("tier") or "未记录")
                tier_bucket = by_tier.setdefault(
                    tier,
                    {
                        "requests": 0,
                        "prompt_tokens": 0,
                        "completion_tokens": 0,
                        "cached_tokens": 0,
                        "tokens_unknown": 0,
                    },
                )
                tier_bucket["requests"] += 1
                if (
                    corrected is not None
                    or record.get("usage_reported") is False
                    or not (prompt_tokens or completion_tokens)
                ):
                    tier_bucket["tokens_unknown"] += 1
                else:
                    tier_bucket["prompt_tokens"] += prompt_tokens
                    tier_bucket["completion_tokens"] += completion_tokens
                    tier_bucket["cached_tokens"] += int(record.get("cached_tokens") or 0)
                spent = consumers.setdefault(
                    consumer,
                    {
                        "requests": 0,
                        "upstreams": {},
                        "models": {},
                        "prompt_tokens": 0,
                        "completion_tokens": 0,
                        "cached_tokens": 0,
                        "duration_ms": 0,
                    },
                )
                spent["requests"] += 1
                spent["upstreams"][str(record.get("upstream") or "?")] = (
                    spent["upstreams"].get(str(record.get("upstream") or "?"), 0) + 1
                )
                spent["models"][model] = spent["models"].get(model, 0) + 1
                if not (corrected is not None or record.get("usage_reported") is False):
                    spent["prompt_tokens"] += prompt_tokens
                    spent["completion_tokens"] += completion_tokens
                    spent["cached_tokens"] += int(record.get("cached_tokens") or 0)
                duration = record.get("duration_ms")
                if isinstance(duration, int | float) and duration > 0:
                    spent["duration_ms"] += int(duration)
        except OSError:
            pass
        # 每秒生成多少 token：生成 token ÷ 生成耗时。数不到就**不给数**
        # （给 0 会被读成「一次都没生成」）。
        for spent in consumers.values():
            seconds = spent["duration_ms"] / 1000
            spent["generation_rate"] = (
                round(spent["completion_tokens"] / seconds, 1) if seconds > 0 else None
            )
            spent["cache_hit_rate"] = (
                round(spent["cached_tokens"] / spent["prompt_tokens"], 4)
                if spent["prompt_tokens"] > 0
                else None
            )
        # 成员自报的那部分**挂在同一个 consumer 下面**（同一个窗口），
        # 但另起一个 ``reported``：两笔账的出处不同，不能混成一个数。
        for consumer, numbers in reported.items():
            spent = consumers.setdefault(
                consumer,
                {
                    "requests": 0,
                    "upstreams": {},
                    "models": {},
                    "prompt_tokens": 0,
                    "completion_tokens": 0,
                    "cached_tokens": 0,
                    "duration_ms": 0,
                },
            )
            spent["reported"] = numbers
        return {
            "upstreams": summary,
            "consumers": consumers,
            "by_tier": by_tier,
            "requests": requests,
            "tokens_unknown": unknown,
            "reported_requests": sum(
                int(numbers.get("requests") or 0) for numbers in reported.values()
            ),
        }


def _parse_timestamp(value: str) -> datetime | None:
    """An ISO timestamp, in UTC.  Unparseable is ``None`` -- not a guess."""
    try:
        stamp = datetime.fromisoformat(value)
    except (TypeError, ValueError):
        return None
    if stamp.tzinfo is None:
        stamp = stamp.replace(tzinfo=UTC)
    return stamp.astimezone(UTC)


def _messages_of(payload: dict[str, Any]) -> list[dict[str, Any]]:
    """The messages of a request, whichever protocol it arrived in.

    A chat client sends ``messages``; a Responses client sends ``input``
    (a string, or a list of items).  The CLI slot only ever wants a
    conversation, so both shapes are normalised here.
    """
    messages = payload.get("messages")
    if isinstance(messages, list) and messages:
        return [item for item in messages if isinstance(item, dict)]
    raw = payload.get("input")
    if isinstance(raw, str) and raw.strip():
        return [{"role": "user", "content": raw}]
    if isinstance(raw, list):
        items: list[dict[str, Any]] = []
        for entry in raw:
            if not isinstance(entry, dict):
                continue
            content = entry.get("content")
            if isinstance(content, list):
                text = "\n".join(
                    str(block.get("text") or "")
                    for block in content
                    if isinstance(block, dict) and block.get("text")
                )
            else:
                text = str(content or "")
            items.append({"role": str(entry.get("role") or "user"), "content": text})
        if items:
            return items
    instructions = payload.get("instructions")
    if isinstance(instructions, str) and instructions.strip():
        return [{"role": "system", "content": instructions}]
    return []


def _now() -> str:
    from datetime import UTC, datetime

    return datetime.now(UTC).isoformat()


def _responses_to_chat(payload: dict[str, Any]) -> dict[str, Any]:
    """OpenAI Responses request -> OpenAI chat request.

    codex CLI 只说 Responses（``instructions`` + ``input`` + Responses 形状的
    ``tools``），而池子里多数上游只会 chat（``messages``）。这里把请求**降级**
    过去，并且**保留工具**：codex 全部工作都靠 tools，丢了工具它会以为自己
    没有手，转而回答"我没有权限执行"。

    2026-11-26 之前这里只转 role/content，``tools`` 整块丢掉；流式路径更把
    方向弄反了（把 Responses 请求再往 Responses 转），于是 codex 经池子的每次
    refine/review 都以 ``stream disconnected`` 收场 —— 上游收到的是没有
    ``messages`` 的 body，回 400 "Invalid input: expected array"。
    """
    messages: list[dict[str, Any]] = []
    instructions = payload.get("instructions")
    if isinstance(instructions, str) and instructions.strip():
        messages.append({"role": "system", "content": instructions})

    def _text(content: Any) -> str:
        if isinstance(content, str):
            return content
        if isinstance(content, list):
            parts: list[str] = []
            for block in content:
                if isinstance(block, dict):
                    piece = block.get("text")
                    if isinstance(piece, str) and piece:
                        parts.append(piece)
                elif isinstance(block, str):
                    parts.append(block)
            return "\n".join(parts)
        return "" if content is None else str(content)

    raw_input = payload.get("input")
    if isinstance(raw_input, str):
        messages.append({"role": "user", "content": raw_input})
    elif isinstance(raw_input, list):
        for item in raw_input:
            if isinstance(item, str):
                messages.append({"role": "user", "content": item})
                continue
            if not isinstance(item, dict):
                continue
            kind = str(item.get("type") or "")
            if kind == "function_call":
                # Responses 里 function_call 是独立 item；chat 协议要求它挂在
                # assistant 消息的 tool_calls 上。同一轮的连续多次调用必须并进
                # **同一条** assistant 消息，否则上游判 tool_calls 顺序不合法。
                call = {
                    "id": str(item.get("call_id") or item.get("id") or "call_relay"),
                    "type": "function",
                    "function": {
                        "name": str(item.get("name") or ""),
                        "arguments": (
                            item.get("arguments")
                            if isinstance(item.get("arguments"), str)
                            else json.dumps(item.get("arguments") or {}, ensure_ascii=False)
                        ),
                    },
                }
                if messages and messages[-1].get("role") == "assistant" and "_open" in messages[-1]:
                    messages[-1]["tool_calls"].append(call)
                else:
                    messages.append(
                        {"role": "assistant", "content": "", "tool_calls": [call], "_open": True}
                    )
                continue
            if kind == "function_call_output":
                messages.append(
                    {
                        "role": "tool",
                        "tool_call_id": str(item.get("call_id") or ""),
                        "content": _text(item.get("output")) or "(tool result)",
                    }
                )
                continue
            messages.append(
                {"role": str(item.get("role") or "user"), "content": _text(item.get("content"))}
            )
    for message in messages:
        message.pop("_open", None)

    body: dict[str, Any] = {"model": payload.get("model"), "messages": messages}
    tools = payload.get("tools")
    if isinstance(tools, list):
        converted: list[dict[str, Any]] = []
        for tool in tools:
            if not isinstance(tool, dict) or str(tool.get("type") or "function") != "function":
                # web_search / computer 这类 hosted tool 在 chat 上游没有对应物：
                # 跳过，而不是塞进去让上游 400。
                continue
            name = str(tool.get("name") or "")
            if not name:
                continue
            converted.append(
                {
                    "type": "function",
                    "function": {
                        "name": name,
                        "description": str(tool.get("description") or ""),
                        "parameters": tool.get("parameters")
                        or {"type": "object", "properties": {}},
                    },
                }
            )
        if converted:
            body["tools"] = converted
            choice = payload.get("tool_choice")
            if isinstance(choice, str) and choice in {"auto", "none", "required"}:
                body["tool_choice"] = choice
            elif isinstance(choice, dict) and choice.get("name"):
                body["tool_choice"] = {
                    "type": "function",
                    "function": {"name": str(choice["name"])},
                }
    if payload.get("parallel_tool_calls") is not None:
        body["parallel_tool_calls"] = bool(payload["parallel_tool_calls"])
    if payload.get("max_output_tokens"):
        body["max_tokens"] = int(payload["max_output_tokens"])
    for key in ("temperature", "top_p"):
        if payload.get(key) is not None:
            body[key] = payload[key]
    if payload.get("stream"):
        body["stream"] = True
    return body


def _chat_to_responses(data: dict[str, Any], *, model: str) -> dict[str, Any]:
    """OpenAI chat response -> OpenAI Responses response (best effort)."""
    choices = data.get("choices") or []
    text = ""
    if choices and isinstance(choices[0], dict):
        text = str((choices[0].get("message") or {}).get("content") or "")
    usage = data.get("usage") or {}
    return {
        "id": str(data.get("id") or "resp_relay"),
        "object": "response",
        "created_at": 0,
        "model": str(data.get("model") or model),
        "status": "completed",
        "output": [
            {
                "type": "message",
                "role": "assistant",
                "content": [{"type": "output_text", "text": text}],
            }
        ],
        "usage": {
            "input_tokens": int(usage.get("prompt_tokens") or 0),
            "output_tokens": int(usage.get("completion_tokens") or 0),
            "total_tokens": int(usage.get("total_tokens") or 0),
        },
    }
