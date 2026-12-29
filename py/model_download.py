"""Server-side model downloads: fetch a model file onto THIS ComfyUI host.

Why this exists. A remote ComfyUI has exactly one built-in way to receive a model
file from an agent, ComfyUI-Manager's install-model task, and current Managers
only install a URL that matches an entry of their own model list. A file outside
that list cannot be placed on a remote host at all, and the frontend's
missing-models dialog downloads to the BROWSER's machine, not the server. These
routes download in the ComfyUI process, into a folder ``folder_paths`` knows.

Routes (all under ``/comfyui_mcp_panel/models``):
  POST /download               Start a download. JSON body:
                                 {url, folder, filename, subfolder?, headers?}
  GET  /download/{id}          Status and byte progress of one download.
  POST /download/{id}/cancel   Stop one. Body {"discard": true} also deletes the
                               partial file; otherwise it is kept for a resume.
  GET  /downloads              Every download this process still remembers.

The capability is advertised by ``capability()`` through the pack's version and
status routes, so a client can tell "this pack cannot do it" from "this pack can,
but it is switched off for you".

This is a write-to-disk endpoint on a server with no authentication of its own,
so every rule below is a refusal by default:

  * Off for any request that is not plainly local, unless the operator opts in
    with COMFYUI_MCP_MODEL_DOWNLOAD=1 in ComfyUI's environment (``_access``).
  * POSTs must declare ``Content-Type: application/json`` and must not come from
    a foreign browser origin. Together those stop a web page the user merely
    visits from driving the route (the same gate ComfyUI-Manager uses).
  * Only from the model sites in ``_MODEL_HOSTS``, and redirects only to those and
    their download servers (``_DOWNLOAD_SERVERS``).
  * https only, on every hop; every hop must resolve to public addresses only,
    and the connection itself is pinned to an address that passed that check.
  * Only non-pickle weight formats (``_ALLOWED_EXTENSIONS``): a pickle checkpoint
    runs code when it is loaded.
  * The destination is resolved from ``folder_paths`` and must stay inside the
    folder's own root; an existing file is never overwritten.
  * A size cap, a free-space check, and a cap on concurrent downloads.
  * The payload is checked to be the format its name claims before it is given
    its final name, so a sign-in page is never saved as a model.

Bytes stream to ``<filename>.partial`` beside the destination and are renamed on
completion. A ``<filename>.partial.meta`` JSON file beside it records what the
partial is a partial OF (a hash of the URL and the host's ETag), which is what
allows a later request to resume with a Range request instead of starting over.
Credentials are never written to disk and never logged.
"""

import asyncio
import contextlib
import hashlib
import ipaddress
import json
import logging
import os
import re
import secrets
import shutil
import time
from collections import OrderedDict
from urllib.parse import urlsplit

try:
    from . import model_download_policy as _policy
    from . import public_address as _ssrf
except ImportError:  # loaded as a top-level module (the unit tests do this)
    import model_download_policy as _policy
    import public_address as _ssrf

_log = logging.getLogger("comfyui_mcp_panel.model_download")

# Bumped when the request/response contract changes incompatibly. Clients read it
# from capability() and fall back to their older path when they do not know it.
API_VERSION = 1

# Marker on every error body THIS module authors, so a client can tell our
# refusals from an upstream host's words.
_SOURCE = "comfyui-mcp-panel"

# Non-pickle weight formats only. .ckpt/.pt/.pth/.bin are pickles: loading one
# executes whatever it contains, so a route that anyone able to reach this server
# can call must never be the thing that puts one on disk.
_ALLOWED_EXTENSIONS = (".safetensors", ".sft", ".gguf")

# A module-level tuple (not an inline literal) so the aiohttp-level tests can
# point the route at a plain-http mock server. Production never changes it.
_ALLOWED_SCHEMES = ("https",)

# Request headers a caller may attach to the FIRST hop (a HuggingFace/CivitAI
# token, an API key). Anything else is refused: this is not a general proxy.
_ALLOWED_REQUEST_HEADERS = ("authorization", "x-api-key")

_PARTIAL_SUFFIX = ".partial"
_META_SUFFIX = ".meta"
_META_WRITER = "comfyui-mcp-panel/model-download"

_REDIRECTS = (301, 302, 303, 307, 308)
_MAX_REDIRECTS = 8
_CHUNK = 1 << 20
_HEAD_BYTES = 16
_MAX_BODY = 64 * 1024
_MAX_URL = 4096
_MAX_ACTIVE = 3
_MAX_REMEMBERED = 64
_DEFAULT_MAX_GB = 100.0
# Kept free on the destination volume beyond the file itself.
_SPACE_MARGIN = 512 * 1024 * 1024
# A safetensors header is a JSON index of tensors; 100 MB is the format's own cap.
_SAFETENSORS_HEADER_MAX = 100 * 1024 * 1024
# How long the start route waits for the upstream's first answer, so an immediate
# 401/404/too-large reaches the caller as the start result instead of a later poll.
_START_WAIT_S = 15.0

_BASE_HEADERS = {
    "User-Agent": "comfyui-mcp-panel-model-download/{}".format(API_VERSION),
    # Raw bytes on the wire: Range offsets and Content-Length must describe the
    # file itself, which they do not when the host compresses the body.
    "Accept-Encoding": "identity",
}

# Where a download may start, also with "www." in front: Hugging Face and the mirror our
# docs name, CivitAI, GitHub releases and ModelScope.
_MODEL_HOSTS = (
    "huggingface.co",
    "hf.co",
    "hf-mirror.com",
    "civitai.com",
    "civitai.red",
    "github.com",
    "modelscope.cn",
    "modelscope.ai",
)
_MODEL_SITES = "Hugging Face, CivitAI, GitHub releases and ModelScope"
# Where those sites send a download on to. A leading dot stands for every subdomain.
# CivitAI's storage on Cloudflare R2 is checked by the name in public_address.
_DOWNLOAD_SERVERS = (
    ".hf.co",
    ".huggingface.co",
    ".civitai.com",
    ".modelscope.cn",
    ".modelscope.ai",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
)

_OPT_IN_ENV = "COMFYUI_MCP_MODEL_DOWNLOAD"
_MAX_GB_ENV = "COMFYUI_MCP_MODEL_DOWNLOAD_MAX_GB"
_FORWARDING_HEADERS = ("X-Forwarded-For", "Forwarded", "X-Real-IP", "X-Forwarded-Host")

# id -> job, oldest first. Jobs are plain dicts; keys starting with "_" are
# internal and never leave this module (see _view).
_JOBS = OrderedDict()


class _Refusal(Exception):
    """A request or transfer this module declines, with the reason a client can
    branch on (``code``) and the sentence a person can read (``message``)."""

    def __init__(self, status, code, message, discard_partial=False):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.discard_partial = discard_partial


# --- operator settings -------------------------------------------------------


def _opt_in_mode():
    """``"on"``, ``"off"`` or ``"auto"`` from the operator's environment."""
    raw = (os.environ.get(_OPT_IN_ENV) or "").strip().lower()
    if raw in ("1", "true", "yes", "on"):
        return "on"
    if raw in ("0", "false", "no", "off"):
        return "off"
    return "auto"


def _max_bytes():
    raw = (os.environ.get(_MAX_GB_ENV) or "").strip()
    try:
        gb = float(raw) if raw else _DEFAULT_MAX_GB
    except ValueError:
        gb = _DEFAULT_MAX_GB
    if not gb > 0:
        gb = _DEFAULT_MAX_GB
    return int(gb * 1024 * 1024 * 1024)


def _listen_hosts():
    """The addresses this ComfyUI was told to listen on, or None when that cannot
    be read (a headless host, a test). None is treated as "not loopback-only"."""
    try:
        from comfy.cli_args import args  # type: ignore
    except Exception:
        return None
    listen = getattr(args, "listen", None)
    if not isinstance(listen, str) or not listen.strip():
        return None
    return [part.strip() for part in listen.split(",") if part.strip()]


def _is_loopback_host(host):
    if not isinstance(host, str) or not host:
        return False
    if host.lower() == "localhost":
        return True
    try:
        ip = ipaddress.ip_address(host.strip("[]"))
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return ip.is_loopback


def _request_is_local(request):
    """True only when everything observable says the caller is on this machine:
    the server listens on loopback alone, the peer address is loopback, the Host
    is a loopback one (a web page that points its own domain at 127.0.0.1 still
    sends that domain), and no reverse proxy stamped the request. A server that listens on loopback behind a
    tunnel or proxy is reachable from elsewhere, and its requests arrive FROM
    loopback, so the forwarding headers are what tell the two apart."""
    hosts = _listen_hosts()
    if not hosts or not all(_is_loopback_host(h) for h in hosts):
        return False
    if not _is_loopback_host(getattr(request, "remote", None) or ""):
        return False
    headers = getattr(request, "headers", None) or {}
    try:
        host = urlsplit("//" + (headers.get("Host") or "")).hostname
    except ValueError:
        return False
    if not _is_loopback_host(host):
        return False
    return not any(headers.get(name) for name in _FORWARDING_HEADERS)


def _access(request, same_machine):
    """``None`` when this caller may use the routes, else ``(code, message)``."""
    mode = _opt_in_mode()
    if mode == "on":
        return None
    if mode == "off":
        return (
            "disabled",
            "Server-side model downloads are switched off on this ComfyUI "
            "({}=0).".format(_OPT_IN_ENV),
        )
    if _request_is_local(request) and same_machine(request):
        return None
    return (
        "opt_in_required",
        "Server-side model downloads are off for requests that do not come "
        "straight from the machine ComfyUI runs on. To allow them, set {}=1 in "
        "the environment ComfyUI starts with, then restart ComfyUI. Anyone who "
        "can reach this ComfyUI will then be able to make it download model "
        "files ({}; from {}) into its models folders.".format(
            _OPT_IN_ENV, ", ".join(_ALLOWED_EXTENSIONS), _MODEL_SITES
        ),
    )


def capability(request, same_machine=_request_is_local):
    """What this pack can do for THIS caller, for the version/status routes."""
    body = {
        "api": API_VERSION,
        "enabled": True,
        "extensions": list(_ALLOWED_EXTENSIONS),
        "schemes": list(_ALLOWED_SCHEMES),
        "hosts": [prefix + host for host in _MODEL_HOSTS for prefix in ("", "www.")],
        "auth_headers": list(_ALLOWED_REQUEST_HEADERS),
        "max_bytes": _max_bytes(),
        "resume": True,
    }
    denied = _access(request, same_machine)
    if denied is not None:
        body["enabled"] = False
        body["reason"] = denied[0]
        body["message"] = denied[1]
    return body


# --- request validation ------------------------------------------------------


def _safe_segment(value):
    """A single path component that cannot climb, hide, or smuggle a separator."""
    if not isinstance(value, str):
        return False
    if not value or len(value) > 200 or value != value.strip():
        return False
    if value in (".", "..") or value.startswith("."):
        return False
    if any(ch in value for ch in '/\\:*?"<>|') or any(ord(ch) < 32 for ch in value):
        return False
    return True


def _origin(url):
    parts = urlsplit(url)
    return (parts.scheme.lower(), (parts.hostname or "").lower(), parts.port)


def _display_url(url):
    """The URL with its query, fragment and userinfo removed: a signed link or a
    token passed as a query parameter must not be echoed into a status reply."""
    parts = urlsplit(url)
    host = parts.hostname or ""
    if parts.port:
        host = "{}:{}".format(host, parts.port)
    return "{}://{}{}".format(parts.scheme, host, parts.path)


_URL_QUERY = re.compile(r"(https?://[^\s?#'\"]+)[?#][^\s'\"]*", re.IGNORECASE)


def _scrub(text, job):
    """An error message made safe to show: no URL query (where a signed link or
    a token parameter lives) and none of the credential values this job carried."""
    out = _URL_QUERY.sub(r"\1", text or "")
    for value in job["_headers"].values():
        out = out.replace(value, "[redacted]")
    return out


def _failure_reason(error, job):
    """Why a transfer stopped, without the local path a file error carries."""
    if isinstance(error, OSError) and error.filename is not None:
        return error.strerror or type(error).__name__
    return _scrub(str(error), job) or type(error).__name__


def _check_url(url, what="url"):
    """Shape-check one hop. Raises ``_Refusal``; returns the parsed parts."""
    if not isinstance(url, str) or not url or len(url) > _MAX_URL:
        raise _Refusal(400, "bad_url", "{} must be a URL string".format(what))
    try:
        parts = urlsplit(url)
        host = parts.hostname
        _port = parts.port  # a malformed port raises here, not at request time
    except ValueError:
        raise _Refusal(400, "bad_url", "{} is not a valid URL".format(what)) from None
    if parts.scheme.lower() not in _ALLOWED_SCHEMES:
        raise _Refusal(
            400,
            "scheme_not_allowed",
            "{} must use {} (got '{}')".format(
                what, " or ".join(_ALLOWED_SCHEMES), parts.scheme or "no scheme"
            ),
        )
    if not host:
        raise _Refusal(400, "bad_url", "{} has no host".format(what))
    if parts.username is not None or parts.password is not None:
        raise _Refusal(
            400, "bad_url", "{} must not carry credentials in the URL itself".format(what)
        )
    return parts


def _is_model_host(host):
    host = (host or "").lower()
    return (host[4:] if host.startswith("www.") else host) in _MODEL_HOSTS


def _is_download_server(host):
    host = (host or "").lower()
    if any(host.endswith(s) if s.startswith(".") else host == s for s in _DOWNLOAD_SERVERS):
        return True
    return host.startswith(_ssrf._R2_DELIVERY_PREFIX) and host.endswith(_ssrf._R2_DELIVERY_SUFFIX)


def _check_host(parts, redirected=False):
    """Refuse a hop that isn't one of the known sites or their servers."""
    host = parts.hostname
    if parts.port in (None, 443) and (_is_model_host(host) or (redirected and _is_download_server(host))):
        return
    raise _Refusal(
        400,
        "host_not_allowed",
        "This ComfyUI downloads models only from {sites}, and {what} '{host}'. Tell the user: "
        "they can download the file themselves and put it into ComfyUI's models folder, on the "
        "computer ComfyUI runs on, or install it with ComfyUI-Manager.".format(
            sites=_MODEL_SITES,
            what="this link was sent on to" if redirected else "this link goes to",
            host=host if parts.port in (None, 443) else "{}:{}".format(host, parts.port),
        ),
    )


async def _host_is_public(host):
    """Every address ``host`` resolves to is public. A seam of its own so the
    route tests can admit their loopback mock server."""
    return await _ssrf._resolves_public(host)


def _ip_is_public(ip):
    return _ssrf._ip_public(ip)


async def _check_policy(urls, *, discard_partial=False):
    extra = os.environ.get(_policy.POLICY_ENV)
    endpoint = os.environ.get("HF_ENDPOINT", "").strip()
    reason = await asyncio.to_thread(_policy.refusal, urls, extra, endpoint)
    if reason:
        raise _Refusal(403, _policy.BLOCKED, reason, discard_partial=discard_partial)


async def _validate_spec(spec):
    """Turn the POST body into a checked request, or raise ``_Refusal``."""
    if not isinstance(spec, dict):
        raise _Refusal(400, "bad_request", "the request body must be a JSON object")
    url = spec.get("url")
    parts = _check_url(url)
    resolved = _policy.resolve_file_page(url)
    await _check_policy([url, resolved] if resolved != url else [url])
    _check_host(parts)

    folder = spec.get("folder")
    if not _safe_segment(folder):
        raise _Refusal(
            400,
            "bad_folder",
            "folder must be the name of one models folder (for example 'loras'), "
            "not a path",
        )

    raw_sub = spec.get("subfolder")
    segments = []
    if raw_sub not in (None, ""):
        if not isinstance(raw_sub, str) or raw_sub.startswith(("/", "\\")):
            raise _Refusal(
                400, "path_escape", "subfolder must be a relative path inside the folder"
            )
        segments = [s for s in raw_sub.replace("\\", "/").split("/") if s != ""]
        if len(segments) > 8 or not all(_safe_segment(s) for s in segments):
            raise _Refusal(
                400,
                "path_escape",
                "subfolder must be a relative path inside the folder: no '..', no "
                "absolute path, no hidden or empty components",
            )

    filename = spec.get("filename")
    if not _safe_segment(filename):
        raise _Refusal(
            400,
            "path_escape",
            "filename must be a plain file name with no path separators or '..'",
        )
    ext = os.path.splitext(filename)[1].lower()
    if ext not in _ALLOWED_EXTENSIONS:
        raise _Refusal(
            400,
            "extension_not_allowed",
            "only {} files can be downloaded here; '{}' is not allowed. Pickle "
            "formats (.ckpt, .pt, .pth, .bin) run code when they are loaded and "
            "are refused on purpose.".format(", ".join(_ALLOWED_EXTENSIONS), ext or filename),
        )

    headers = {}
    raw_headers = spec.get("headers")
    if raw_headers is not None:
        if not isinstance(raw_headers, dict):
            raise _Refusal(400, "bad_headers", "headers must be an object")
        for name, value in raw_headers.items():
            if not isinstance(name, str) or name.lower() not in _ALLOWED_REQUEST_HEADERS:
                raise _Refusal(
                    400,
                    "bad_headers",
                    "only these request headers may be forwarded: {}".format(
                        ", ".join(_ALLOWED_REQUEST_HEADERS)
                    ),
                )
            if (
                not isinstance(value, str)
                or not value
                or len(value) > 4096
                or any(ord(ch) < 32 or ord(ch) == 127 for ch in value)
            ):
                raise _Refusal(400, "bad_headers", "a forwarded header value is not valid")
            headers[name] = value

    return {
        "url": resolved,
        "source": url,
        "folder": folder,
        "segments": segments,
        "filename": filename,
        "ext": ext,
        "headers": headers,
    }


# --- destination -------------------------------------------------------------


def _folder_paths():
    import folder_paths  # type: ignore

    return folder_paths


def _inside(root, path):
    try:
        return os.path.commonpath([root, path]) == root
    except ValueError:  # different drives on Windows
        return False


def _resolve_destination(folder, segments, filename):
    """Where the file goes, from ComfyUI's own ``folder_paths``.

    Returns ``(root, dest_dir, dest, registered)``. ``registered`` is False when
    ComfyUI has no folder of that name and the file goes to ``models/<folder>``,
    a place custom nodes read directly but the server's model lists do not show.

    The realpath comparison is the containment guard: the lexical checks in
    ``_validate_spec`` already reject ``..``, and this additionally catches a
    symlinked subfolder that points out of the root.
    """
    fp = _folder_paths()
    name = folder
    mapper = getattr(fp, "map_legacy", None)
    if callable(mapper):
        name = mapper(folder)
    entry = getattr(fp, "folder_names_and_paths", {}).get(name)
    registered = bool(entry and entry[0])
    if registered:
        roots = [str(p) for p in entry[0]]
        # A folder can have several roots (diffusion_models is models/unet AND
        # models/diffusion_models). Prefer the one actually named after the
        # folder; otherwise ComfyUI's own first choice.
        root = next(
            (r for r in roots if os.path.basename(os.path.normpath(r)) == name), roots[0]
        )
    else:
        models_dir = getattr(fp, "models_dir", None)
        if not isinstance(models_dir, str) or not models_dir:
            raise _Refusal(
                400, "bad_folder", "'{}' is not a models folder this ComfyUI knows".format(folder)
            )
        root = os.path.join(models_dir, folder)
    root = os.path.abspath(root)
    dest_dir = os.path.join(root, *segments) if segments else root
    dest = os.path.join(dest_dir, filename)
    real_root = os.path.realpath(root)
    if not _inside(real_root, os.path.realpath(dest_dir)) or not _inside(
        real_root, os.path.realpath(dest)
    ):
        raise _Refusal(
            400,
            "path_escape",
            "that destination resolves outside the '{}' models folder".format(folder),
        )
    return root, dest_dir, dest, registered


def _free_bytes(path):
    """Free space on the volume that will hold ``path``, or None if unknowable."""
    probe = path
    while probe and not os.path.isdir(probe):
        parent = os.path.dirname(probe)
        if parent == probe:
            return None
        probe = parent
    try:
        return shutil.disk_usage(probe).free
    except OSError:
        return None


# --- partial file bookkeeping ------------------------------------------------


def _read_meta(meta_path):
    try:
        with open(meta_path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict) or data.get("writer") != _META_WRITER:
        return None
    return data


def _write_meta(meta_path, data):
    tmp = meta_path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(data, fh)
    os.replace(tmp, meta_path)


def _discard(partial, meta_path):
    for path in (partial, meta_path):
        with contextlib.suppress(OSError):
            os.remove(path)


def _resume_point(partial, meta_path, url_sha):
    """``(offset, validator)`` for a Range resume, or ``(0, None)`` to start over.

    A partial is only ever continued when OUR metadata says it is a partial of
    this same URL and the host gave a strong ETag to prove the file has not
    changed since. A ``.partial`` with no metadata of ours was not written by
    this downloader, so it is neither appended to nor deleted.
    """
    if not os.path.lexists(partial):
        with contextlib.suppress(OSError):
            os.remove(meta_path)
        return 0, None
    meta = _read_meta(meta_path)
    if meta is None or os.path.islink(partial) or not os.path.isfile(partial):
        raise _Refusal(
            409,
            "partial_conflict",
            "'{}' already exists on the host and was not left by this downloader, "
            "so it will not be overwritten. Remove it on the host, or choose "
            "another filename.".format(os.path.basename(partial)),
        )
    etag = meta.get("etag")
    try:
        size = os.path.getsize(partial)
    except OSError:
        size = 0
    if (
        size > 0
        and meta.get("url_sha256") == url_sha
        and isinstance(etag, str)
        and etag
        and not etag.startswith("W/")
    ):
        return size, etag
    return 0, None


def _sync_and_close(handle):
    with contextlib.suppress(OSError, ValueError):
        handle.flush()
        os.fsync(handle.fileno())
    with contextlib.suppress(OSError, ValueError):
        handle.close()


def _looks_like_model(ext, head, size):
    """Is ``head`` (the file's first bytes) the format ``ext`` claims?"""
    if ext == ".gguf":
        return head[:4] == b"GGUF"
    # safetensors: an 8-byte little-endian header length, then a JSON object.
    if len(head) < 9:
        return False
    header_len = int.from_bytes(head[:8], "little")
    if header_len < 2 or header_len > _SAFETENSORS_HEADER_MAX:
        return False
    if size is not None and header_len + 8 > size:
        return False
    return head[8:9] == b"{"


def _not_a_model(filename):
    return _Refusal(
        502,
        "not_a_model",
        "what the host sent for '{}' is not a file of that format (often a sign-in "
        "or error page served in its place). Nothing was saved under that "
        "name.".format(filename),
        discard_partial=True,
    )


def _place(partial, dest):
    """Give the finished file its final name WITHOUT ever replacing a file.

    A hard link fails if the name exists, atomically, which a rename does not on
    POSIX. Where links are unavailable (some network and FAT volumes) fall back
    to a checked rename; Windows' rename already refuses an existing name.
    """
    try:
        os.link(partial, dest)
    except FileExistsError:
        raise _exists_refusal(dest) from None
    except (OSError, AttributeError, NotImplementedError):
        if os.path.lexists(dest):
            raise _exists_refusal(dest) from None
        os.rename(partial, dest)
        return
    with contextlib.suppress(OSError):
        os.remove(partial)


def _exists_refusal(dest):
    return _Refusal(
        409,
        "exists",
        "'{}' already exists in that folder and will not be overwritten. Remove "
        "it on the host or choose another filename.".format(os.path.basename(dest)),
    )


# --- job registry ------------------------------------------------------------


def _view(job, full_path):
    """The public shape of a job. Never includes headers or the full URL.

    A full path only means something on this computer. Another one gets the path
    inside the models folder: comfyui-mcp shows it and reads the file name from it."""
    relative = "/".join(["models", job["folder"], *job["segments"], job["filename"]])
    return {
        "id": job["id"],
        "status": job["status"],
        "folder": job["folder"],
        "subfolder": "/".join(job["segments"]),
        "filename": job["filename"],
        "path": job["_dest"] if full_path else relative,
        "registered": job["registered"],
        "url": job["display_url"],
        "downloaded": job["downloaded"],
        "total": job["total"],
        "bytes_per_sec": job["bytes_per_sec"],
        "resumed_from": job["resumed_from"],
        "error": job["error"],
        "code": job["code"],
        "started_at": job["started_at"],
        "finished_at": job["finished_at"],
    }


def _active(job):
    return job["status"] in ("queued", "downloading")


def _remember(job):
    _JOBS[job["id"]] = job
    # Forget the oldest FINISHED jobs first; a running one is never dropped.
    for jid in [j["id"] for j in _JOBS.values() if not _active(j)]:
        if len(_JOBS) <= _MAX_REMEMBERED:
            break
        _JOBS.pop(jid, None)


def _finish(job, status, code=None, message=None):
    job["status"] = status
    job["code"] = code
    job["error"] = message
    job["bytes_per_sec"] = 0
    job["finished_at"] = time.time()
    job["_ready"].set()


def _content_range(resp):
    """``(start, total)`` from a 206's Content-Range, each None when absent."""
    raw = (resp.headers.get("Content-Range") or "").strip()
    if not raw.lower().startswith("bytes "):
        return None, None
    span, _, total = raw[6:].partition("/")
    start = span.partition("-")[0].strip()
    return (
        int(start) if start.isdigit() else None,
        int(total) if total.strip().isdigit() else None,
    )


def _http_refusal(status, sent_credentials):
    if status in (401, 403):
        return _Refusal(
            502,
            "auth_required",
            "the host answered {} for this file: it needs sign-in or an access "
            "token{}.".format(
                status,
                " (the credential sent with this request was not accepted)"
                if sent_credentials
                else " and none was sent with this request",
            ),
        )
    if status == 404:
        return _Refusal(502, "not_found", "the host answered 404: no file at that URL.")
    return _Refusal(
        502, "http_error", "the host answered HTTP {} instead of the file.".format(status)
    )


def register(routes, web, cross_origin_denial=None, same_machine=_request_is_local):
    """Register the model-download routes on ``PromptServer.instance.routes``.

    ``cross_origin_denial`` is the pack's own same-origin check (a callable taking
    the request and returning None or a reason); the root module passes it in.
    ``same_machine`` says whether the caller runs on this computer.
    """
    import aiohttp  # ComfyUI ships aiohttp
    from yarl import URL

    def _session():
        # No total timeout: a multi-GB model legitimately takes a long time. A
        # stalled socket is what gets cut off.
        timeout = aiohttp.ClientTimeout(total=None, connect=30, sock_connect=30, sock_read=120)
        connector = aiohttp.TCPConnector(resolver=_ssrf._public_only_resolver(_ip_is_public), limit=4)
        return aiohttp.ClientSession(timeout=timeout, connector=connector)

    def _error(refusal):
        return web.json_response(
            {
                "ok": False,
                "error": refusal.message,
                "code": refusal.code,
                "source": _SOURCE,
            },
            status=refusal.status,
        )

    def view(job, request):
        return _view(job, same_machine(request))

    def _gate(request, mutating):
        """The refusal response for a request that may not proceed, else None."""
        if cross_origin_denial is not None:
            reason = cross_origin_denial(request)
            if reason is not None:
                return _error(
                    _Refusal(
                        403,
                        "cross_origin",
                        "this route only answers the ComfyUI it is served from, not "
                        "another site's page",
                    )
                )
        denied = _access(request, same_machine)
        if denied is not None:
            return _error(_Refusal(403, denied[0], denied[1]))
        if mutating and request.content_type != "application/json":
            # A cross-site form or a no-cors fetch cannot send this content type
            # without a preflight the browser will not get approved, so requiring
            # it is what keeps a page the user merely visits from posting here.
            return _error(
                _Refusal(
                    415,
                    "content_type",
                    "this route requires Content-Type: application/json",
                )
            )
        return None

    async def _json_body(request, required):
        if (request.content_length or 0) > _MAX_BODY:
            raise _Refusal(413, "bad_request", "the request body is too large")
        raw = await request.read()
        if len(raw) > _MAX_BODY:
            raise _Refusal(413, "bad_request", "the request body is too large")
        if not raw.strip():
            if required:
                raise _Refusal(400, "bad_request", "a JSON request body is required")
            return {}
        try:
            return json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            raise _Refusal(400, "bad_request", "the request body is not valid JSON") from None

    async def _receive(job, resp, offset, partial, meta_path, chain):
        """Stream one accepted 200/206 response into the partial file."""
        loop = asyncio.get_running_loop()
        ctype = (resp.headers.get("Content-Type") or "").lower()
        if ctype.startswith("text/html"):
            raise _not_a_model(job["filename"])
        length = resp.content_length
        if resp.status == 206:
            total = _content_range(resp)[1]
            if total is None and length is not None:
                total = offset + length
        else:
            total = length
        encoding = (resp.headers.get("Content-Encoding") or "identity").strip().lower()
        if encoding not in ("", "identity"):
            total = None  # the declared length describes the encoded body, not the file
        cap = _max_bytes()
        if total is not None and total > cap:
            raise _Refusal(
                413,
                "too_large",
                "the file is {:.1f} GB, over this server's {:.0f} GB download limit "
                "({}).".format(total / 1024**3, cap / 1024**3, _MAX_GB_ENV),
            )
        dest_dir = os.path.dirname(job["_dest"])
        free = _free_bytes(dest_dir)
        if total is not None and free is not None and free < (total - offset) + _SPACE_MARGIN:
            raise _Refusal(
                507,
                "no_space",
                "not enough free space on the host for this file: it needs "
                "{:.1f} GB more and {:.1f} GB is free on that volume.".format(
                    (total - offset) / 1024**3, free / 1024**3
                ),
            )
        os.makedirs(dest_dir, exist_ok=True)
        if offset == 0:
            _write_meta(
                meta_path,
                {
                    "writer": _META_WRITER,
                    "url_sha256": job["_url_sha"],
                    "etag": resp.headers.get("ETag"),
                    "last_modified": resp.headers.get("Last-Modified"),
                    "total": total,
                },
            )
        job["total"] = total or 0
        job["downloaded"] = offset
        job["resumed_from"] = offset
        job["status"] = "downloading"
        job["_ready"].set()

        flags = os.O_WRONLY | os.O_CREAT | (os.O_APPEND if offset else os.O_TRUNC)
        # Never write through a symlink planted at the partial's name.
        flags |= getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
        handle = os.fdopen(os.open(partial, flags, 0o644), "ab" if offset else "wb")
        head = bytearray()
        head_checked = offset > 0  # a resumed file is checked from disk afterwards
        window_started = time.monotonic()
        window_bytes = 0
        try:
            async for chunk in resp.content.iter_chunked(_CHUNK):
                if not head_checked:
                    head += chunk[: _HEAD_BYTES - len(head)]
                    if len(head) >= _HEAD_BYTES:
                        # Fail in the first kilobyte, not after 20 GB.
                        if not _looks_like_model(job["ext"], bytes(head), total):
                            raise _not_a_model(job["filename"])
                        head_checked = True
                await loop.run_in_executor(None, handle.write, chunk)
                job["downloaded"] += len(chunk)
                if job["downloaded"] > cap:
                    raise _Refusal(
                        413,
                        "too_large",
                        "the download passed this server's {:.0f} GB limit ({}) and "
                        "was stopped.".format(cap / 1024**3, _MAX_GB_ENV),
                        discard_partial=True,
                    )
                window_bytes += len(chunk)
                elapsed = time.monotonic() - window_started
                if elapsed >= 1.0:
                    job["bytes_per_sec"] = int(window_bytes / elapsed)
                    window_started = time.monotonic()
                    window_bytes = 0
        finally:
            # In a worker thread: syncing gigabytes of dirty pages can take seconds,
            # and this loop is the one serving ComfyUI's own UI.
            await loop.run_in_executor(None, _sync_and_close, handle)

        size = os.path.getsize(partial)
        if total is not None and size != total:
            raise _Refusal(
                502,
                "incomplete",
                "the connection ended early: {} of {} bytes arrived. The partial "
                "file was kept, so asking again resumes it.".format(size, total),
            )
        with open(partial, "rb") as fh:
            on_disk_head = fh.read(_HEAD_BYTES)
        if not _looks_like_model(job["ext"], on_disk_head, size):
            raise _not_a_model(job["filename"])
        # A source can be restricted while a multi-GB transfer is in progress.
        await _check_policy(chain, discard_partial=True)
        _place(partial, job["_dest"])
        with contextlib.suppress(OSError):
            os.remove(meta_path)
        job["downloaded"] = size
        job["total"] = size

    async def _fetch(job, session):
        url0 = job["_url"]
        origin0 = _origin(url0)
        partial = job["_dest"] + _PARTIAL_SUFFIX
        meta_path = partial + _META_SUFFIX
        offset, validator = _resume_point(partial, meta_path, job["_url_sha"])
        for _attempt in range(2):
            url = url0
            chain = [job["_source"]] if job["_source"] != url0 else []
            start_over = False
            for _hop in range(_MAX_REDIRECTS + 1):
                parts = _check_url(url, "a redirect target" if url != url0 else "url")
                chain.append(url)
                await _check_policy(chain)
                _check_host(parts, redirected=url != url0)
                if not await _host_is_public(parts.hostname):
                    raise _Refusal(
                        400,
                        "private_address",
                        "'{}' does not resolve to a public internet address; this "
                        "server only downloads from public hosts.".format(parts.hostname),
                    )
                headers = dict(_BASE_HEADERS)
                send_credentials = bool(job["_headers"]) and _origin(url) == origin0
                if send_credentials:
                    # A credential belongs to the host it was issued for. After a
                    # redirect to another origin (a signed CDN link) it is dropped.
                    headers.update(job["_headers"])
                if offset > 0:
                    headers["Range"] = "bytes={}-".format(offset)
                    headers["If-Range"] = validator
                async with session.get(url, headers=headers, allow_redirects=False) as resp:
                    if resp.status in _REDIRECTS:
                        location = resp.headers.get("Location")
                        if not location:
                            raise _Refusal(
                                502, "http_error", "the host sent a redirect with no Location."
                            )
                        url = str(resp.url.join(URL(location)))
                        continue
                    if resp.status == 416 and offset > 0:
                        start_over = True
                        break
                    if resp.status == 200:
                        offset = 0  # the host declined the range: this is the whole file
                    elif resp.status == 206:
                        if offset == 0 or _content_range(resp)[0] != offset:
                            raise _Refusal(
                                502,
                                "http_error",
                                "the host answered a range request with a different "
                                "range than was asked for.",
                            )
                    else:
                        raise _http_refusal(resp.status, send_credentials)
                    await _receive(job, resp, offset, partial, meta_path, chain)
                    return
            else:
                raise _Refusal(502, "http_error", "the host redirected too many times.")
            if start_over:
                # The partial is longer than (or unrelated to) what the host has
                # now. It is ours (its metadata said so), so drop it and refetch.
                _discard(partial, meta_path)
                offset, validator = 0, None
        raise _Refusal(502, "http_error", "the host refused every range that was asked for.")

    async def _run(job):
        partial = job["_dest"] + _PARTIAL_SUFFIX
        meta_path = partial + _META_SUFFIX
        try:
            async with _session() as session:
                await _fetch(job, session)
            _finish(job, "done")
            _log.info(
                "model download finished: %s/%s (%d bytes)",
                job["folder"], job["filename"], job["downloaded"],
            )
        except asyncio.CancelledError:
            if job["_discard"]:
                _discard(partial, meta_path)
            _finish(job, "cancelled", "cancelled", "the download was cancelled.")
        except _Refusal as refusal:
            if refusal.discard_partial:
                _discard(partial, meta_path)
            _finish(job, "error", refusal.code, refusal.message)
        except Exception as error:  # network failure, disk failure, a bug
            # A dropped connection or a full disk is an ordinary outcome and gets
            # one line; only something unexpected earns a traceback. The URL is
            # never logged: a signed link carries its credential in it.
            expected = isinstance(error, (aiohttp.ClientError, asyncio.TimeoutError, OSError))
            _log.warning(
                "model download failed for %s/%s: %s",
                job["folder"],
                job["filename"],
                type(error).__name__,
                exc_info=not expected,
            )
            _finish(
                job,
                "error",
                "transfer_failed",
                "the download failed: {}. Any partial file was kept, so asking "
                "again resumes it where the host allows.".format(
                    _failure_reason(error, job)
                ),
            )

    @routes.post("/comfyui_mcp_panel/models/download")
    async def _start(request):
        refused = _gate(request, mutating=True)
        if refused is not None:
            return refused
        try:
            spec = await _validate_spec(await _json_body(request, required=True))
            root, _dest_dir, dest, registered = _resolve_destination(
                spec["folder"], spec["segments"], spec["filename"]
            )
            host = urlsplit(spec["url"]).hostname
            if not await _host_is_public(host):
                raise _Refusal(
                    400,
                    "private_address",
                    "'{}' does not resolve to a public internet address; this server "
                    "only downloads from public hosts.".format(host),
                )
            url_sha = hashlib.sha256(spec["url"].encode("utf-8")).hexdigest()
            real_dest = os.path.realpath(dest)
            for existing in reversed(list(_JOBS.values())):
                if existing["_real_dest"] != real_dest:
                    continue
                if _active(existing):
                    if existing["_url_sha"] == url_sha:
                        # The same request again (a retry, a reconnect): one writer.
                        return web.json_response(
                            dict(view(existing, request), ok=True, adopted=True)
                        )
                    raise _Refusal(
                        409,
                        "busy",
                        "another download is already writing '{}' in that "
                        "folder.".format(spec["filename"]),
                    )
                if (
                    existing["status"] == "done"
                    and existing["_url_sha"] == url_sha
                    and os.path.isfile(dest)
                    and os.path.getsize(dest) == existing["total"]
                ):
                    # Asked again after it finished (the caller lost our answer):
                    # report the result we already have instead of "exists".
                    return web.json_response(dict(view(existing, request), ok=True, adopted=True))
                break
            if os.path.lexists(dest):
                raise _exists_refusal(dest)
            if sum(1 for j in _JOBS.values() if _active(j)) >= _MAX_ACTIVE:
                raise _Refusal(
                    429,
                    "too_many",
                    "{} downloads are already running on this server; wait for one "
                    "to finish.".format(_MAX_ACTIVE),
                )
        except _Refusal as refusal:
            return _error(refusal)

        job = {
            "id": secrets.token_hex(8),
            "status": "queued",
            "folder": spec["folder"],
            "segments": spec["segments"],
            "filename": spec["filename"],
            "ext": spec["ext"],
            "registered": registered,
            "display_url": _display_url(spec["url"]),
            "downloaded": 0,
            "total": 0,
            "bytes_per_sec": 0,
            "resumed_from": 0,
            "error": None,
            "code": None,
            "started_at": time.time(),
            "finished_at": None,
            "_url": spec["url"],
            "_source": spec["source"],
            "_url_sha": url_sha,
            "_headers": spec["headers"],
            "_root": root,
            "_dest": dest,
            "_real_dest": real_dest,
            "_discard": False,
            "_ready": asyncio.Event(),
        }
        _remember(job)
        job["_task"] = asyncio.ensure_future(_run(job))
        # Wait briefly for the upstream's first answer so a wrong URL, a missing
        # token or an oversized file is the START result, not a surprise later.
        with contextlib.suppress(asyncio.TimeoutError):
            await asyncio.wait_for(job["_ready"].wait(), _START_WAIT_S)
        return web.json_response(dict(view(job, request), ok=True, adopted=False), status=202)

    @routes.get("/comfyui_mcp_panel/models/download/{id}")
    async def _status(request):
        refused = _gate(request, mutating=False)
        if refused is not None:
            return refused
        job = _JOBS.get(request.match_info.get("id", ""))
        if job is None:
            return _error(
                _Refusal(
                    404,
                    "unknown_download",
                    "no download with that id is known to this ComfyUI process (it "
                    "forgets them when it restarts).",
                )
            )
        return web.json_response(dict(view(job, request), ok=True))

    @routes.get("/comfyui_mcp_panel/models/downloads")
    async def _list(request):
        refused = _gate(request, mutating=False)
        if refused is not None:
            return refused
        return web.json_response({"ok": True, "downloads": [view(j, request) for j in _JOBS.values()]})

    @routes.post("/comfyui_mcp_panel/models/download/{id}/cancel")
    async def _cancel(request):
        refused = _gate(request, mutating=True)
        if refused is not None:
            return refused
        job = _JOBS.get(request.match_info.get("id", ""))
        if job is None:
            return _error(
                _Refusal(404, "unknown_download", "no download with that id is known here.")
            )
        try:
            body = await _json_body(request, required=False)
        except _Refusal as refusal:
            return _error(refusal)
        discard = isinstance(body, dict) and body.get("discard") is True
        was_active = _active(job)
        if was_active:
            job["_discard"] = discard
            job["_task"].cancel()
            with contextlib.suppress(asyncio.TimeoutError, asyncio.CancelledError):
                await asyncio.wait_for(asyncio.shield(job["_task"]), 10)
        elif discard and job["status"] != "done":
            partial = job["_dest"] + _PARTIAL_SUFFIX
            _discard(partial, partial + _META_SUFFIX)
        return web.json_response(dict(view(job, request), ok=True, cancelled=was_active))
