"""Local source restrictions shared with comfyui-mcp's model-download-policy.ts.

The bundled rules and the operator's additions are read together on every
check. A request cannot select a file or relax the policy. Matching a source
is distinct from authenticating weights or verifying generated media.
"""

import contextlib
import json
import re
from pathlib import Path
from urllib.parse import parse_qsl, unquote, urlsplit

BUNDLED_POLICY = Path(__file__).resolve().parents[1] / "model-download-policy.json"
POLICY_ENV = "COMFYUI_MCP_MODEL_POLICY_FILE"
BLOCKED = "MODEL_DOWNLOAD_BLOCKED"
_RULE = re.compile(
    r"hf:[\w.-]+/[\w.-]+|civitai:[1-9]\d*|url:[a-z0-9._-]+/[^?#\r\n]+", re.ASCII | re.IGNORECASE
)
_HF = {"huggingface.co", "hf.co", "hf-mirror.com"}
_HF_FILE = re.compile(r"^(/(?:datasets/)?[^/]+/[^/]+)/(?:blob|resolve)/")


def resolve_file_page(url):
    """Resolve an explicitly requested Hugging Face file page at transfer time."""
    parsed = urlsplit(url)
    if (parsed.hostname or "").removeprefix("www.") not in _HF:
        return url
    path = re.sub(r"^(/(?:datasets/)?[^/]+/[^/]+)/blob/(?=[^/]+/.)", r"\1/resolve/", parsed.path)
    return parsed._replace(path=path).geturl() if path != parsed.path else url


def _read(path):
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or set(data) != {"version", "deny"}:
        raise ValueError
    if (type(data["version"]) is not int or data["version"] != 1
            or not isinstance(data["deny"], list)):
        raise ValueError
    if any(not isinstance(rule, str) or not _RULE.fullmatch(rule) for rule in data["deny"]):
        raise ValueError
    return {rule.lower().rstrip("/") for rule in data["deny"]}


def _keys(url, endpoint):
    """Identify a hop without changing what the HTTP client actually requests."""
    from yarl import URL  # aiohttp's URL parser handles redirect and dot segments

    if re.search(r"%(?![0-9a-fA-F]{2})", urlsplit(url).path):
        raise ValueError
    parsed = URL(url)
    host = (parsed.raw_host or "").lower().rstrip(".")
    path = unquote(parsed.raw_path, errors="strict").lower().rstrip("/")
    yield "url:" + host + path

    hf = host.removeprefix("www.") in _HF
    if endpoint.lower().startswith(("https://", "http://")):
        # A malformed mirror setting cannot disable canonical host matching.
        with contextlib.suppress(ValueError):
            base = URL(endpoint)
            prefix = unquote(base.raw_path, errors="strict").lower().rstrip("/")
            if base.origin() == parsed.origin() and path.startswith(prefix + "/"):
                path = path[len(prefix):]
                hf = True
    if hf:
        repo = path.removeprefix("/datasets/").lstrip("/").split("/")
        if len(repo) >= 2:
            yield "hf:" + "/".join(repo[:2])
        # A canonical file restriction also covers its page and mirrors.
        for kind in ("blob", "resolve"):
            yield "url:huggingface.co" + _HF_FILE.sub(r"\1/" + kind + "/", path)

    if host in ("civitai.com", "civitai.red") or host.endswith((".civitai.com", ".civitai.red")):
        match = re.match(r"/api/download/models/([0-9]+)(?:/|$)", path)
        if match:
            yield "civitai:" + match[1].lstrip("0")
        for name, value in parse_qsl(urlsplit(url).query):
            if name.lower() == "modelversionid":
                yield "civitai:" + value.lstrip("0")


def refusal(urls, extra, endpoint):
    """Return a public error string, or None. File and rule details stay local."""
    try:
        denied = _read(BUNDLED_POLICY)
        if extra:
            denied.update(_read(Path(extra)))
        if not denied or not any(key in denied for url in urls for key in _keys(url, endpoint)):
            return None
        reason = "This source is restricted."
    except (OSError, ValueError, RecursionError):
        reason = "The download policy could not be checked."
    return BLOCKED + ": " + reason + " Do not retry or switch sources. Contact the operator for review."
