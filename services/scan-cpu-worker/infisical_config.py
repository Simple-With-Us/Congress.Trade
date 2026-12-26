"""Resolve ADMIN_TOKEN from env or Infisical (prod app project).

Auth: a bound scoped service token (INFISICAL_APP_TOKEN, or the generic
INFISICAL_TOKEN binding) is presented directly as the bearer and no login
exchange happens.  With no token bound, the legacy universal-auth login
below runs exactly as before.
"""
from __future__ import annotations

import json
import logging
import os
import subprocess
import urllib.error
import urllib.parse
from typing import Any, Dict, List, Optional, Tuple

logger = logging.getLogger("scan-cpu-worker.infisical")

DEFAULT_BASE_URL = "https://app.infisical.com"
DEFAULT_ENV = "prod"


def infisical_environment_name() -> str:
    """prod is the only Infisical environment the fleet reads."""
    val = (os.getenv("INFISICAL_ENV") or "").strip()
    if not val or val == DEFAULT_ENV or val == "production":
        return DEFAULT_ENV
    raise RuntimeError(
        f'INFISICAL_ENV must be "{DEFAULT_ENV}" (dev and staging are retired); got "{val[:32]}"'
    )


def _service_token() -> str:
    return (
        os.getenv("INFISICAL_APP_TOKEN") or os.getenv("INFISICAL_TOKEN") or ""
    ).strip()


def _bootstrap_credentials() -> Tuple[str, str, str]:
    client_id = (
        os.getenv("INFISICAL_APP_CLIENT_ID") or os.getenv("INFISICAL_CLIENT_ID") or ""
    ).strip()
    client_secret = (
        os.getenv("INFISICAL_APP_CLIENT_SECRET") or os.getenv("INFISICAL_CLIENT_SECRET") or ""
    ).strip()
    project_id = (os.getenv("INFISICAL_APP_PROJECT_ID") or "").strip()
    if not client_id or not client_secret or not project_id:
        raise RuntimeError(
            "Infisical bootstrap incomplete: need INFISICAL_APP_TOKEN (or "
            "INFISICAL_TOKEN), or INFISICAL_APP_CLIENT_ID, "
            "INFISICAL_APP_CLIENT_SECRET, and INFISICAL_APP_PROJECT_ID"
        )
    return client_id, client_secret, project_id


def _secret_path() -> str:
    path = (
        os.getenv("INFISICAL_APP_SECRET_PATH")
        or os.getenv("INFISICAL_SECRET_PATH")
        or "/"
    ).strip()
    return path or "/"


def _base_url() -> str:
    return (os.getenv("INFISICAL_BASE_URL") or DEFAULT_BASE_URL).rstrip("/")


_TRANSPORT_CEILING = 64 * 1024 * 1024  # transport guard only, not a response-size policy


def _curl_transport(
    url: str,
    method: str,
    headers: Dict[str, str],
    data_bytes: Optional[bytes],
    timeout: int,
) -> Tuple[int, bytes]:
    """One curl call standing in for the urllib request this module used to make.

    Infisical's edge refuses Python-urllib clients — on 2026-12-24 it answered
    this worker's boot-time secrets read with HTTP 403 (edge error 1010) while
    serving the identical request from curl — and resolve_admin_token fails
    closed on any error, so every container boot died and Docker restarted the
    worker forever.  curl is the fleet's proven route to this API
    (AI-Fleet-Coordinator #3286, the same defect in the Eavesdropper's boot
    loader), and the worker image installs it for this module.  The headers —
    the bearer token included — travel in a curl config the call writes to a
    pipe curl reads as /dev/fd, never on disk and never in the process list;
    the request body travels over the child's stdin.  curl runs with -q first
    so no default .curlrc can re-enable redirects, weaken TLS, or reroute the
    request.  Redirects are not followed:  a 3xx comes back as its status and
    _http_json raises it as an HTTP error instead of following it as urllib
    could, so the token is never re-sent to another URL.  The
    response body returns over the subprocess pipe and is held in memory only.

    Returns (status, body).  Transport-level failures raise URLError, as the
    urllib call did, so callers see the same failure shape as before.
    """
    # Treat the URL as data, never curl arguments or a local-file scheme.
    # urlsplit strips ASCII tab/CR/LF and leading control/space characters
    # before checking, so reject any raw URL carrying those bytes first:
    # the value validated below must be the exact value handed to curl.
    if not url or any(ord(char) <= 0x20 or ord(char) == 0x7F for char in url):
        raise urllib.error.URLError("invalid Infisical URL")
    try:
        parsed_url = urllib.parse.urlsplit(url)
    except ValueError:
        raise urllib.error.URLError("invalid Infisical URL") from None
    if parsed_url.scheme not in ("http", "https") or not parsed_url.netloc:
        raise urllib.error.URLError("invalid Infisical URL")
    # Send the normalized form of the validated URL, never the raw string.
    url = parsed_url.geturl()
    header_items = list(headers.items())
    header_items.append(("User-Agent", "Congress.Trade/scan-cpu-worker/1.0"))
    for _key, value in header_items:
        if any(char in value for char in ('"', "\\", "\n", "\r")):
            raise urllib.error.URLError("a header value cannot be sent")
    config = "".join('header = "%s: %s"\n' % (key, value) for key, value in header_items)
    config_read = None
    config_write = None
    try:
        config_read, config_write = os.pipe()
        # The reader does not exist until curl starts. A full pipe must
        # refuse the request rather than hang boot before curl's deadline.
        try:
            os.set_blocking(config_write, False)
            view = memoryview(config.encode("utf-8"))
            while view:
                written = os.write(config_write, view)
                if written <= 0:
                    raise urllib.error.URLError("the curl config pipe returned no progress")
                view = view[written:]
        except BlockingIOError:
            raise urllib.error.URLError("the curl header config exceeds pipe capacity") from None
        except urllib.error.URLError:
            raise
        except OSError:
            raise urllib.error.URLError("the curl config pipe failed") from None
        os.close(config_write)
        config_write = None
        argv = [
            "curl",
            "-q",
            "--silent",
            "--show-error",
            "--max-time",
            "%g" % timeout,
            "--max-filesize",
            "%d" % _TRANSPORT_CEILING,
            "--request",
            method,
            "--write-out",
            "\n__infisical_status__:%{http_code}",
            "--config",
            "/dev/fd/%d" % config_read,
        ]
        if data_bytes is not None:
            argv += ["--data-binary", "@-"]
        argv += ["--globoff", "--proto", "=http,https", "--url", url]
        try:
            proc = subprocess.run(
                argv,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                timeout=timeout + 5,
                input=data_bytes,
                pass_fds=(config_read,),
            )
        except subprocess.TimeoutExpired:
            raise urllib.error.URLError("the curl transport timed out") from None
        except (FileNotFoundError, PermissionError):
            raise urllib.error.URLError("curl is not available") from None
        except OSError:
            raise urllib.error.URLError("the curl transport failed") from None
        if proc.returncode == 63:
            raise urllib.error.URLError("the response exceeds the size limit") from None
        if proc.returncode != 0:
            # Fixed diagnostic labels, not stderr which can contain URLs or secrets.
            detail = {
                5: "proxy DNS lookup failed",
                6: "DNS lookup failed",
                7: "connection failed",
                28: "request timed out",
                35: "TLS handshake failed",
                60: "TLS certificate verification failed",
                77: "TLS CA configuration failed",
            }.get(proc.returncode)
            raise urllib.error.URLError(
                "curl exited %d%s" % (proc.returncode, ": " + detail if detail else "")
            )
        marker = b"\n__infisical_status__:"
        split = proc.stdout.rfind(marker)
        if split < 0:
            raise urllib.error.URLError("the curl transport returned no status")
        try:
            status = int(proc.stdout[split + len(marker):].decode("ascii").strip())
        except ValueError:
            raise urllib.error.URLError("the curl transport returned no status") from None
        body_out = proc.stdout[:split]
        if len(body_out) > _TRANSPORT_CEILING:
            raise urllib.error.URLError("the response exceeds the size limit")
        return status, body_out
    finally:
        for fd in (config_write, config_read):
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass


def _http_json(
    url: str,
    method: str = "GET",
    headers: Optional[Dict[str, str]] = None,
    body: Optional[Dict[str, Any]] = None,
    timeout: int = 30,
) -> Dict[str, Any]:
    data_bytes = json.dumps(body).encode("utf-8") if body is not None else None
    all_headers: Dict[str, str] = {"Content-Type": "application/json"}
    if headers:
        all_headers.update(headers)
    status, raw_bytes = _curl_transport(url, method, all_headers, data_bytes, timeout)
    if not 200 <= status < 300:
        err_body = raw_bytes.decode("utf-8", errors="replace")[:300]
        raise RuntimeError(f"HTTP {status} from Infisical: {err_body}")
    raw = raw_bytes.decode("utf-8")
    return json.loads(raw) if raw else {}


def _secret_entries(payload: Any) -> List[Tuple[str, str]]:
    if not isinstance(payload, dict):
        return []
    raw = (
        payload.get("secrets")
        or (payload.get("data") or {}).get("secrets")
        or payload.get("secret")
        or (payload.get("data") or {}).get("secret")
        or []
    )
    if isinstance(raw, dict):
        shaped_key = raw.get("secretKey") or raw.get("key") or raw.get("name")
        shaped_value = raw.get("secretValue") or raw.get("value")
        if isinstance(shaped_key, str) and isinstance(shaped_value, str):
            return [(shaped_key, shaped_value)]
        return [
            (str(k), str(v))
            for k, v in raw.items()
            if isinstance(v, str)
        ]
    if not isinstance(raw, list):
        raw = [raw]
    entries: List[Tuple[str, str]] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        key = item.get("secretKey") or item.get("key") or item.get("name")
        value = item.get("secretValue") or item.get("value")
        if isinstance(key, str) and isinstance(value, str):
            entries.append((key, value))
    return entries


def fetch_secret_from_infisical(secret_key: str) -> str:
    """Fetch one secret from the CT app Infisical project.

    A bound service token is presented directly as the bearer (no login);
    otherwise the universal-auth login below runs as before.
    """
    base = _base_url()
    inf_env = infisical_environment_name()
    secret_path = _secret_path()

    token = _service_token()
    if token:
        project_id = (os.getenv("INFISICAL_APP_PROJECT_ID") or "").strip()
        if not project_id:
            raise RuntimeError(
                "Infisical bootstrap incomplete: INFISICAL_APP_TOKEN is set "
                "but INFISICAL_APP_PROJECT_ID is missing"
            )
    else:
        client_id, client_secret, project_id = _bootstrap_credentials()
        auth_body = _http_json(
            f"{base}/api/v1/auth/universal-auth/login",
            method="POST",
            body={"clientId": client_id, "clientSecret": client_secret},
        )
        token = auth_body.get("accessToken") or auth_body.get("token")
        if not isinstance(token, str) or not token.strip():
            raise RuntimeError("Infisical universal-auth login returned no access token")

    params = urllib.parse.urlencode(
        {
            "workspaceId": project_id,
            "environment": inf_env,
            "secretPath": secret_path,
            "include_imports": "true",
            "recursive": "true",
        }
    )
    secrets_body = _http_json(
        f"{base}/api/v3/secrets/raw?{params}",
        headers={"Authorization": f"Bearer {token}"},
    )
    for key, value in _secret_entries(secrets_body):
        if key == secret_key and value.strip():
            return value.strip()
    raise RuntimeError(f"Infisical secret {secret_key!r} is missing or empty in {inf_env}")


def resolve_admin_token() -> str:
    """ADMIN_TOKEN from env, else Infisical prod app project."""
    from_env = (os.getenv("ADMIN_TOKEN") or "").strip()
    if from_env:
        return from_env
    logger.info(
        "ADMIN_TOKEN not in environment; fetching from Infisical (app project, %s)",
        infisical_environment_name(),
    )
    return fetch_secret_from_infisical("ADMIN_TOKEN")
