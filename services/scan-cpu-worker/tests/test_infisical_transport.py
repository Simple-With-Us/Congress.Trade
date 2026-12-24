"""Loopback tests for the curl transport behind _http_json.

The transport exists because Infisical's edge refuses Python-urllib clients
(HTTP 403, edge error 1010, while serving the identical request from curl),
and resolve_admin_token fails closed on any error — so the urllib stack
crash-looped this worker at boot.  These tests run the real curl subprocess
against a loopback server;  no network and no credentials are involved.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import unittest
import urllib.error
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest import mock

import infisical_config
from infisical_config import _http_json


class _Handler(BaseHTTPRequestHandler):
    def log_message(self, *args: object) -> None:
        pass

    def _send(self, status: int, payload: bytes, extra: dict | None = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self) -> None:
        if self.path == "/ok":
            self._send(200, b'{"secrets": []}')
        elif self.path == "/echo":
            self._send(200, json.dumps({
                "method": "GET",
                "authorization": self.headers.get("Authorization"),
                "user_agent": self.headers.get("User-Agent"),
            }).encode())
        elif self.path == "/forbidden":
            self._send(403, b"error code: 1010")
        elif self.path == "/redirect":
            self._send(302, b"", {"Location": "/ok"})
        elif self.path == "/big":
            self._send(200, b"x" * 4096)
        else:
            self._send(404, b"nope")

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        if self.path == "/echo":
            self._send(200, json.dumps({
                "method": "POST",
                "body": body.decode("utf-8"),
                "content_type": self.headers.get("Content-Type"),
            }).encode())
        else:
            self._send(404, b"nope")


class CurlTransportTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.server = HTTPServer(("127.0.0.1", 0), _Handler)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()

    def url(self, path: str) -> str:
        return f"http://127.0.0.1:{self.port}{path}"

    def test_get_success_parses_json(self) -> None:
        self.assertEqual(_http_json(self.url("/ok")), {"secrets": []})

    def test_headers_reach_the_server(self) -> None:
        out = _http_json(self.url("/echo"), headers={"Authorization": "Bearer test-token"})
        self.assertEqual(out["authorization"], "Bearer test-token")
        self.assertEqual(out["user_agent"], "Congress.Trade/scan-cpu-worker/1.0")

    def test_post_body_round_trips(self) -> None:
        out = _http_json(
            self.url("/echo"),
            method="POST",
            body={"clientId": "cid", "clientSecret": "csecret"},
        )
        self.assertEqual(out["method"], "POST")
        self.assertEqual(json.loads(out["body"]), {"clientId": "cid", "clientSecret": "csecret"})
        self.assertEqual(out["content_type"], "application/json")

    def test_http_error_raises_with_status_and_body(self) -> None:
        with self.assertRaises(RuntimeError) as ctx:
            _http_json(self.url("/forbidden"))
        self.assertIn("HTTP 403 from Infisical", str(ctx.exception))
        self.assertIn("error code: 1010", str(ctx.exception))

    def test_redirect_is_not_followed(self) -> None:
        with self.assertRaises(RuntimeError) as ctx:
            _http_json(self.url("/redirect"))
        self.assertIn("HTTP 302 from Infisical", str(ctx.exception))

    def test_oversized_response_is_refused(self) -> None:
        with mock.patch.object(infisical_config, "_TRANSPORT_CEILING", 1024):
            with self.assertRaises(urllib.error.URLError):
                _http_json(self.url("/big"))

    def test_missing_curl_is_a_transport_error(self) -> None:
        with mock.patch.dict(os.environ, {"PATH": "/nonexistent"}):
            with self.assertRaises(urllib.error.URLError):
                _http_json(self.url("/ok"))

    def test_oversized_header_cannot_hang_before_curl_starts(self) -> None:
        # Isolate the historically blocking path behind a hard outer deadline.
        # A known-bad local port means no real external API is contacted.
        script = """
import urllib.error
from unittest import mock
import infisical_config
with mock.patch.object(infisical_config.subprocess, 'run') as run:
    try:
        infisical_config._http_json('http://127.0.0.1:1/',
            headers={'Authorization': 'Bearer ' + 'x' * 1048576}, timeout=1)
    except urllib.error.URLError as exc:
        assert str(exc.reason) == 'the curl header config exceeds pipe capacity'
        run.assert_not_called()
    else:
        raise AssertionError('oversized headers unexpectedly accepted')
"""
        subprocess.run(
            [sys.executable, "-c", script],
            cwd=os.path.dirname(infisical_config.__file__), check=True, timeout=5,
        )

    def test_bad_url_is_rejected_before_spawn(self) -> None:
        for url in (
            "-o/tmp/fixture",
            "file:///tmp/fixture",
            "https://",
            # urlsplit would strip these bytes before validating, while
            # curl would have received the raw string: refuse before spawn.
            "https://app.infisical.com/api\r\nX-Injected: 1",
            "https://app.infisical.com/api\t",
            " https://app.infisical.com/api",
            "\x01https://app.infisical.com/api",
            "https://app.infisical.com/\x00",
        ):
            with self.subTest(url=url), mock.patch.object(infisical_config.subprocess, "run") as run:
                with self.assertRaisesRegex(urllib.error.URLError, "invalid Infisical URL"):
                    _http_json(url)
                run.assert_not_called()

    def test_transport_diagnostic_never_echoes_stderr(self) -> None:
        result = subprocess.CompletedProcess(["curl"], 60, stdout=b"", stderr=b"secret-fixture")
        with mock.patch.object(infisical_config.subprocess, "run", return_value=result) as run:
            with self.assertRaises(urllib.error.URLError) as ctx:
                _http_json(self.url("/ok"))
        self.assertIn("TLS certificate verification failed", str(ctx.exception))
        self.assertNotIn("secret-fixture", str(ctx.exception))
        argv = run.call_args.args[0]
        self.assertEqual(argv[argv.index("--url") + 1], self.url("/ok"))
        self.assertEqual(argv[argv.index("--proto") + 1], "=http,https")

    def test_unsendable_header_value_is_refused(self) -> None:
        with self.assertRaises(urllib.error.URLError):
            _http_json(self.url("/ok"), headers={"Authorization": 'Bearer "quoted"'})


if __name__ == "__main__":
    unittest.main()
