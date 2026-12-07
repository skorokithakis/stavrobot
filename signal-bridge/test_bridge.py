"""Tests for the Signal bridge's message parsing and recipient classification."""

import base64
import io
import json
import os
import sys
import types
import unittest
from unittest.mock import MagicMock, mock_open, patch

# Allow importing from the signal-bridge directory without installing.
sys.path.insert(0, os.path.dirname(__file__))

# Stub out mistune only if it isn't installed, so real-mistune tests aren't affected.
try:
    import mistune  # noqa: F401
except ImportError:
    sys.modules["mistune"] = types.ModuleType("mistune")

import bridge  # noqa: E402

PHONE_NUMBER = "+15551234567"
UUID = "123e4567-e89b-12d3-a456-426614174000"
GROUP_ID = "group.abc123+/="
BOT_ACCOUNT = "+15550000001"
BOT_UUID = "00000000-0000-0000-0000-000000000001"
OTHER_PHONE_NUMBER = "+15550000002"
OTHER_UUID = "00000000-0000-0000-0000-000000000002"


class FakeResponse:
    """Minimal stand-in for an http.client response."""

    def __init__(self, status: int = 200, body: bytes = b'{"result": {"timestamp": 1700000000000}}') -> None:
        """Store the canned status and body."""
        self.status = status
        self._body = body

    def read(self) -> bytes:
        """Return the canned body."""
        return self._body


class FakeHTTPConnection:
    """Records requests instead of opening a socket."""

    instances: list["FakeHTTPConnection"] = []

    def __init__(self, host: str, port: int, timeout: int | None = None) -> None:
        """Record the target of the connection."""
        self.host = host
        self.port = port
        self.timeout = timeout
        self.requests: list[dict] = []
        FakeHTTPConnection.instances.append(self)

    def request(self, method: str, path: str, body: str | None = None, headers: dict | None = None) -> None:
        """Record the outgoing request."""
        self.requests.append({"method": method, "path": path, "body": body, "headers": headers})

    def getresponse(self) -> FakeResponse:
        """Return a canned successful response."""
        return FakeResponse()

    def close(self) -> None:
        """No-op close."""


class ProcessSignalEventTests(unittest.TestCase):
    """process_signal_event decides the sender, participant, and label."""

    def test_direct_message_uses_the_source_number_and_has_no_participant(self) -> None:
        event = {
            "envelope": {
                "sourceNumber": PHONE_NUMBER,
                "sourceUuid": UUID,
                "sourceName": "Alice",
                "dataMessage": {"message": "hi"},
            }
        }
        with patch.object(bridge, "send_agent_request") as send:
            bridge.process_signal_event(event, bridge.RequestCounter())

        send.assert_called_once_with("hi", PHONE_NUMBER, None, None, "Alice", False)

    def test_sender_falls_back_to_the_uuid_when_source_number_is_missing_or_empty(self) -> None:
        cases = [
            (
                "missing",
                {"sourceUuid": UUID, "sourceName": "Alice", "dataMessage": {"message": "hi"}},
                "Alice",
            ),
            (
                "empty",
                {"sourceNumber": "", "sourceUuid": UUID, "dataMessage": {"message": "hi"}},
                None,
            ),
        ]
        for description, envelope, expected_label in cases:
            with self.subTest(description):
                with patch.object(bridge, "send_agent_request") as send:
                    bridge.process_signal_event({"envelope": envelope}, bridge.RequestCounter())

                # A direct message carries no participant, and the label is the
                # profile name when there is one.
                send.assert_called_once_with("hi", UUID, None, None, expected_label, False)

    def test_group_message_is_routed_by_group_id_with_participant_and_label(self) -> None:
        event = {
            "envelope": {
                "sourceNumber": PHONE_NUMBER,
                "sourceUuid": UUID,
                "sourceName": "Alice",
                "dataMessage": {
                    "message": "hello group",
                    "groupInfo": {"groupId": GROUP_ID, "groupName": "The Group"},
                },
            }
        }
        with patch.object(bridge, "send_agent_request") as send:
            bridge.process_signal_event(event, bridge.RequestCounter())

        send.assert_called_once_with(
            "hello group",
            GROUP_ID,
            None,
            {"id": PHONE_NUMBER, "name": "Alice"},
            "The Group",
            False,
        )

    def test_group_message_falls_back_to_uuid_for_the_participant(self) -> None:
        event = {
            "envelope": {
                "sourceUuid": UUID,
                "dataMessage": {
                    "message": "hello group",
                    "groupInfo": {"groupId": GROUP_ID},
                },
            }
        }
        with patch.object(bridge, "send_agent_request") as send:
            bridge.process_signal_event(event, bridge.RequestCounter())

        # No sourceName, so the participant name falls back to their id, and the
        # group has no name to use as a label.
        send.assert_called_once_with(
            "hello group",
            GROUP_ID,
            None,
            {"id": UUID, "name": UUID},
            None,
            False,
        )

    def test_group_message_mentioning_the_bot_addresses_the_bot(self) -> None:
        event = {
            "account": BOT_ACCOUNT,
            "envelope": {
                "sourceNumber": PHONE_NUMBER,
                "sourceUuid": UUID,
                "sourceName": "Alice",
                "dataMessage": {
                    "message": "\ufffc hello",
                    "mentions": [
                        {
                            "name": BOT_ACCOUNT,
                            "number": BOT_ACCOUNT,
                            "uuid": BOT_UUID,
                            "start": 0,
                            "length": 1,
                        }
                    ],
                    "groupInfo": {"groupId": GROUP_ID, "groupName": "The Group"},
                },
            },
        }
        with patch.object(bridge, "send_agent_request") as send:
            bridge.process_signal_event(event, bridge.RequestCounter())

        send.assert_called_once_with(
            "@you hello",
            GROUP_ID,
            None,
            {"id": PHONE_NUMBER, "name": "Alice"},
            "The Group",
            True,
        )

    def test_reply_to_the_bot_addresses_the_bot_and_prepends_the_quote(self) -> None:
        event = {
            "account": BOT_ACCOUNT,
            "envelope": {
                "sourceNumber": PHONE_NUMBER,
                "sourceUuid": UUID,
                "sourceName": "Alice",
                "dataMessage": {
                    "message": "thanks",
                    "quote": {
                        "id": 1,
                        "author": BOT_ACCOUNT,
                        "authorNumber": BOT_ACCOUNT,
                        "authorUuid": BOT_UUID,
                        "text": "hello there",
                        "attachments": [],
                    },
                },
            },
        }
        with patch.object(bridge, "send_agent_request") as send:
            bridge.process_signal_event(event, bridge.RequestCounter())

        send.assert_called_once_with(
            '[In reply to you: "hello there"]\nthanks',
            PHONE_NUMBER,
            None,
            None,
            "Alice",
            True,
        )

    def test_reply_to_another_person_mentioning_the_bot_addresses_the_bot(self) -> None:
        event = {
            "account": BOT_ACCOUNT,
            "envelope": {
                "sourceNumber": PHONE_NUMBER,
                "sourceName": "Alice",
                "dataMessage": {
                    "message": "\ufffc can you help",
                    "mentions": [
                        {
                            "name": BOT_ACCOUNT,
                            "number": BOT_ACCOUNT,
                            "uuid": BOT_UUID,
                            "start": 0,
                            "length": 1,
                        }
                    ],
                    "quote": {
                        "id": 2,
                        "author": OTHER_PHONE_NUMBER,
                        "authorNumber": OTHER_PHONE_NUMBER,
                        "authorUuid": OTHER_UUID,
                        "text": "some text",
                        "attachments": [],
                    },
                },
            },
        }
        with patch.object(bridge, "send_agent_request") as send:
            bridge.process_signal_event(event, bridge.RequestCounter())

        send.assert_called_once_with(
            '[In reply to +15550000002: "some text"]\n@you can you help',
            PHONE_NUMBER,
            None,
            None,
            "Alice",
            True,
        )

    def test_command_reply_does_not_get_a_quote_line(self) -> None:
        event = {
            "account": BOT_ACCOUNT,
            "envelope": {
                "sourceNumber": PHONE_NUMBER,
                "sourceName": "Alice",
                "dataMessage": {
                    "message": "/stop",
                    "quote": {
                        "id": 1,
                        "author": BOT_ACCOUNT,
                        "authorNumber": BOT_ACCOUNT,
                        "authorUuid": BOT_UUID,
                        "text": "hello there",
                        "attachments": [],
                    },
                },
            },
        }
        with patch.object(bridge, "send_agent_request") as send:
            bridge.process_signal_event(event, bridge.RequestCounter())

        send.assert_called_once_with("/stop", PHONE_NUMBER, None, None, "Alice", True)

    def test_attachment_only_reply_does_not_get_a_quote_line(self) -> None:
        event = {
            "account": BOT_ACCOUNT,
            "envelope": {
                "sourceNumber": PHONE_NUMBER,
                "sourceName": "Alice",
                "dataMessage": {
                    "attachments": [
                        {"id": "0000", "contentType": "image/png", "filename": "photo.png"}
                    ],
                    "quote": {
                        "id": 1,
                        "author": BOT_ACCOUNT,
                        "authorNumber": BOT_ACCOUNT,
                        "authorUuid": BOT_UUID,
                        "text": "hello there",
                        "attachments": [],
                    },
                },
            },
        }
        with patch.object(bridge.os.path, "isfile", return_value=True):
            with patch.object(bridge.os.path, "getsize", return_value=4):
                with patch("builtins.open", mock_open(read_data=b"data")):
                    with patch.object(bridge, "send_agent_request") as send:
                        bridge.process_signal_event(event, bridge.RequestCounter())

        send.assert_called_once_with(
            None,
            PHONE_NUMBER,
            [{
                "data": base64.b64encode(b"data").decode("ascii"),
                "filename": "photo.png",
                "mimeType": "image/png",
            }],
            None,
            "Alice",
            True,
        )

    def test_mentions_are_replaced_in_start_order_with_fallback_labels(self) -> None:
        event = {
            "account": BOT_ACCOUNT,
            "envelope": {
                "sourceNumber": PHONE_NUMBER,
                "dataMessage": {
                    "message": "\ufffc hi \ufffc",
                    # Deliberately out of order, as the sort by start must decide
                    # which placeholder belongs to which mention.
                    "mentions": [
                        {
                            "number": OTHER_PHONE_NUMBER,
                            "uuid": OTHER_UUID,
                            "start": 7,
                            "length": 1,
                        },
                        {"name": "Alice", "start": 0, "length": 1},
                    ],
                },
            },
        }
        with patch.object(bridge, "send_agent_request") as send:
            bridge.process_signal_event(event, bridge.RequestCounter())

        send.assert_called_once_with(
            "@Alice hi @+15550000002",
            PHONE_NUMBER,
            None,
            None,
            None,
            False,
        )

    def test_message_text_and_agent_response_are_not_logged(self) -> None:
        event = {
            "account": BOT_ACCOUNT,
            "envelope": {
                "sourceNumber": PHONE_NUMBER,
                "sourceName": "Alice",
                "dataMessage": {"message": "unique incoming text"},
            },
        }
        with patch.object(bridge, "send_agent_request", return_value="unique agent response"):
            with patch.object(bridge, "log") as log:
                bridge.process_signal_event(event, bridge.RequestCounter())

        logged_lines = [str(call.args[0]) for call in log.call_args_list]
        self.assertFalse(any("unique incoming text" in line for line in logged_lines))
        self.assertFalse(any("unique agent response" in line for line in logged_lines))


class ApprovalReactionTests(unittest.TestCase):
    """A reaction approves a request only when every check on it holds."""

    # The timestamp signal-cli reported for the approval message.
    SENT_TIMESTAMP = 1700000000000
    SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

    class AppConnection(FakeHTTPConnection):
        """Answers the app with a chosen status and signal-cli with success."""

        app_status = 200

        def getresponse(self) -> FakeResponse:
            if self.host == "app":
                return FakeResponse(status=self.app_status, body=b'{"approved": true}')
            return FakeResponse(body=b'{"result": {}}')

    def setUp(self) -> None:
        """Forget every approval message of an earlier test, then note one."""
        bridge._approval_messages.clear()
        bridge.remember_approval_message(self.SENT_TIMESTAMP, PHONE_NUMBER, self.SECRET)

    def react(self, app_status: int = 200, **overrides: object) -> tuple[bool, list[FakeHTTPConnection]]:
        """Deliver the owner's reaction with the given overrides, and return whether it was a reaction and the connections made."""
        data_message: dict = {
            "reaction": {
                "emoji": "👍",
                "targetAuthorNumber": BOT_ACCOUNT,
                "targetAuthorUuid": BOT_UUID,
                "targetSentTimestamp": self.SENT_TIMESTAMP,
                "isRemove": False,
            },
        }
        data_message.update(overrides.pop("data_message", {}))
        reaction = {**data_message["reaction"], **overrides.pop("reaction", {})}
        data_message["reaction"] = reaction
        event = {
            "account": BOT_ACCOUNT,
            "envelope": {
                "sourceNumber": PHONE_NUMBER,
                "sourceUuid": UUID,
                "dataMessage": data_message,
            },
        }
        for key in ("sourceNumber", "sourceUuid"):
            if key in overrides:
                event["envelope"][key] = overrides.pop(key)
        self.assertEqual(overrides, {}, "unknown override")
        connection_class = type("Connection", (self.AppConnection,), {"app_status": app_status})
        FakeHTTPConnection.instances = []
        with patch.object(bridge, "send_agent_request") as send, patch("http.client.HTTPConnection", connection_class):
            handled = bridge.handle_approval_reaction(event, data_message, event["envelope"]["sourceNumber"], event["envelope"]["sourceUuid"], bridge.RequestCounter())
        # A reaction never reaches the agent, whatever it did.
        send.assert_not_called()
        return handled, FakeHTTPConnection.instances

    def app_requests(self, instances: list[FakeHTTPConnection]) -> list[dict]:
        """Return the requests made to the app."""
        return [request for connection in instances if connection.host == "app" for request in connection.requests]

    def reaction_params(self, instances: list[FakeHTTPConnection]) -> dict | None:
        """Return the params of the one sendReaction call, or None when there was none."""
        payloads = [json.loads(request["body"]) for connection in instances if connection.host == "localhost" for request in connection.requests]
        return payloads[0]["params"] if payloads else None

    def assert_not_approved(self, instances: list[FakeHTTPConnection]) -> None:
        """Check that nothing was posted to the app and the entry is kept for another try."""
        self.assertEqual(self.app_requests(instances), [])
        self.assertIn(self.SENT_TIMESTAMP, bridge._approval_messages)
        self.assertIsNone(self.reaction_params(instances))

    def test_reaction_in_a_group_is_ignored(self) -> None:
        handled, instances = self.react(data_message={"groupInfo": {"groupId": GROUP_ID}})
        self.assertTrue(handled)
        self.assert_not_approved(instances)

    def test_reaction_from_another_sender_is_ignored(self) -> None:
        # The reaction targets the approval message, so only the sender is wrong.
        for overrides in [{"sourceNumber": OTHER_PHONE_NUMBER, "sourceUuid": OTHER_UUID}, {"sourceNumber": None, "sourceUuid": OTHER_UUID}, {"sourceNumber": "", "sourceUuid": None}]:
            with self.subTest(overrides):
                handled, instances = self.react(**overrides)
                self.assertTrue(handled)
                self.assert_not_approved(instances)

    def test_reaction_to_another_message_is_ignored(self) -> None:
        handled, instances = self.react(reaction={"targetSentTimestamp": self.SENT_TIMESTAMP + 1})
        self.assertTrue(handled)
        self.assert_not_approved(instances)

    def test_reaction_to_someone_elses_message_is_ignored(self) -> None:
        handled, instances = self.react(reaction={"targetAuthorNumber": OTHER_PHONE_NUMBER, "targetAuthorUuid": OTHER_UUID})
        self.assertTrue(handled)
        self.assert_not_approved(instances)

    def test_removed_reaction_is_ignored(self) -> None:
        handled, instances = self.react(reaction={"isRemove": True})
        self.assertTrue(handled)
        self.assert_not_approved(instances)

    def test_reaction_with_an_unknown_emoji_is_ignored(self) -> None:
        for emoji in ["👎", "", "\N{THUMBS UP SIGN}\N{COMBINING ENCLOSING KEYCAP}", "\N{THUMBS UP SIGN}x"]:
            with self.subTest(emoji):
                handled, instances = self.react(reaction={"emoji": emoji})
                self.assertTrue(handled)
                self.assert_not_approved(instances)

    def test_message_without_a_reaction_is_not_one(self) -> None:
        event = {"account": BOT_ACCOUNT, "envelope": {"sourceNumber": PHONE_NUMBER, "sourceUuid": UUID, "dataMessage": {"message": "hi"}}}
        self.assertFalse(bridge.handle_approval_reaction(event, event["envelope"]["dataMessage"], PHONE_NUMBER, UUID, bridge.RequestCounter()))

    def test_reaction_from_the_owner_approves_with_the_secret_and_shows_it(self) -> None:
        # Each emoji maps to one duration, and a variation selector does not change that.
        cases = [
            ("👍", "once"),
            ("👍\ufe0f", "once"),
            ("🕐", "hour"),
            ("📅\ufe0f", "day"),
            ("\N{CLOCK FACE ONE OCLOCK}\N{VARIATION SELECTOR-16}", "hour"),
        ]
        for emoji, duration in cases:
            for recipient, sender in [(PHONE_NUMBER, {"sourceNumber": PHONE_NUMBER, "sourceUuid": UUID}), (UUID, {"sourceUuid": UUID, "sourceNumber": None})]:
                with self.subTest(emoji=emoji, recipient=recipient):
                    self.setUp()
                    bridge._approval_messages.clear()
                    bridge.remember_approval_message(self.SENT_TIMESTAMP, recipient, self.SECRET)
                    bridge._password = "pw"
                    handled, instances = self.react(reaction={"emoji": emoji}, **sender)
                    self.assertTrue(handled)
                    request = self.app_requests(instances)[0]
                self.assertEqual((request["method"], request["path"]), ("POST", "/api/approvals/approve"))
                self.assertEqual(json.loads(request["body"]), {"secret": self.SECRET, "duration": duration})
                self.assertEqual(request["headers"]["Content-Type"], "application/json")
                self.assertEqual(request["headers"]["Authorization"], f"Basic {base64.b64encode(b':pw').decode()}")

                # The bot marks the request message, addressed the way the owner was.
                self.assertEqual(self.reaction_params(instances), {"emoji": "✅", "targetAuthor": BOT_ACCOUNT, "targetTimestamp": self.SENT_TIMESTAMP, "recipient": [recipient]})
                self.assertNotIn(self.SENT_TIMESTAMP, bridge._approval_messages)

    def test_reaction_to_a_request_that_no_longer_waits_is_answered_with_a_cross(self) -> None:
        handled, instances = self.react(app_status=404)
        self.assertTrue(handled)
        self.assertEqual(len(self.app_requests(instances)), 1)
        self.assertEqual(self.reaction_params(instances)["emoji"], "❌")
        self.assertNotIn(self.SENT_TIMESTAMP, bridge._approval_messages)

    def test_reaction_is_kept_when_the_app_cannot_say_whether_it_approved(self) -> None:
        for status in [500, 401]:
            with self.subTest(status):
                self.setUp()
                handled, instances = self.react(app_status=status)
                self.assertTrue(handled)
                self.assertEqual(len(self.app_requests(instances)), 1)
                self.assertIn(self.SENT_TIMESTAMP, bridge._approval_messages)
                self.assertIsNone(self.reaction_params(instances))

    def test_reaction_that_also_carries_text_never_reaches_the_agent(self) -> None:
        event = {
            "account": BOT_ACCOUNT,
            "envelope": {
                "sourceNumber": PHONE_NUMBER,
                "sourceUuid": UUID,
                "sourceName": "Alice",
                "dataMessage": {
                    "message": "hi",
                    "reaction": {
                        "emoji": "👍",
                        "targetAuthorNumber": BOT_ACCOUNT,
                        "targetSentTimestamp": self.SENT_TIMESTAMP,
                        "isRemove": False,
                    },
                },
            },
        }
        bridge._password = "pw"
        with patch.object(bridge, "send_agent_request") as send, patch("http.client.HTTPConnection", self.AppConnection):
            FakeHTTPConnection.instances = []
            bridge.process_signal_event(event, bridge.RequestCounter())
        send.assert_not_called()
        self.assertEqual(self.reaction_params(FakeHTTPConnection.instances)["emoji"], "✅")

    def test_entry_evicted_while_the_app_answers_is_handled(self) -> None:
        class EvictingConnection(self.AppConnection):
            """A connection that fills the map with newer messages while the approve request is in flight."""

            def getresponse(self) -> FakeResponse:
                if self.host == "app":
                    for index in range(bridge._APPROVAL_MESSAGES_MAX + 10):
                        bridge.remember_approval_message(ApprovalReactionTests.SENT_TIMESTAMP + index + 1, OTHER_PHONE_NUMBER, "other")
                return super().getresponse()

        with patch("http.client.HTTPConnection", EvictingConnection):
            FakeHTTPConnection.instances = []
            event = {
                "account": BOT_ACCOUNT,
                "envelope": {
                    "sourceNumber": PHONE_NUMBER,
                    "sourceUuid": UUID,
                    "dataMessage": {"reaction": {"emoji": "👍", "targetAuthorNumber": BOT_ACCOUNT, "targetSentTimestamp": self.SENT_TIMESTAMP, "isRemove": False}},
                },
            }
            handled = bridge.handle_approval_reaction(event, event["envelope"]["dataMessage"], PHONE_NUMBER, UUID, bridge.RequestCounter())
        self.assertTrue(handled)
        self.assertEqual(len(self.app_requests(FakeHTTPConnection.instances)), 1)
        # The outcome is still shown, and removing the already-evicted entry raised nothing.
        self.assertEqual(self.reaction_params(FakeHTTPConnection.instances)["emoji"], "✅")
        self.assertNotIn(self.SENT_TIMESTAMP, bridge._approval_messages)

    def test_approval_messages_are_bounded(self) -> None:
        for index in range(bridge._APPROVAL_MESSAGES_MAX + 10):
            bridge.remember_approval_message(self.SENT_TIMESTAMP + index, PHONE_NUMBER, self.SECRET)
        self.assertEqual(len(bridge._approval_messages), bridge._APPROVAL_MESSAGES_MAX)
        self.assertNotIn(self.SENT_TIMESTAMP, bridge._approval_messages)
        self.assertIn(self.SENT_TIMESTAMP + bridge._APPROVAL_MESSAGES_MAX + 9, bridge._approval_messages)


class QuoteFormattingTests(unittest.TestCase):
    """format_quote_line flattens whitespace, names an unknown author, and truncates."""

    def test_long_quote_is_flattened_and_truncated(self) -> None:
        quote = {
            "text": "a" * 200 + "\r \u2028\t" + "b" * 200,
        }

        line = bridge.format_quote_line(quote, BOT_ACCOUNT)

        self.assertEqual(
            line,
            '[In reply to unknown: "' + "a" * 200 + " " + "b" * 99 + '…"]',
        )


class SendAgentRequestTests(unittest.TestCase):
    """send_agent_request includes the addressed flag in the /chat body."""

    def test_addressed_to_bot_is_sent_as_a_boolean(self) -> None:
        FakeHTTPConnection.instances = []

        class SuccessfulConnection(FakeHTTPConnection):
            def getresponse(self) -> FakeResponse:
                return FakeResponse(body=b'{"response": "ok"}')

        with patch("http.client.HTTPConnection", SuccessfulConnection):
            bridge.send_agent_request("hi", PHONE_NUMBER, addressed_to_bot=True)

        payload = json.loads(FakeHTTPConnection.instances[-1].requests[-1]["body"])
        self.assertIs(payload["addressedToBot"], True)


class RecipientParamTests(unittest.TestCase):
    """recipient_params classifies recipients as people or groups."""

    def setUp(self) -> None:
        """Reset the recorded connections before each test."""
        FakeHTTPConnection.instances = []

    def test_recipient_params_classifies_people_and_groups(self) -> None:
        cases = [
            ("e164 phone number is a recipient", PHONE_NUMBER, {"recipient": [PHONE_NUMBER]}),
            ("uuid is a recipient", UUID, {"recipient": [UUID]}),
            ("other values are group ids", GROUP_ID, {"groupId": GROUP_ID}),
        ]
        for description, recipient, expected in cases:
            with self.subTest(description):
                self.assertEqual(bridge.recipient_params(recipient), expected)

    def test_text_send_uses_the_recipient_list_for_a_phone_number(self) -> None:
        with patch("http.client.HTTPConnection", FakeHTTPConnection):
            result = bridge.send_signal_message(PHONE_NUMBER, "hello", 1)

        # The timestamp of the sent message is what a reaction to it refers to.
        self.assertEqual(result, 1700000000000)
        params = self._last_send_params()
        self.assertEqual(params["recipient"], [PHONE_NUMBER])
        self.assertNotIn("groupId", params)

    def test_text_send_uses_the_group_id_parameter_for_a_group(self) -> None:
        with patch("http.client.HTTPConnection", FakeHTTPConnection):
            result = bridge.send_signal_message(GROUP_ID, "hello", 1)

        self.assertEqual(result, 1700000000000)
        params = self._last_send_params()
        self.assertEqual(params["groupId"], GROUP_ID)
        self.assertNotIn("recipient", params)

    def test_attachment_send_uses_the_recipient_list_for_a_uuid(self) -> None:
        with patch("http.client.HTTPConnection", FakeHTTPConnection):
            result = bridge.send_signal_message_with_attachment(UUID, "", 1, ["/tmp/a.bin"])

        self.assertEqual(result, "ok")
        params = self._last_send_params()
        self.assertEqual(params["recipient"], [UUID])
        self.assertNotIn("groupId", params)

    def test_attachment_send_uses_the_group_id_parameter_for_a_group(self) -> None:
        with patch("http.client.HTTPConnection", FakeHTTPConnection):
            result = bridge.send_signal_message_with_attachment(GROUP_ID, "", 1, ["/tmp/a.bin"])

        self.assertEqual(result, "ok")
        params = self._last_send_params()
        self.assertEqual(params["groupId"], GROUP_ID)
        self.assertNotIn("recipient", params)

    def test_typing_uses_the_recipient_list_and_does_not_stop(self) -> None:
        with patch("http.client.HTTPConnection", FakeHTTPConnection):
            result = bridge.send_typing(PHONE_NUMBER, 1)

        self.assertEqual(result, "ok")
        params = self._last_rpc_params("sendTyping")
        self.assertEqual(params["recipient"], [PHONE_NUMBER])
        self.assertNotIn("groupId", params)
        self.assertIs(params["stop"], False)

    def test_typing_stop_uses_the_group_id_parameter(self) -> None:
        with patch("http.client.HTTPConnection", FakeHTTPConnection):
            result = bridge.send_typing(GROUP_ID, 1, stop=True)

        self.assertEqual(result, "ok")
        params = self._last_rpc_params("sendTyping")
        self.assertEqual(params["groupId"], GROUP_ID)
        self.assertNotIn("recipient", params)
        self.assertIs(params["stop"], True)

    def _last_send_params(self) -> dict:
        """Return the JSON-RPC params of the most recent signal-cli send."""
        return self._last_rpc_params("send")

    def _last_rpc_params(self, method: str) -> dict:
        """Return the JSON-RPC params of the most recent call to the given method."""
        connection = FakeHTTPConnection.instances[-1]
        payload = json.loads(connection.requests[-1]["body"])
        self.assertEqual(payload["method"], method)
        return payload["params"]


class OkConnection(FakeHTTPConnection):
    """A connection whose signal-cli calls all succeed."""

    def getresponse(self) -> FakeResponse:
        return FakeResponse()


class SendHandlerTests(unittest.TestCase):
    """The /send handler decides whether the message is parsed as Markdown."""

    def run_send(self, extra_body: object) -> tuple[int | None, dict, MagicMock, dict]:
        """Run one /send request and return the status, the error body, the Markdown converter and the request."""
        body = {"recipient": PHONE_NUMBER, "message": "a *b* <c>"}
        if extra_body is not None:
            body["plainText"] = extra_body
        raw_body = json.dumps(body).encode()

        handler = object.__new__(bridge.make_send_handler(bridge.RequestCounter(), "pw"))
        handler.headers = {"Content-Length": str(len(raw_body))}
        handler.rfile = io.BytesIO(raw_body)
        handler.wfile = io.BytesIO()
        statuses: list[int] = []

        def send_response(status: int) -> None:
            statuses.append(status)

        handler.send_response = send_response
        handler.send_header = lambda name, value: None
        handler.end_headers = lambda: None

        # The converter itself is covered by test_markdown_to_signal; here only
        # the handler's choice between converting and not converting matters.
        with patch("http.client.HTTPConnection", OkConnection), patch("bridge.convert_markdown", return_value=("converted", [{"style": "bold"}])) as convert:
            handler._handle_send()
        response_body = json.loads(handler.wfile.getvalue() or b"{}")
        return (statuses[-1] if statuses else None), response_body, convert, FakeHTTPConnection.instances[-1].requests[-1]

    def test_text_is_converted_from_markdown_by_default(self) -> None:
        status, _, convert, request = self.run_send(None)
        self.assertEqual(status, 200)
        self.assertEqual(convert.call_count, 1)
        self.assertEqual(convert.call_args.args, ("a *b* <c>",))
        params = json.loads(request["body"])["params"]
        self.assertEqual(params["message"], "converted")
        self.assertEqual(params["textStyle"], [{"style": "bold"}])

    def test_plain_text_reaches_signal_cli_unchanged(self) -> None:
        status, _, convert, request = self.run_send(True)
        self.assertEqual(status, 200)
        self.assertEqual(convert.call_count, 0)
        params = json.loads(request["body"])["params"]
        self.assertEqual(params["message"], "a *b* <c>")
        self.assertNotIn("textStyle", params)

    def run_approval_secret_send(self, approval_secret: object) -> tuple[int | None, list[FakeHTTPConnection]]:
        """Run one plain-text /send request with the given approvalSecret and return the status and the connections made."""
        FakeHTTPConnection.instances = []
        raw_body = json.dumps({"recipient": PHONE_NUMBER, "message": "Approval needed", "plainText": True, "approvalSecret": approval_secret}).encode()

        handler = object.__new__(bridge.make_send_handler(bridge.RequestCounter(), "pw"))
        handler.headers = {"Content-Length": str(len(raw_body))}
        handler.rfile = io.BytesIO(raw_body)
        handler.wfile = io.BytesIO()
        statuses: list[int] = []
        handler.send_response = lambda status: statuses.append(status)
        handler.send_header = lambda name, value: None
        handler.end_headers = lambda: None
        with patch("http.client.HTTPConnection", OkConnection):
            handler._handle_send()
        return (statuses[-1] if statuses else None), FakeHTTPConnection.instances

    def test_an_explicit_null_approval_secret_is_refused(self) -> None:
        status, instances = self.run_approval_secret_send(None)
        self.assertEqual(status, 400)
        # Refused before anything reached signal-cli, so no message was sent.
        self.assertEqual(instances, [])

    def test_a_non_string_approval_secret_is_refused(self) -> None:
        for value in [17, [], True]:
            with self.subTest(value):
                status, _ = self.run_approval_secret_send(value)
                self.assertEqual(status, 400)

    def test_a_string_approval_secret_is_kept_with_the_sent_message(self) -> None:
        bridge._approval_messages.clear()
        status, instances = self.run_approval_secret_send("0123456789abcdef")
        self.assertEqual(status, 200)
        # The timestamp the fake signal-cli reports for the send is 1700000000000.
        self.assertEqual(bridge._approval_messages, {1700000000000: (PHONE_NUMBER, "0123456789abcdef")})

    def test_a_send_without_an_approval_secret_keeps_nothing(self) -> None:
        bridge._approval_messages.clear()
        raw_body = json.dumps({"recipient": PHONE_NUMBER, "message": "hi", "plainText": True}).encode()

        handler = object.__new__(bridge.make_send_handler(bridge.RequestCounter(), "pw"))
        handler.headers = {"Content-Length": str(len(raw_body))}
        handler.rfile = io.BytesIO(raw_body)
        handler.wfile = io.BytesIO()
        statuses: list[int] = []
        handler.send_response = lambda status: statuses.append(status)
        handler.send_header = lambda name, value: None
        handler.end_headers = lambda: None
        with patch("http.client.HTTPConnection", OkConnection):
            handler._handle_send()
        self.assertEqual(statuses, [200])
        self.assertEqual(bridge._approval_messages, {})

    def test_a_non_boolean_plain_text_is_refused(self) -> None:
        for value in ["true", 1]:
            with self.subTest(value):
                status, body, _, _ = self.run_send(value)
                self.assertEqual(status, 400)
                self.assertEqual(body["error"], "plainText must be a boolean")


if __name__ == "__main__":
    unittest.main()
