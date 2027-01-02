"""Helpers for Stavrobot scripts to call SQL, the model, and plugin tools."""

import json
import os
import urllib.error
import urllib.request
from typing import Any


def _post(path: str, payload: dict[str, Any]) -> dict[str, Any]:
    api_url = os.environ.get("STAVROBOT_API_URL")
    token = os.environ.get("STAVROBOT_TOKEN")
    if not api_url:
        raise RuntimeError(
            "STAVROBOT_API_URL is not set. Run this script through Stavrobot so it gets a run token."
        )
    if not token:
        raise RuntimeError(
            "STAVROBOT_TOKEN is not set. Run this script through Stavrobot so it gets a run token."
        )
    request = urllib.request.Request(
        f"{api_url.rstrip('/')}{path}",
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request) as response:
            status = response.status
            raw = response.read()
    except urllib.error.HTTPError as error:
        status = error.code
        message = _redact(_error_message(error), token)
        raise RuntimeError(
            f"Stavrobot request to {path} failed with HTTP {status}: {message}"
        ) from None
    except urllib.error.URLError as error:
        reason = _redact(str(error.reason), token)
        raise RuntimeError(
            f"Could not reach Stavrobot API at {_redact(api_url, token)}: {reason}"
        ) from None
    try:
        parsed = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise RuntimeError(
            f"Stavrobot response from {path} was not valid JSON (HTTP {status})"
        ) from None
    if not isinstance(parsed, dict):
        raise RuntimeError(
            f"Stavrobot response from {path} was not a JSON object (HTTP {status})"
        )
    return parsed


def _redact(message: str, token: str) -> str:
    return message.replace(token, "[redacted]")


def _error_message(error: urllib.error.HTTPError) -> str:
    try:
        parsed = json.loads(error.read().decode("utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return str(error.reason)
    if isinstance(parsed, dict) and isinstance(parsed.get("error"), str):
        return parsed["error"]
    return str(error.reason)


def _field(response: dict[str, Any], field: str, path: str) -> Any:
    if field not in response:
        raise RuntimeError(f"Stavrobot response from {path} did not contain '{field}'")
    return response[field]


def sql(sql: str, params: list[Any] | None = None) -> dict[str, Any]:
    payload: dict[str, Any] = {"sql": sql}
    if params is not None:
        payload["params"] = params
    response = _post("/api/scripts/sql", payload)
    _field(response, "rows", "/api/scripts/sql")
    _field(response, "rowCount", "/api/scripts/sql")
    return response


def llm(
    prompt: str,
    system: str | None = None,
    model: str | None = None,
    schema: dict[str, Any] | bool | None = None,
) -> Any:
    payload: dict[str, Any] = {"prompt": prompt}
    if system is not None:
        payload["system"] = system
    if model is not None:
        payload["model"] = model
    if schema is not None:
        payload["schema"] = schema
    response = _post("/api/scripts/llm", payload)
    return _field(response, "result", "/api/scripts/llm")


def plugin(
    plugin: str,
    tool: str,
    parameters: dict[str, Any] | None = None,
) -> str:
    response = _post(
        "/api/scripts/tool-call",
        {
            "plugin": plugin,
            "tool": tool,
            "parameters": {} if parameters is None else parameters,
        },
    )
    output = _field(response, "output", "/api/scripts/tool-call")
    if not isinstance(output, str):
        raise RuntimeError(
            "Stavrobot response from /api/scripts/tool-call did not contain a string 'output'"
        )
    return output
