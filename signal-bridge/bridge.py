#!/usr/bin/env python3
"""
Signal bridge script that connects signal-cli to the stavrobot agent API.

Starts signal-cli as a subprocess, listens for incoming Signal messages via SSE,
forwards them to the agent API, and sends replies back via Signal.
"""

import base64
import http.client
import http.server
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import tomllib
from datetime import datetime

from markdown_to_signal import convert_markdown
from signal_to_markdown import convert_signal_to_markdown

# Stored when signal-cli returns a RATE_LIMIT_FAILURE, cleared after a successful
# challenge submission. Only one pending challenge is tracked at a time.
_rate_limit_token: str | None = None
_rate_limit_retry_after_seconds: int | None = None

# Set in main() after reading config. Used by send_agent_request for outbound auth.
_password: str = ""

# Timestamps of the approval messages the bridge sent for the app, each mapped to
# the recipient it went to and the secret of the approval request. The secret is
# what approves the request, so it is handed to the bridge only to be posted back
# to the app once the owner reacts to exactly that message. The map lives in
# memory only: after a restart the owner approves through the link instead.
# The HTTP thread adds entries while the event stream thread reads and removes
# them. A lock, and not the interpreter lock, guards the map: the eviction of the
# oldest entry and the insertion that follows are two steps that must not
# interleave with a removal. No network call is made while the lock is held, so
# a slow call to signal-cli or the app never holds up the other thread.
_approval_messages_lock = threading.Lock()
_approval_messages: dict[int, tuple[str, str]] = {}

# The oldest entries are dropped first, so a message that was sent long ago and
# never answered cannot keep its secret in memory forever.
_APPROVAL_MESSAGES_MAX = 100

# The reactions that approve a request, mapped to the duration they grant. Signal
# clients may send an emoji with or without the variation selector U+FE0F, so
# the selector is stripped before the lookup and an exact match is required.
_APPROVAL_REACTION_DURATIONS: dict[str, str] = {
    "\N{THUMBS UP SIGN}": "once",
    "\N{CLOCK FACE ONE OCLOCK}": "hour",
    "\N{CALENDAR}": "day",
}
_VARIATION_SELECTOR = "\ufe0f"

_APPROVED_REACTION = "\N{WHITE HEAVY CHECK MARK}"
_NOT_WAITING_REACTION = "\N{CROSS MARK}"


def check_auth(auth_header: str | None, password: str) -> bool:
    """Return True if the Authorization header contains the correct Basic Auth password."""
    if not auth_header:
        return False
    if not auth_header.startswith("Basic "):
        return False
    try:
        decoded = base64.b64decode(auth_header[len("Basic "):]).decode()
    except Exception:
        return False
    # The format is ":password" (empty username).
    _, _, provided_password = decoded.partition(":")
    return provided_password == password


def log(message: str) -> None:
    """Log a message to stdout with timestamp."""
    timestamp = datetime.now().isoformat()
    print(f"[{timestamp}] {message}", flush=True)


class RequestCounter:
    """Thread-safe monotonically incrementing counter for JSON-RPC request IDs."""

    def __init__(self) -> None:
        """Initialise the counter at zero."""
        self._value: int = 0
        self._lock: threading.Lock = threading.Lock()

    def next(self) -> int:
        """Increment the counter and return the new value."""
        with self._lock:
            self._value += 1
            return self._value


def load_config() -> dict:
    """Load and parse the TOML configuration file."""
    config_path = "/root/config/config.toml"
    with open(config_path, "rb") as file:
        config = tomllib.load(file)
    return config


def wait_for_signal_cli_ready(timeout_seconds: int = 30) -> None:
    """Poll signal-cli health check endpoint until ready or timeout."""
    log("Waiting for signal-cli to be ready...")
    start_time = time.time()
    while time.time() - start_time < timeout_seconds:
        try:
            connection = http.client.HTTPConnection("localhost", 8080, timeout=2)
            connection.request("GET", "/api/v1/check")
            response = connection.getresponse()
            if response.status == 200:
                log("signal-cli is ready")
                connection.close()
                return
            connection.close()
        except (ConnectionRefusedError, OSError):
            pass
        time.sleep(0.5)
    raise TimeoutError("signal-cli did not become ready within timeout")


def start_signal_cli(account: str) -> subprocess.Popen:
    """Start signal-cli daemon as a subprocess."""
    command = [
        "signal-cli",
        "--trust-new-identities",
        "always",
        "-a",
        account,
        "daemon",
        "--http",
        "localhost:8080",
        "--receive-mode",
        "on-start",
        "--send-read-receipts",
    ]
    log(f"Starting signal-cli: {' '.join(command)}")
    process = subprocess.Popen(command)
    return process


def send_agent_request(
    message_text: str | None,
    sender: str,
    files: list[dict] | None = None,
    participant: dict | None = None,
    sender_label: str | None = None,
    addressed_to_bot: bool = False,
) -> str:
    """Send a message to the agent API and return the response.

    At least one of message_text or files must be provided. For group messages
    sender is the group ID and participant carries the individual sender.
    """
    log(f"send_agent_request: sending to agent API (message length={len(message_text) if message_text else 0}, files={len(files) if files else 0}, sender={sender}, participant={participant}, senderLabel={sender_label})")
    connection = http.client.HTTPConnection("app", 3000, timeout=60)
    payload: dict = {"source": "signal", "sender": sender, "addressedToBot": addressed_to_bot}
    if participant is not None:
        payload["participant"] = participant
    if sender_label is not None:
        payload["senderLabel"] = sender_label
    if message_text is not None:
        payload["message"] = message_text
    if files is not None:
        payload["files"] = files
    body = json.dumps(payload)
    connection.request("POST", "/chat", body, app_request_headers())
    response = connection.getresponse()
    response_data = response.read()
    connection.close()
    log(f"send_agent_request: agent API response status={response.status}, body length={len(response_data)}")

    if response.status != 200:
        log(f"send_agent_request: error response body: {response_data.decode()}")
        raise RuntimeError(f"Agent API returned status {response.status}")

    response_json = json.loads(response_data)
    if "response" not in response_json or not isinstance(response_json["response"], str):
        raise RuntimeError(
            f"Agent API returned unexpected response shape: {response_json!r}"
        )
    return response_json["response"]


def _extract_rate_limit_info(error: dict) -> tuple[str, int] | None:
    """Extract (token, retryAfterSeconds) from a signal-cli RATE_LIMIT_FAILURE error, or None."""
    results = (
        error.get("data", {})
        .get("response", {})
        .get("results", [])
    )
    if not isinstance(results, list):
        return None
    for result in results:
        if isinstance(result, dict) and result.get("type") == "RATE_LIMIT_FAILURE":
            token = result.get("token")
            retry_after = result.get("retryAfterSeconds")
            if isinstance(token, str) and isinstance(retry_after, int):
                return token, retry_after
    return None


# Signal phone numbers arrive in E.164 format (e.g. "+33123456789"). Anything
# that is neither a phone number nor a UUID is treated as a base64 group ID.
_PHONE_NUMBER_PATTERN = re.compile(r"^\+\d+$")
_UUID_PATTERN = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")


def recipient_params(recipient: str) -> dict:
    """Return the JSON-RPC params that address the given recipient.

    Phone numbers and UUIDs go in the 'recipient' list; anything else (i.e. a
    base64 group ID) goes in the 'groupId' string parameter.
    """
    if _PHONE_NUMBER_PATTERN.match(recipient) or _UUID_PATTERN.match(recipient):
        return {"recipient": [recipient]}
    return {"groupId": recipient}


def app_request_headers() -> dict[str, str]:
    """Return the headers of a JSON request to the app, authenticated as the bridge."""
    auth_token = base64.b64encode(f":{_password}".encode()).decode()
    return {
        "Content-Type": "application/json",
        "Authorization": f"Basic {auth_token}",
    }


def remember_approval_message(timestamp: int, recipient: str, secret: str) -> None:
    """Keep the recipient and secret of an approval message the bridge just sent."""
    with _approval_messages_lock:
        while len(_approval_messages) >= _APPROVAL_MESSAGES_MAX:
            del _approval_messages[next(iter(_approval_messages))]
        _approval_messages[timestamp] = (recipient, secret)


def take_approval_message(timestamp: int) -> tuple[str, str] | None:
    """Return and remove the recipient and secret of an approval message, or None when none was sent with that timestamp."""
    with _approval_messages_lock:
        return _approval_messages.pop(timestamp, None)


def approval_duration(reaction_emoji: object) -> str | None:
    """Return the duration a reaction emoji grants, or None for any other emoji."""
    if not isinstance(reaction_emoji, str):
        return None
    return _APPROVAL_REACTION_DURATIONS.get(reaction_emoji.replace(_VARIATION_SELECTOR, ""))


def send_signal_reaction(
    recipient: str,
    emoji: str,
    target_author: str,
    target_timestamp: int,
    request_id: int,
) -> str:
    """React to a message via signal-cli JSON-RPC.

    Returns "ok" or "error". The result is best-effort, so a rate-limit failure
    is reported as a plain error rather than entering the captcha challenge flow.
    """
    params: dict = {
        "emoji": emoji,
        "targetAuthor": target_author,
        "targetTimestamp": target_timestamp,
        **recipient_params(recipient),
    }
    connection = http.client.HTTPConnection("localhost", 8080, timeout=10)
    body = json.dumps({
        "jsonrpc": "2.0",
        "method": "sendReaction",
        "params": params,
        "id": request_id,
    })
    headers = {"Content-Type": "application/json"}
    connection.request("POST", "/api/v1/rpc", body, headers)
    response = connection.getresponse()
    response_data = response.read()
    connection.close()

    if response.status != 200:
        log(f"Warning: signal-cli sendReaction returned status {response.status}")
        return "error"

    result = json.loads(response_data)
    if "error" in result:
        log(f"Warning: signal-cli sendReaction failed with code {result['error'].get('code')}")
        return "error"

    return "ok"


def approve_from_reaction(
    recipient: str,
    secret: str,
    duration: str,
    account: str,
    target_timestamp: int,
    request_counter: RequestCounter,
) -> None:
    """Approve a request on the app's behalf and show the outcome as a reaction.

    The entry is dropped once the app has answered whether the request was still
    waiting, because the same reaction must not be answered twice. On any
    other failure the entry stays, so the owner can react again.
    """
    log(f"Approval reaction accepted for a message sent to {recipient}, approving as {duration}")
    connection = http.client.HTTPConnection("app", 3000, timeout=60)
    body = json.dumps({"secret": secret, "duration": duration})
    try:
        connection.request("POST", "/api/approvals/approve", body, app_request_headers())
        response = connection.getresponse()
        response_data = response.read()
        status = response.status
    finally:
        connection.close()
    log(f"Approval reaction: app answered status={status}, body length={len(response_data)}")

    if status not in (200, 404):
        log(f"Warning: approval reaction not answered as approved or gone (status={status}), the owner can react again")
        return

    # The entry may already be gone: the bound on the map can evict it while
    # this request to the app is in flight.
    take_approval_message(target_timestamp)
    emoji = _APPROVED_REACTION if status == 200 else _NOT_WAITING_REACTION
    reaction_result = send_signal_reaction(
        recipient,
        emoji,
        account,
        target_timestamp,
        request_counter.next(),
    )
    if reaction_result != "ok":
        log("Warning: could not show the outcome of an approval reaction on Signal")


def handle_approval_reaction(
    event_data: dict,
    data_message: dict,
    source_number: object,
    source_uuid: object,
    request_counter: RequestCounter,
) -> bool:
    """Approve a pending request from the owner's reaction to its notification.

    Returns True when the event was a reaction. A reaction never reaches the
    agent, whatever it did here.
    """
    reaction = data_message.get("reaction")
    if not isinstance(reaction, dict):
        return False

    # A reaction in a group is ignored even when the owner sent it, because
    # the notification is only ever sent to the owner directly.
    if isinstance(data_message.get("groupInfo"), dict):
        log("Approval reaction ignored: sent in a group")
        return True

    account = event_data.get("account")
    target_sent_timestamp = reaction.get("targetSentTimestamp")
    emoji = reaction.get("emoji")

    # The author of the reacted message must be the bot itself, so a reaction
    # to anyone else's message is not an approval.
    if not isinstance(account, str) or account not in (
        reaction.get("targetAuthorNumber"),
        reaction.get("targetAuthorUuid"),
        reaction.get("targetAuthor"),
    ):
        log("Approval reaction ignored: it is not on a message from this account")
        return True
    entry = None
    if isinstance(target_sent_timestamp, int):
        with _approval_messages_lock:
            entry = _approval_messages.get(target_sent_timestamp)
    if entry is None:
        log("Approval reaction ignored: no approval message was sent with that timestamp")
        return True
    recipient, secret = entry
    if recipient not in (source_number, source_uuid):
        log("Approval reaction ignored: sent by someone other than the recipient of the approval message")
        return True
    if reaction.get("isRemove") is True:
        log("Approval reaction ignored: it removes a reaction")
        return True
    duration = approval_duration(emoji)
    if duration is None:
        log("Approval reaction ignored: the emoji approves no duration")
        return True

    try:
        approve_from_reaction(recipient, secret, duration, account, target_sent_timestamp, request_counter)
    except (OSError, RuntimeError, json.JSONDecodeError) as error:
        log(f"Error handling approval reaction: {error}")
    return True


def send_signal_message(
    recipient: str,
    message_text: str,
    request_id: int,
    text_styles: list[str] | None = None,
) -> int | str:
    """Send a message via signal-cli JSON-RPC.

    Returns the timestamp of the sent message, "rate_limited", or "error".
    """
    global _rate_limit_token, _rate_limit_retry_after_seconds
    params: dict = {
        "message": message_text,
        **recipient_params(recipient),
    }
    if text_styles:
        params["textStyle"] = text_styles
    connection = http.client.HTTPConnection("localhost", 8080, timeout=10)
    body = json.dumps({
        "jsonrpc": "2.0",
        "method": "send",
        "params": params,
        "id": request_id,
    })
    headers = {"Content-Type": "application/json"}
    connection.request("POST", "/api/v1/rpc", body, headers)
    response = connection.getresponse()
    response_data = response.read()
    connection.close()

    if response.status != 200:
        log(f"Warning: signal-cli send returned status {response.status}")
        return "error"

    result = json.loads(response_data)
    if "error" in result:
        log(f"Warning: signal-cli send failed: {result['error']}")
        rate_limit_info = _extract_rate_limit_info(result["error"])
        if rate_limit_info is not None:
            _rate_limit_token, _rate_limit_retry_after_seconds = rate_limit_info
            log(f"Rate limit detected, token stored, retryAfterSeconds={_rate_limit_retry_after_seconds}")
            return "rate_limited"
        return "error"

    timestamp = result.get("result", {}).get("timestamp")
    if not isinstance(timestamp, int):
        # The message was sent, so the send is still a success; only a reaction
        # to it cannot be matched to an approval.
        log("Warning: signal-cli send returned no timestamp")
        return "ok"
    return timestamp


def send_signal_message_with_attachment(
    recipient: str,
    message_text: str,
    request_id: int,
    attachment_paths: list[str],
) -> str:
    """Send a message with file attachments via signal-cli JSON-RPC.

    Returns "ok", "rate_limited", or "error".
    """
    global _rate_limit_token, _rate_limit_retry_after_seconds
    params: dict = {
        "message": message_text,
        "attachment": attachment_paths,
        **recipient_params(recipient),
    }
    connection = http.client.HTTPConnection("localhost", 8080, timeout=10)
    body = json.dumps({
        "jsonrpc": "2.0",
        "method": "send",
        "params": params,
        "id": request_id,
    })
    headers = {"Content-Type": "application/json"}
    connection.request("POST", "/api/v1/rpc", body, headers)
    response = connection.getresponse()
    response_data = response.read()
    connection.close()

    if response.status != 200:
        log(f"Warning: signal-cli send returned status {response.status}")
        return "error"

    result = json.loads(response_data)
    if "error" in result:
        log(f"Warning: signal-cli send failed: {result['error']}")
        rate_limit_info = _extract_rate_limit_info(result["error"])
        if rate_limit_info is not None:
            _rate_limit_token, _rate_limit_retry_after_seconds = rate_limit_info
            log(f"Rate limit detected, token stored, retryAfterSeconds={_rate_limit_retry_after_seconds}")
            return "rate_limited"
        return "error"

    return "ok"


def send_typing(recipient: str, request_id: int, stop: bool = False) -> str:
    """Start or stop a typing indicator via signal-cli JSON-RPC.

    Returns "ok" or "error". Typing is best-effort, so a rate-limit failure is
    reported as a plain error rather than entering the captcha challenge flow.
    """
    params: dict = {
        **recipient_params(recipient),
        "stop": stop,
    }
    # The HTTP server is single-threaded, so a slow typing call blocks /send;
    # signal-cli should answer immediately, so a short timeout limits the damage.
    connection = http.client.HTTPConnection("localhost", 8080, timeout=3)
    body = json.dumps({
        "jsonrpc": "2.0",
        "method": "sendTyping",
        "params": params,
        "id": request_id,
    })
    headers = {"Content-Type": "application/json"}
    connection.request("POST", "/api/v1/rpc", body, headers)
    response = connection.getresponse()
    response_data = response.read()
    connection.close()

    if response.status != 200:
        log(f"Warning: signal-cli sendTyping returned status {response.status}")
        return "error"

    result = json.loads(response_data)
    if "error" in result:
        # The raw error can carry recipient identifiers and a captcha token, so
        # only the code is safe to log.
        log(f"Warning: signal-cli sendTyping failed with code {result['error'].get('code')}")
        return "error"

    return "ok"


def make_send_handler(
    request_counter: RequestCounter,
    password: str,
) -> type[http.server.BaseHTTPRequestHandler]:
    """Return a request handler class closed over the given state."""

    class SendHandler(http.server.BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            if not check_auth(self.headers.get("Authorization"), password):
                self.send_error_response(401, "Unauthorized")
                return

            if self.path == "/send":
                self._handle_send()
            elif self.path == "/typing":
                self._handle_typing()
            elif self.path == "/challenge":
                self._handle_challenge()
            else:
                self.send_error_response(404, "Not found")

        def _handle_send(self) -> None:
            content_length = int(self.headers.get("Content-Length", 0))
            raw_body = self.rfile.read(content_length)

            try:
                body = json.loads(raw_body)
            except json.JSONDecodeError as error:
                self.send_error_response(400, f"Invalid JSON: {error}")
                return

            recipient = body.get("recipient")
            message_text = body.get("message", "")

            if not isinstance(recipient, str) or not recipient:
                self.send_error_response(400, "Missing or invalid recipient")
                return

            attachment_b64 = body.get("attachment")
            attachment_filename = body.get("attachmentFilename", "attachment.bin")

            if attachment_b64 is not None and not isinstance(attachment_b64, str):
                self.send_error_response(400, "attachment must be a base64-encoded string")
                return

            if not isinstance(attachment_filename, str):
                self.send_error_response(400, "attachmentFilename must be a string")
                return

            if not isinstance(body.get("plainText", False), bool):
                self.send_error_response(400, "plainText must be a boolean")
                return

            # The key is checked for presence and not for a value, because an
            # explicit null is a value of the wrong type like any other.
            approval_secret = body.get("approvalSecret")
            if "approvalSecret" in body and not isinstance(approval_secret, str):
                self.send_error_response(400, "approvalSecret must be a string")
                return

            try:
                if attachment_b64 is not None:
                    try:
                        attachment_bytes = base64.b64decode(attachment_b64, validate=True)
                    except ValueError as error:
                        self.send_error_response(400, f"Invalid base64 attachment: {error}")
                        return
                    safe_filename = os.path.basename(attachment_filename) or "attachment.bin"
                    temp_dir = tempfile.mkdtemp()
                    temp_path = os.path.join(temp_dir, safe_filename)
                    with open(temp_path, "wb") as temp_file:
                        temp_file.write(attachment_bytes)
                    try:
                        send_result = send_signal_message_with_attachment(
                            recipient, message_text, request_counter.next(), [temp_path]
                        )
                    finally:
                        try:
                            shutil.rmtree(temp_dir)
                        except OSError as error:
                            log(f"Warning: failed to delete temp directory {temp_dir}: {error}")
                else:
                    # Agent replies are written in Markdown and Signal shows plain
                    # text, so they are converted by default. A message that must
                    # arrive exactly as sent (one that shows values an agent was
                    # given, for example) asks with "plainText": true to skip the
                    # conversion, which would drop its markup characters and
                    # could restyle its content.
                    if body.get("plainText"):
                        send_result = send_signal_message(recipient, message_text, request_counter.next())
                    else:
                        plain_text, text_styles = convert_markdown(message_text)
                        send_result = send_signal_message(recipient, plain_text, request_counter.next(), text_styles)
                    if isinstance(send_result, int):
                        # The owner approves by reacting to the approval message,
                        # and signal-cli names a message by the timestamp of its
                        # send, so that is what the reaction refers to.
                        if approval_secret is not None:
                            remember_approval_message(send_result, recipient, approval_secret)
                        send_result = "ok"
            except (OSError, RuntimeError, json.JSONDecodeError) as error:
                log(f"Error in /send handler: {error}")
                self.send_error_response(500, str(error))
                return

            if send_result == "rate_limited":
                self.send_response(429)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({
                    "error": "rate_limited",
                    "retryAfterSeconds": _rate_limit_retry_after_seconds,
                }).encode())
                return

            if send_result == "error":
                self.send_error_response(502, "signal-cli failed to send message")
                return

            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"ok": True}).encode())

        def _handle_typing(self) -> None:
            content_length = int(self.headers.get("Content-Length", 0))
            raw_body = self.rfile.read(content_length)

            try:
                body = json.loads(raw_body)
            except json.JSONDecodeError as error:
                self.send_error_response(400, f"Invalid JSON: {error}")
                return

            if not isinstance(body, dict):
                self.send_error_response(400, "Request body must be a JSON object")
                return

            recipient = body.get("recipient")
            if not isinstance(recipient, str) or not recipient:
                self.send_error_response(400, "Missing or invalid recipient")
                return

            stop = body.get("stop", False)
            if not isinstance(stop, bool):
                self.send_error_response(400, "stop must be a boolean")
                return

            try:
                send_result = send_typing(recipient, request_counter.next(), stop)
            except (OSError, RuntimeError, json.JSONDecodeError) as error:
                log(f"Error in /typing handler: {error}")
                self.send_error_response(500, str(error))
                return

            if send_result == "error":
                self.send_error_response(502, "signal-cli failed to send typing indicator")
                return

            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"ok": True}).encode())

        def _handle_challenge(self) -> None:
            global _rate_limit_token
            content_length = int(self.headers.get("Content-Length", 0))
            raw_body = self.rfile.read(content_length)

            try:
                body = json.loads(raw_body)
            except json.JSONDecodeError as error:
                self.send_error_response(400, f"Invalid JSON: {error}")
                return

            if not isinstance(body, dict):
                self.send_error_response(400, "Request body must be a JSON object")
                return

            if _rate_limit_token is None:
                self.send_error_response(400, "No pending rate limit challenge")
                return

            captcha = body.get("captcha")
            if not isinstance(captcha, str) or not captcha:
                self.send_error_response(400, "Missing or invalid captcha")
                return

            log(f"Submitting rate limit challenge, token={_rate_limit_token!r}, captcha length={len(captcha)}")
            try:
                connection = http.client.HTTPConnection("localhost", 8080, timeout=10)
                rpc_body = json.dumps({
                    "jsonrpc": "2.0",
                    "method": "submitRateLimitChallenge",
                    "params": {
                        "challenge": _rate_limit_token,
                        "captcha": captcha,
                    },
                    "id": request_counter.next(),
                })
                headers = {"Content-Type": "application/json"}
                connection.request("POST", "/api/v1/rpc", rpc_body, headers)
                response = connection.getresponse()
                response_data = response.read()
                connection.close()

                if response.status != 200:
                    log(f"Warning: signal-cli submitRateLimitChallenge returned status {response.status}")
                    self.send_error_response(502, f"signal-cli returned status {response.status}")
                    return

                result = json.loads(response_data)
            except (OSError, RuntimeError, json.JSONDecodeError) as error:
                log(f"Error in /challenge handler: {error}")
                self.send_error_response(500, str(error))
                return

            if "error" in result:
                error = result["error"]
                if isinstance(error, dict):
                    message = error.get("message", str(error))
                else:
                    message = str(error)
                log(f"Warning: signal-cli submitRateLimitChallenge failed: {message}")
                self.send_error_response(502, message)
                return

            _rate_limit_token = None
            log("Rate limit challenge submitted successfully, token cleared")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"ok": True}).encode())

        def send_error_response(self, status: int, message: str) -> None:
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"error": message}).encode())

        def log_message(self, format: str, *args: object) -> None:
            log(f"HTTP {self.address_string()} - {format % args}")

    return SendHandler


def start_http_server(
    request_counter: RequestCounter,
    password: str,
) -> None:
    """Start the HTTP server on port 8081 in a background daemon thread."""
    handler_class = make_send_handler(request_counter, password)
    server = http.server.HTTPServer(("0.0.0.0", 8081), handler_class)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    log("HTTP server listening on 0.0.0.0:8081")


def parse_sse_event(lines: list[str]) -> dict | None:
    """Parse SSE event lines into a dictionary."""
    event_type = None
    data = None

    for line in lines:
        if line.startswith("event:"):
            event_type = line[6:].strip()
        elif line.startswith("data:"):
            data = line[5:].strip()

    if event_type == "receive" and data:
        try:
            return json.loads(data)
        except json.JSONDecodeError:
            return None
    return None


# Signal puts one U+FFFC in the message text at each mention and lists the
# mentions separately with offsets into the original text.
_MENTION_PLACEHOLDER = "\ufffc"
_WHITESPACE_PATTERN = re.compile(r"\s+")
_QUOTE_PREVIEW_LENGTH = 300


def first_present(values: list[object]) -> str | None:
    """Return the first non-empty string in values, or None."""
    for value in values:
        if isinstance(value, str) and value:
            return value
    return None


def mention_label(mention: dict, account: str) -> str:
    """Return the label that replaces a mention placeholder."""
    if account and account in (mention.get("number"), mention.get("uuid")):
        return "you"
    return first_present([mention.get("name"), mention.get("number"), mention.get("uuid")]) or ""


def replace_mentions(message_text: str, mentions: list[dict], account: str) -> str:
    """Replace each U+FFFC placeholder with the corresponding mention's label.

    Markdown conversion inserts characters and shifts the mention offsets, so the
    mentions are matched to placeholders in start order rather than by offset.
    """
    for mention in sorted(mentions, key=lambda mention: mention.get("start", 0)):
        label = mention_label(mention, account)
        message_text = message_text.replace(_MENTION_PLACEHOLDER, f"@{label}", 1)
    return message_text


def quote_author_label(quote: dict, account: str) -> str:
    """Return the display label for the author of a quoted message."""
    author_fields = [quote.get("author"), quote.get("authorNumber"), quote.get("authorUuid")]
    if account and account in author_fields:
        return "you"
    return first_present(author_fields) or "unknown"


def format_quote_line(quote: dict, account: str) -> str | None:
    """Return the one-line quote summary, or None when the quote has no text."""
    quote_text = quote.get("text")
    if not isinstance(quote_text, str):
        return None
    flattened_text = _WHITESPACE_PATTERN.sub(" ", quote_text).strip()
    if not flattened_text:
        return None
    if len(flattened_text) > _QUOTE_PREVIEW_LENGTH:
        flattened_text = flattened_text[:_QUOTE_PREVIEW_LENGTH] + "…"
    return f'[In reply to {quote_author_label(quote, account)}: "{flattened_text}"]'


def message_addresses_bot(data_message: dict, account: str) -> bool:
    """Return True when a mention or the quoted author is the bot's own account."""
    if not account:
        return False
    mentions = data_message.get("mentions", [])
    if isinstance(mentions, list) and any(
        isinstance(mention, dict)
        and account in (mention.get("number"), mention.get("uuid"))
        for mention in mentions
    ):
        return True
    quote = data_message.get("quote")
    if isinstance(quote, dict) and account in (
        quote.get("authorNumber"),
        quote.get("authorUuid"),
        quote.get("author"),
    ):
        return True
    return False


def process_signal_event(
    event_data: dict,
    request_counter: RequestCounter,
) -> None:
    """Process a Signal receive event and handle the message."""
    envelope = event_data.get("envelope", {})
    # The top-level account is the bot's own number, used to spot mentions and
    # replies that address it.
    account = event_data.get("account")
    if not isinstance(account, str):
        account = ""
    log(f"Processing event: envelope keys={list(envelope.keys())}")

    source_number = envelope.get("sourceNumber")
    source_uuid = envelope.get("sourceUuid")
    source_name = envelope.get("sourceName")
    data_message = envelope.get("dataMessage")

    if not data_message:
        log(f"No dataMessage in envelope, skipping (sourceNumber={source_number}, sourceUuid={source_uuid})")
        return

    # A reaction carries no text, and before this it was dropped below with the
    # other text-less messages. It is handled on its own and never forwarded.
    if handle_approval_reaction(event_data, data_message, source_number, source_uuid, request_counter):
        return

    message_text: str | None = data_message.get("message")
    log(f"dataMessage keys={list(data_message.keys())}, message length={len(message_text) if message_text else 0}")

    if message_text:
        text_styles: list[dict] = data_message.get("textStyles", [])
        if text_styles:
            message_text = convert_signal_to_markdown(message_text, text_styles)
            log(f"Converted Signal formatting to Markdown, message length={len(message_text)}")
        mentions = data_message.get("mentions", [])
        if isinstance(mentions, list) and mentions:
            message_text = replace_mentions(message_text, mentions, account)

    # An attachment-only reply gets no quote line, so the quote never becomes the
    # whole message. This used to protect attachments from steering; the queue now
    # never steers a message with attachments, so that reason no longer applies. A
    # quote line would also hide a leading command from the queue's command match,
    # which works on the trimmed text.
    quote = data_message.get("quote")
    if (
        isinstance(quote, dict)
        and message_text
        and not message_text.lstrip().startswith("/")
    ):
        quote_line = format_quote_line(quote, account)
        if quote_line is not None:
            message_text = f"{quote_line}\n{message_text}"

    addressed_to_bot = message_addresses_bot(data_message, account)

    # Map of MIME type prefixes/exact types to file extensions for deriving filenames
    # when signal-cli does not provide one.
    mime_to_extension: dict[str, str] = {
        "image/jpeg": ".jpg",
        "image/png": ".png",
        "image/gif": ".gif",
        "image/webp": ".webp",
        "application/pdf": ".pdf",
    }

    # Collect all attachments (including audio) to forward via the 'files' field.
    # Audio is no longer handled separately; it follows the same path as any other file.
    attachments = data_message.get("attachments", [])
    log(f"Attachments field in dataMessage: {attachments!r}")
    file_attachments: list[dict] = []
    if isinstance(attachments, list):
        log(f"Processing {len(attachments)} attachment(s)")
        for index, attachment in enumerate(attachments):
            if not isinstance(attachment, dict):
                log(f"Attachment {index}: skipping, not a dict: {attachment!r}")
                continue
            content_type = attachment.get("contentType", "")
            if not isinstance(content_type, str):
                log(f"Attachment {index}: skipping, contentType is not a string: {content_type!r}")
                continue
            attachment_id = attachment.get("id")
            if not isinstance(attachment_id, str):
                log(f"Attachment {index}: skipping, id is not a string: {attachment_id!r}")
                continue
            file_path = f"/root/.local/share/signal-cli/attachments/{attachment_id}"
            if not os.path.isfile(file_path):
                log(f"Attachment {index}: file not found at {file_path}, skipping")
                continue
            # Derive a filename: use the one signal-cli provides when available.
            # For audio, derive the extension from the MIME type (e.g. audio/aac -> voice-note.aac).
            # For other types, fall back to <id>.<extension> based on the content type.
            original_filename: str | None = attachment.get("filename")
            if not isinstance(original_filename, str) or not original_filename:
                if content_type.startswith("audio/"):
                    base_type = content_type.split(";")[0].strip()
                    extension = base_type.split("/")[1] if "/" in base_type else "bin"
                    original_filename = f"voice-note.{extension}"
                else:
                    extension = mime_to_extension.get(content_type, "")
                    original_filename = f"{attachment_id}{extension}"
            file_size = os.path.getsize(file_path)
            log(f"Attachment {index}: reading {file_path} ({file_size} bytes), content_type={content_type!r}, filename={original_filename!r}")
            try:
                with open(file_path, "rb") as attachment_file:
                    file_data_b64 = base64.b64encode(attachment_file.read()).decode("ascii")
            except OSError as error:
                log(f"Attachment {index}: error reading {file_path}: {error}")
                continue
            file_attachments.append({
                "data": file_data_b64,
                "filename": original_filename,
                "mimeType": content_type,
            })
            log(f"Attachment {index}: base64-encoded {file_size} bytes for forwarding")

    if not message_text and not file_attachments:
        log(f"No message text or file attachments, skipping (sourceNumber={source_number}, sourceUuid={source_uuid})")
        return

    # A participant is identified by their phone number when signal-cli provides
    # one, falling back to their UUID. Group messages are routed by group ID so
    # the whole group is treated as a single sender.
    sender_id = source_number if isinstance(source_number, str) and source_number else source_uuid
    group_info = data_message.get("groupInfo")
    participant: dict | None = None
    sender_label: str | None = None
    if isinstance(group_info, dict):
        sender = group_info.get("groupId")
        participant = {
            "id": sender_id,
            "name": source_name if isinstance(source_name, str) and source_name else sender_id,
        }
        group_name = group_info.get("groupName")
        if isinstance(group_name, str) and group_name:
            sender_label = group_name
    else:
        sender = sender_id
        if isinstance(source_name, str) and source_name:
            sender_label = source_name

    log(f"Received message from {sender} (sender_id={sender_id}), message length={len(message_text) if message_text else 0}, file_attachments={len(file_attachments)}, addressedToBot={addressed_to_bot}")

    # The bridge does not reply directly on Signal. The agent uses the
    # send_signal_message tool to send replies, which hits our /send endpoint.
    try:
        agent_response = send_agent_request(
            message_text,
            sender,
            file_attachments if file_attachments else None,
            participant,
            sender_label,
            addressed_to_bot,
        )
        log(f"Agent response length={len(agent_response)}")
    except (OSError, RuntimeError, json.JSONDecodeError, KeyError, TypeError) as error:
        log(f"Error processing message: {error}")


def listen_to_sse_stream(
    request_counter: RequestCounter,
) -> None:
    """Connect to signal-cli SSE stream and process incoming messages."""
    log("Connecting to signal-cli event stream...")
    connection = http.client.HTTPConnection("localhost", 8080, timeout=None)
    connection.request("GET", "/api/v1/events")
    response = connection.getresponse()

    if response.status != 200:
        raise RuntimeError(f"Failed to connect to event stream: status {response.status}")

    log("Connected to event stream, listening for messages...")
    event_lines = []

    while True:
        line = response.readline()
        if not line:
            raise RuntimeError("SSE stream closed unexpectedly")

        line = line.decode("utf-8").rstrip("\n\r")

        if line == "":
            if event_lines:
                event_data = parse_sse_event(event_lines)
                if event_data:
                    process_signal_event(event_data, request_counter)
                event_lines = []
        else:
            event_lines.append(line)


def main() -> None:
    """Main entry point for the signal bridge."""
    global _password
    log("Starting signal bridge...")

    config = load_config()

    password = config.get("password")
    if not isinstance(password, str) or not password:
        log("Error: 'password' is missing from config.toml")
        sys.exit(1)
    _password = password

    signal_config = config.get("signal", {})
    if not isinstance(signal_config, dict):
        log("Error: [signal] section must be a table in config.toml")
        sys.exit(1)
    account = signal_config.get("account")

    if not isinstance(account, str) or not account:
        log("Error: account must be a non-empty string in [signal] section")
        sys.exit(1)

    log(f"Account: {account}")

    signal_cli_process = start_signal_cli(account)
    request_counter = RequestCounter()

    try:
        wait_for_signal_cli_ready()
        start_http_server(request_counter, password)
        listen_to_sse_stream(request_counter)
    except KeyboardInterrupt:
        log("Received interrupt, shutting down...")
    except Exception as error:
        log(f"Fatal error: {error}")
        raise
    finally:
        log("Terminating signal-cli...")
        signal_cli_process.terminate()
        try:
            signal_cli_process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            log("signal-cli did not terminate, killing...")
            signal_cli_process.kill()


if __name__ == "__main__":
    main()
