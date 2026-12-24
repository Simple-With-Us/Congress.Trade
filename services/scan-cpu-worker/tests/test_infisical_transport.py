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

    def test_unsendable_header_value_is_refused(self) -> None:
        with self.assertRaises(urllib.error.URLError):
            _http_json(self.url("/ok"), headers={"Authorization": 'Bearer "quoted"'})


if __name__ == "__main__":
    unittest.main()
