"""The headers duck soup sends with an HTTP request: its own User-Agent, and the `headers` a
source or an http_lookup step sets, with `${ENV_VAR}`s read from the environment.

Caches key on the headers as written, `${ENV_VAR}`s unexpanded, so they never hold a secret.
"""
from __future__ import annotations

import os
import re

from .version import __version__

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
