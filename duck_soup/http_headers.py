"""The headers duck soup sends with an HTTP request: its own User-Agent, and the `headers` a
source or an http_lookup step sets, with `${ENV_VAR}`s read from the environment.

Caches key on the headers as written, `${ENV_VAR}`s unexpanded, so they never hold a secret.
"""
from __future__ import annotations

import os
import re
import time
from typing import Callable

import requests

from .version import __version__

# Status codes that usually reflect transient rate limits or upstream proxy hiccups.
RETRYABLE_HTTP_STATUSES = frozenset({429, 502, 503, 504})
DEFAULT_HTTP_RETRIES = 3
DEFAULT_HTTP_BACKOFF = 1.0
MAX_RETRY_AFTER = 30.0

# Some services refuse the generic `python-requests/x.y` agent outright: overpass-api.de
# answers it with HTTP 200 and a "Your queries are permanently banned" JSON body, which then
# looks like data.
USER_AGENT = f"duck-soup/{__version__}"

_ENV_VAR = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}")


def with_user_agent(headers: dict[str, str] | None = None) -> dict[str, str]:
    """`headers` plus duck soup's User-Agent, unless they already name one."""
    headers = dict(headers or {})
    if not any(k.lower() == "user-agent" for k in headers):
        headers["User-Agent"] = USER_AGENT
    return headers


def resolve_headers(headers: dict[str, str] | None) -> dict[str, str]:
    """`headers` with each `${ENV_VAR}` replaced by its value; ValueError for one that isn't
    set."""
    def env(m: re.Match) -> str:
        if m.group(1) not in os.environ:
            raise ValueError(f"A header uses ${{{m.group(1)}}}, which isn't set in the environment")
        return os.environ[m.group(1)]

    return {k: _ENV_VAR.sub(env, v) for k, v in (headers or {}).items()}


def request_headers(headers: dict[str, str] | None = None) -> dict[str, str]:
    """What to send: `headers` resolved, plus duck soup's User-Agent unless they set one."""
    return with_user_agent(resolve_headers(headers))


def _retry_delay(resp, attempt: int, backoff: float) -> float:
    hdrs = getattr(resp, "headers", None) or {}
    retry_after = hdrs.get("Retry-After") or hdrs.get("retry-after")
    if retry_after is not None:
        try:
            return max(0.0, min(float(retry_after), MAX_RETRY_AFTER))
        except (TypeError, ValueError):
            pass
    return backoff * (2 ** attempt)


def http_get_with_retry(
    url: str,
    *,
    session: requests.Session | None = None,
    retries: int = DEFAULT_HTTP_RETRIES,
    backoff: float = DEFAULT_HTTP_BACKOFF,
    log: Callable[[str], None] | None = None,
    **kwargs,
):
    """HTTP GET with brief exponential-backoff retries on transient 429/502/503/504 responses
    and connection/timeout errors. Calls `session.get` when a session is given, else
    `requests.get` directly so callers and tests intercepting requests.get work as expected."""
    getter = session.get if session is not None else requests.get
    attempts = max(1, retries)
    for attempt in range(attempts):
        try:
            resp = getter(url, **kwargs)
        except (requests.ConnectionError, requests.Timeout) as exc:
            if attempt + 1 >= attempts:
                raise
            wait = backoff * (2 ** attempt)
            if log:
                log(f"HTTP request failed ({type(exc).__name__}), retrying in {wait:.1f}s…")
            time.sleep(wait)
            continue
        status = getattr(resp, "status_code", 200)
        if status in RETRYABLE_HTTP_STATUSES and attempt + 1 < attempts:
            wait = _retry_delay(resp, attempt, backoff)
            close = getattr(resp, "close", None)
            if callable(close):
                close()
            if log:
                log(f"HTTP {status} from {url}, retrying in {wait:.1f}s…")
            time.sleep(wait)
            continue
        return resp
    raise RuntimeError("unreachable")  # pragma: no cover
