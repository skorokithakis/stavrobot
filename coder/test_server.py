"""Tests for the coder server's delivery of results to the app."""

import http.client
import os
import sys
import unittest
from unittest.mock import MagicMock, mock_open, patch

sys.path.insert(0, os.path.dirname(__file__))

# The server reads its password from the config file at import time.
with patch("builtins.open", mock_open()), patch("tomllib.load", return_value={"password": "test"}):
    import server


def response_with_body(read: object) -> MagicMock:
    response = MagicMock(status=200)
    response.__enter__.return_value = response
    response.read.side_effect = [read]
    return response


class PostResultTest(unittest.TestCase):
    def test_retries_until_a_complete_body_without_an_error(self) -> None:
        attempts = [
            response_with_body(http.client.IncompleteRead(b"  ")),
            response_with_body(ConnectionResetError()),
            response_with_body(b'  {"error": "turn failed"}'),
            response_with_body(b'  {"response": "done"}'),
        ]
        with patch("urllib.request.urlopen", side_effect=attempts) as urlopen, patch("time.sleep"):
            server.post_result("result")

        self.assertEqual(urlopen.call_count, 4)


if __name__ == "__main__":
    unittest.main()
