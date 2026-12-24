"""Media Manager: browse ComfyUI's output/input folders, move files to a
restorable trash, restore them, and empty the trash.

Why this exists. ComfyUI has no HTTP route that removes an output file. Its
Assets API (``DELETE /api/assets/{id}``) only hides the database record; the
file stays on disk. Bad renders pile up and the only remedy was a file manager
on the ComfyUI host, which a remote box does not offer.

Routes (all under ``/comfyui_mcp_panel/media``):
  GET  /list          ``?dir=output|input|trash`` plus optional filters
                      (``q`` filename substring, ``subfolder``, ``kind``
                      image|video|other, ``since``/``until`` epoch seconds,
                      ``offset``/``limit``). Newest first.
  POST /trash         ``{"items": [{"root": "output", "path": "a/b.png"}],
                      "dry_run": false}``. Each file is MOVED to
                      ``<root>/.cmcp-trash/<stamp>/<path>``; nothing is deleted.
  POST /restore       ``{"items": [{"root", "stamp", "path"}], "dry_run"}``.
                      Moves a trashed file back to where it came from; an
                      existing file there is never overwritten.
  POST /empty-trash   ``{"items": [...]}`` (omit for everything). The ONLY
                      route that deletes. Browser-only: it must carry this
                      page's own Origin, so the agent's HTTP client (which
                      sends none) cannot empty the trash.

Every rule below is a refusal by default, because this is a write-to-disk
endpoint on a server with no authentication of its own:

  * A path is a relative POSIX path inside one of ComfyUI's own roots
    (``folder_paths``: output, input, temp). Absolute paths, drive prefixes,
    backslashes, ``..``/``.`` segments and NUL bytes are refused.
  * The real path of the file AND of its parent directory must stay inside the
    real path of the root, so a symlinked file or folder cannot lead out of it.
    Symlinks themselves are never moved.
  * POSTs must declare ``Content-Type: application/json`` and must not come
    from a foreign browser origin (the pack's own same-origin check, passed in
    by the root module).
  * Another computer needs the owner's leave: a program there for trash and
    restore, and this page there for empty-trash (``COMFYUI_MCP_MEDIA_TRASH=1`` in
    ComfyUI's environment). From this page, trash and restore work anywhere.
  * A batch is capped at ``_MAX_BATCH`` files and every file gets its own
    result (moved / missing / refused + reason), so one bad entry never hides
    what happened to the rest.

Files under ``temp/`` (videos a node wrote with "save output" off) can be
trashed too, but their trash lives in ``temp/.cmcp-trash`` and ComfyUI clears
the whole temp folder when it starts, so it does not survive a restart.

After a move, the matching ComfyUI Assets records are soft-deleted when the
assets feature is on (best effort; see ``_forget_assets``), so ``/api/assets``
does not list files that are no longer there. A restored file is picked up
again by the assets scanner's next sync, which clears ``deleted_at`` for a
reference whose file is back on disk.
"""

import asyncio
import calendar
import errno
import json
import logging
import os
import re
import secrets
import shutil
import stat
import time
from pathlib import PurePosixPath, PureWindowsPath

_log = logging.getLogger("comfyui_mcp_panel.media")

# Bumped when the request/response contract changes incompatibly. Clients read
# it from ``capability()`` (advertised on the pack's version route).
API_VERSION = 1

_SOURCE = "comfyui-mcp-panel"

TRASH_DIR = ".cmcp-trash"
ROOTS = ("output", "input", "temp")
_MAX_BATCH = 1000
_MAX_BODY = 1024 * 1024
_MAX_PATH = 1024
_MAX_LIST = 5000
_DEFAULT_LIST = 500
# A hard ceiling on one directory walk, so a pathological folder cannot hold the
# event loop for minutes. The listing says ``truncated`` when it is reached.
_MAX_SCAN = 200000

_STAMP_RE = re.compile(r"^\d{8}-\d{6}-[0-9a-f]{6}$")

IMAGE_EXT = (".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".avif", ".tif", ".tiff")
VIDEO_EXT = (".mp4", ".webm", ".mov", ".mkv", ".m4v", ".avi")


class _Refusal(Exception):
    """A request or file this module declines: ``code`` for a client to branch
    on, ``message`` for a person to read."""

    def __init__(self, status, code, message):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


def capability():
    """What the pack's version route advertises for this feature."""
    return {"api": API_VERSION, "max_batch": _MAX_BATCH, "trash_dir": TRASH_DIR}


def kind_of(name):
    low = name.lower()
    if low.endswith(IMAGE_EXT):
        return "image"
    if low.endswith(VIDEO_EXT):
        return "video"
    return "other"


# --- roots -------------------------------------------------------------------


def _folder_paths():
    import folder_paths  # type: ignore

    return folder_paths


def _root_dir(root):
    """The configured directory for ``root`` (not yet resolved)."""
    fp = _folder_paths()
    if root == "output":
        return fp.get_output_directory()
    if root == "input":
        return fp.get_input_directory()
    if root == "temp":
        return fp.get_temp_directory()
    raise _Refusal(400, "bad_root", "root must be one of: {}".format(", ".join(ROOTS)))


def _root_real(root):
    return os.path.realpath(_root_dir(root))


def _inside(root, path):
    """True when ``path`` is ``root`` or below it. Both must be real paths."""
    try:
        return os.path.commonpath([root, path]) == root
    except ValueError:  # different drives on Windows
        return False


def _segments(rel):
    """Split a client-supplied relative path into safe components, or refuse."""
    if not isinstance(rel, str) or not rel:
        raise _Refusal(400, "bad_path", "path must be a non-empty string")
    if len(rel) > _MAX_PATH:
        raise _Refusal(400, "bad_path", "path is too long")
    if "\x00" in rel or "\\" in rel:
        raise _Refusal(400, "bad_path", "path must use forward slashes and no NUL bytes")
    if PurePosixPath(rel).is_absolute():
        raise _Refusal(400, "absolute_path", "absolute paths are refused; send a path relative to the folder")
    win = PureWindowsPath(rel)
    if win.drive or win.root:
        raise _Refusal(400, "absolute_path", "drive-qualified paths are refused")
    parts = rel.split("/")
    for part in parts:
        if part in ("", ".", ".."):
            raise _Refusal(400, "traversal", "empty, '.' and '..' path segments are refused")
    return parts


def _check_dir_chain(root_real, parent):
    """The real path of ``parent`` must stay inside ``root_real``."""
    if not _inside(root_real, os.path.realpath(parent)):
        raise _Refusal(403, "outside_root", "the path leads outside the folder (symlinked directory)")


def _resolve_file(root_real, parts):
    """The absolute path of an existing regular file at ``parts`` under
    ``root_real``, after every containment check. Raises _Refusal."""
    candidate = os.path.join(root_real, *parts)
    parent = os.path.dirname(candidate)
    _check_dir_chain(root_real, parent)
    try:
        st = os.lstat(candidate)
    except FileNotFoundError:
        raise _Refusal(404, "missing", "no such file") from None
    except OSError as exc:
        raise _Refusal(404, "missing", "cannot read the file: {}".format(exc.strerror or "unreadable")) from None
    if stat.S_ISLNK(st.st_mode):
        raise _Refusal(403, "symlink", "symlinks are not moved")
    if not stat.S_ISREG(st.st_mode):
        raise _Refusal(400, "not_a_file", "not a regular file")
    if not _inside(root_real, os.path.realpath(candidate)):
        raise _Refusal(403, "outside_root", "the file resolves outside the folder")
    return candidate, st


def _ensure_dir(root_real, directory):
    """Create ``directory`` (below ``root_real``) without ever creating anything
    through a symlink that leads out: the deepest EXISTING ancestor is checked
    before a single directory is made, and the result is checked again after."""
    existing = directory
    while not os.path.lexists(existing):
        parent = os.path.dirname(existing)
        if parent == existing:
            break
        existing = parent
    _check_dir_chain(root_real, existing)
    os.makedirs(directory, exist_ok=True)
    _check_dir_chain(root_real, directory)


def _trash_root(root_real, create):
    """``<root>/.cmcp-trash``, refusing one that is a symlink or leads elsewhere."""
    path = os.path.join(root_real, TRASH_DIR)
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        if not create:
            return None
        os.makedirs(path, exist_ok=True)
        st = os.lstat(path)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        raise _Refusal(403, "trash_unsafe", "{} is not a plain directory".format(TRASH_DIR))
    if not _inside(root_real, os.path.realpath(path)):
        raise _Refusal(403, "trash_unsafe", "{} leads outside the folder".format(TRASH_DIR))
    return path


def _new_stamp():
    return "{}-{}".format(time.strftime("%Y%m%d-%H%M%S", time.gmtime()), secrets.token_hex(3))


def _stamp_time(stamp):
    try:
        return float(calendar.timegm(time.strptime(stamp[:15], "%Y%m%d-%H%M%S")))
    except (ValueError, OverflowError):
        return None


def _move(src, dest):
    """Rename when possible; copy-then-remove across devices (shutil.move)."""
    try:
        os.replace(src, dest)
    except OSError as exc:
        if exc.errno != errno.EXDEV:  # a mount point inside the folder
            raise
        shutil.move(src, dest)


# --- listing -----------------------------------------------------------------


def _walk(base, rel_prefix=""):
    """Yield ``(relpath, DirEntry)`` for regular files under ``base``. Symlinks
    (files or directories) are never followed; hidden names are skipped, which
    also keeps ``.cmcp-trash`` out of a live listing."""
    stack = [(base, rel_prefix)]
    count = 0
    while stack:
        current, rel = stack.pop()
        try:
            entries = list(os.scandir(current))
        except OSError as exc:
            _log.debug("media: cannot list %s: %s", current, exc)
            continue
        for entry in entries:
            if entry.name.startswith("."):
                continue
            child = "{}/{}".format(rel, entry.name) if rel else entry.name
            try:
                if entry.is_dir(follow_symlinks=False):
                    stack.append((entry.path, child))
                    continue
                if not entry.is_file(follow_symlinks=False):
                    continue
            except OSError:
                continue
            count += 1
            if count > _MAX_SCAN:
                return
            yield child, entry


def _live_item(root, rel, entry):
    try:
        st = entry.stat(follow_symlinks=False)
    except OSError:
        return None
    sub, _, name = rel.rpartition("/")
    return {
        "id": "{}:{}".format(root, rel),
        "root": root,
        "path": rel,
        "name": name,
        "subfolder": sub,
        "size": st.st_size,
        "mtime": st.st_mtime,
        "kind": kind_of(name),
    }


def list_live(root, include_temp_videos=False):
    items = []
    roots = [root]
    if include_temp_videos and root == "output":
        roots.append("temp")
    for r in roots:
        try:
            base = _root_real(r)
        except Exception as exc:  # folder_paths missing a directory
            _log.debug("media: no %s directory: %s", r, exc)
            continue
        for rel, entry in _walk(base):
            item = _live_item(r, rel, entry)
            if item is None:
                continue
            if r == "temp" and item["kind"] != "video":
                continue
            items.append(item)
    return items


def _staged_input_bytes():
    """Measure the upload destination without a full input-library scan.

    The general listing skips hidden files and unreadable paths and silently
    stops at the scan cap. None of these should grant space for a new upload.
    """
    base = os.path.join(_root_real("input"), "_panel_staged")
    try:
        info = os.lstat(base)
    except FileNotFoundError:
        return 0

    def is_link(st):
        # Junctions on Windows are directories, even with follow_symlinks=False.
        return stat.S_ISLNK(st.st_mode) or bool(
            getattr(st, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
        )

    if not stat.S_ISDIR(info.st_mode) or is_link(info):
        raise _Refusal(409, "unsafe_staging", "input/_panel_staged must be a regular directory")
    pending = [base]
    count = used = 0
    while pending:
        with os.scandir(pending.pop()) as entries:
            for entry in entries:
                count += 1
                if count > _MAX_SCAN:
                    raise _Refusal(409, "staging_limit", "too many entries to measure input/_panel_staged")
                info = entry.stat(follow_symlinks=False)
                if is_link(info):
                    raise _Refusal(409, "unsafe_staging", "input/_panel_staged contains a link")
                if stat.S_ISDIR(info.st_mode):
                    pending.append(entry.path)
                elif stat.S_ISREG(info.st_mode):
                    used += info.st_size
    return used


def list_trash():
    items = []
    for r in ROOTS:
        try:
            base = _root_real(r)
            troot = _trash_root(base, create=False)
        except _Refusal as exc:
            _log.warning("media: skipping %s trash: %s", r, exc.message)
            continue
        except Exception as exc:
            _log.debug("media: no %s directory: %s", r, exc)
            continue
        if troot is None:
            continue
        try:
            stamps = [e for e in os.scandir(troot) if e.is_dir(follow_symlinks=False)]
        except OSError:
            continue
        for stamp_entry in stamps:
            stamp = stamp_entry.name
            if not _STAMP_RE.match(stamp):
                continue
            trashed_at = _stamp_time(stamp)
            for rel, entry in _walk(stamp_entry.path):
                item = _live_item(r, rel, entry)
                if item is None:
                    continue
                item["id"] = "{}:{}/{}".format(r, stamp, rel)
                item["stamp"] = stamp
                item["trashed_at"] = trashed_at
                # Where /view finds it: <root>/.cmcp-trash/<stamp>/<subfolder>/<name>.
                item["view_subfolder"] = "/".join(
                    p for p in (TRASH_DIR, stamp, item["subfolder"]) if p
                )
                items.append(item)
    return items


def _num(value):
    if value in (None, ""):
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        raise _Refusal(400, "bad_request", "since/until must be epoch seconds") from None


def filter_items(items, q=None, subfolder=None, kind=None, since=None, until=None):
    """The server-side twin of web/js/lib/media-select.js ``filterItems``."""
    needle = (q or "").strip().lower()
    out = []
    for it in items:
        if needle and needle not in it["path"].lower():
            continue
        if subfolder is not None and subfolder != "*":
            if it["subfolder"] != subfolder and not it["subfolder"].startswith(subfolder + "/"):
                continue
        if kind and kind != "all" and it["kind"] != kind:
            continue
        when = it.get("trashed_at") or it["mtime"]
        if since is not None and when < since:
            continue
        if until is not None and when > until:
            continue
        out.append(it)
    out.sort(key=lambda i: (i.get("trashed_at") or i["mtime"]), reverse=True)
    return out


# --- moves -------------------------------------------------------------------


def _norm_live(entry):
    if isinstance(entry, str):
        return {"root": "output", "path": entry}
    if not isinstance(entry, dict):
        raise _Refusal(400, "bad_request", "each item must be a path string or {root, path}")
    return {"root": entry.get("root") or "output", "path": entry.get("path")}


def trash_one(entry, stamp, dry_run=False):
    """Move one live file into the trash. Always returns a result dict."""
    result = {"root": None, "path": None}
    try:
        spec = _norm_live(entry)
        result.update(spec)
        if spec["root"] not in ROOTS:
            raise _Refusal(400, "bad_root", "root must be one of: {}".format(", ".join(ROOTS)))
        parts = _segments(spec["path"])
        if parts[0] == TRASH_DIR:
            raise _Refusal(400, "in_trash", "that file is already in the trash")
        root_real = _root_real(spec["root"])
        src, st = _resolve_file(root_real, parts)
        result["size"] = st.st_size
        if dry_run:
            result["status"] = "would_move"
            return result
        troot = _trash_root(root_real, create=True)
        dest = os.path.join(troot, stamp, *parts)
        _ensure_dir(troot, os.path.dirname(dest))
        if os.path.lexists(dest):
            raise _Refusal(409, "exists", "a trashed file with that name already exists")
        _move(src, dest)
        result["status"] = "moved"
        result["stamp"] = stamp
        result["trash_id"] = "{}:{}/{}".format(spec["root"], stamp, spec["path"])
        result["_abs"] = src
        return result
    except _Refusal as exc:
        status = "missing" if exc.code == "missing" else "refused"
        result.update({"status": status, "code": exc.code, "reason": exc.message})
        return result
    except OSError as exc:
        result.update({"status": "refused", "code": "os_error", "reason": exc.strerror or "the file could not be changed"})
        return result


def _norm_trashed(entry):
    if isinstance(entry, str):
        root, sep, rest = entry.partition(":")
        stamp, sep2, path = rest.partition("/")
        if not sep or not sep2:
            raise _Refusal(400, "bad_request", "a trash id is '<root>:<stamp>/<path>'")
        return {"root": root, "stamp": stamp, "path": path}
    if not isinstance(entry, dict):
        raise _Refusal(400, "bad_request", "each item must be a trash id or {root, stamp, path}")
    return {"root": entry.get("root") or "output", "stamp": entry.get("stamp"), "path": entry.get("path")}


def _resolve_trashed(spec):
    if spec["root"] not in ROOTS:
        raise _Refusal(400, "bad_root", "root must be one of: {}".format(", ".join(ROOTS)))
    if not isinstance(spec["stamp"], str) or not _STAMP_RE.match(spec["stamp"]):
        raise _Refusal(400, "bad_stamp", "stamp is not a trash batch name")
    parts = _segments(spec["path"])
    root_real = _root_real(spec["root"])
    troot = _trash_root(root_real, create=False)
    if troot is None:
        raise _Refusal(404, "missing", "the trash is empty")
    batch = os.path.join(troot, spec["stamp"])
    return root_real, troot, batch, parts


def restore_one(entry, dry_run=False):
    result = {"root": None, "stamp": None, "path": None}
    try:
        spec = _norm_trashed(entry)
        result.update(spec)
        root_real, troot, batch, parts = _resolve_trashed(spec)
        _check_dir_chain(troot, batch)
        src, st = _resolve_file(batch, parts)
        dest = os.path.join(root_real, *parts)
        if os.path.lexists(dest):
            raise _Refusal(409, "exists", "a file already exists where this one came from")
        result["size"] = st.st_size
        if dry_run:
            result["status"] = "would_restore"
            return result
        _ensure_dir(root_real, os.path.dirname(dest))
        _move(src, dest)
        _prune_empty(os.path.dirname(src), troot)
        result["status"] = "restored"
        return result
    except _Refusal as exc:
        status = "missing" if exc.code == "missing" else "refused"
        result.update({"status": status, "code": exc.code, "reason": exc.message})
        return result
    except OSError as exc:
        result.update({"status": "refused", "code": "os_error", "reason": exc.strerror or "the file could not be changed"})
        return result


def _prune_empty(directory, stop):
    """Remove empty directories from ``directory`` up to (not including) ``stop``."""
    current = directory
    while _inside(stop, current) and current != stop:
        try:
            os.rmdir(current)
        except OSError:
            return
        current = os.path.dirname(current)


def delete_one(entry):
    """Permanently delete one trashed file. Only empty-trash reaches this."""
    result = {"root": None, "stamp": None, "path": None}
    try:
        spec = _norm_trashed(entry)
        result.update(spec)
        _root, troot, batch, parts = _resolve_trashed(spec)
        _check_dir_chain(troot, batch)
        target, st = _resolve_file(batch, parts)
        os.unlink(target)
        _prune_empty(os.path.dirname(target), troot)
        result.update({"status": "deleted", "size": st.st_size})
        return result
    except _Refusal as exc:
        status = "missing" if exc.code == "missing" else "refused"
        result.update({"status": status, "code": exc.code, "reason": exc.message})
        return result
    except OSError as exc:
        result.update({"status": "refused", "code": "os_error", "reason": exc.strerror or "the file could not be changed"})
        return result


# --- ComfyUI Assets ----------------------------------------------------------


def _assets_enabled():
    try:
        from comfy.cli_args import args  # type: ignore
    except Exception:
        return False
    return bool(getattr(args, "enable_assets", False))


def _forget_assets(paths):
    """Soft-delete the Assets references for files that were just moved.

    Best effort, through the same service call ``DELETE /api/assets/{id}``
    makes. Returns a small status dict for the response; never raises."""
    if not paths:
        return {"status": "none"}
    if not _assets_enabled():
        return {"status": "disabled"}
    try:
        from app.assets.database.queries import get_reference_by_file_path  # type: ignore
        from app.assets.services import delete_asset_reference  # type: ignore
        from app.database.db import create_session  # type: ignore
    except Exception as exc:
        _log.info("media: assets cleanup unavailable on this ComfyUI: %s", exc)
        return {"status": "unavailable"}
    removed = 0
    try:
        for path in paths:
            candidates = {os.path.abspath(path)}
            with create_session() as session:
                refs = []
                for candidate in candidates:
                    ref = get_reference_by_file_path(session, candidate)
                    if ref is not None and getattr(ref, "deleted_at", None) is None:
                        refs.append((str(ref.id), ref.owner_id or ""))
            for ref_id, owner in refs:
                if delete_asset_reference(ref_id, owner, delete_content_if_orphan=False):
                    removed += 1
    except Exception as exc:
        _log.warning("media: assets cleanup stopped: %s", exc)
        return {"status": "partial", "removed": removed}
    return {"status": "removed", "removed": removed}


def _abs_variants(root, abs_real):
    """The trashed file's path as the assets scanner would have recorded it:
    under the CONFIGURED folder (abspath, not realpath)."""
    out = [abs_real]
    try:
        configured = os.path.abspath(_root_dir(root))
        real = _root_real(root)
        if configured != real and _inside(real, abs_real):
            out.append(os.path.join(configured, os.path.relpath(abs_real, real)))
    except Exception as exc:
        _log.debug("media: cannot map %s to its configured folder: %s", abs_real, exc)
    return out


# --- routes ------------------------------------------------------------------


_OPT_IN_ENV = "COMFYUI_MCP_MEDIA_TRASH"


def _owner_allows():
    return (os.environ.get(_OPT_IN_ENV) or "").strip().lower() in ("1", "true", "yes", "on")


def _opt_in_refusal(what):
    return _Refusal(
        403,
        "opt_in_required",
        "{what} To allow it, set {env}=1 in the environment ComfyUI starts with and restart "
        "ComfyUI. On a pod, add it to the pod's environment variables. With Docker, start the "
        "container with -e {env}=1. Everyone who can reach this ComfyUI can do it "
        "then.".format(what=what, env=_OPT_IN_ENV),
    )


# comfyui-mcp hands the first one to the agent, so it says what to tell the user. The
# Media view shows the second one.
_AGENT_REFUSAL = (
    "Nothing was moved: this ComfyUI doesn't let an agent on another computer use the trash. "
    "Tell the user this: they can move and restore files themselves in the panel's Media view."
)
_EMPTY_REFUSAL = (
    "Nothing was deleted: this ComfyUI doesn't let another computer empty the trash. It works in "
    "a browser on ComfyUI's own computer, unless ComfyUI runs in Docker."
)


def register(routes, web, cross_origin_denial=None, private_denial=None, same_machine=None):
    """Register the Media Manager routes on ``PromptServer.instance.routes``.

    The root module passes in the pack's own checks. The two denials take the
    request and return None or a reason; ``private_denial`` also refuses a program
    on another computer. ``same_machine`` says whether the caller runs on this
    computer. Without the last two, every caller needs the owner's setting.
    """

    def _needs_setting(allowed):
        return not allowed and not _owner_allows()

    def _error(refusal):
        return web.json_response(
            {"ok": False, "error": refusal.message, "code": refusal.code, "source": _SOURCE},
            status=refusal.status,
        )

    def _gate(request, mutating):
        if cross_origin_denial is not None and cross_origin_denial(request) is not None:
            return _error(
                _Refusal(
                    403,
                    "cross_origin",
                    "this route only answers the ComfyUI it is served from, not another site's page",
                )
            )
        if mutating and request.content_type != "application/json":
            return _error(
                _Refusal(415, "content_type", "this route requires Content-Type: application/json")
            )
        return None

    async def _json_body(request):
        if (request.content_length or 0) > _MAX_BODY:
            raise _Refusal(413, "bad_request", "the request body is too large")
        raw = await request.read()
        if len(raw) > _MAX_BODY:
            raise _Refusal(413, "bad_request", "the request body is too large")
        if not raw.strip():
            return {}
        try:
            body = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            raise _Refusal(400, "bad_request", "the request body is not valid JSON") from None
        if not isinstance(body, dict):
            raise _Refusal(400, "bad_request", "the request body must be a JSON object")
        return body

    def _items(body, required=True):
        items = body.get("items")
        if items is None:
            items = body.get("paths")
        if items is None and not required:
            return None
        if not isinstance(items, list) or not items:
            raise _Refusal(400, "bad_request", "items must be a non-empty list")
        if len(items) > _MAX_BATCH:
            raise _Refusal(
                413,
                "too_many",
                "at most {} files per request (got {}); send them in batches".format(_MAX_BATCH, len(items)),
            )
        return items

    def _tally(results):
        counts = {}
        for r in results:
            counts[r["status"]] = counts.get(r["status"], 0) + 1
        return counts

    @routes.get("/comfyui_mcp_panel/media/list")
    async def _list(request):
        refused = _gate(request, mutating=False)
        if refused is not None:
            return refused
        query = request.rel_url.query
        try:
            which = query.get("dir", "output")
            if query.get("stage_usage") == "1":
                if which != "input" or query.get("subfolder") != "_panel_staged":
                    raise _Refusal(400, "bad_request", "stage_usage only measures input/_panel_staged")
                try:
                    used = await asyncio.to_thread(_staged_input_bytes)
                except OSError:
                    raise _Refusal(409, "staging_unreadable", "cannot measure input/_panel_staged") from None
                return web.json_response(
                    {"ok": True, "api": API_VERSION, "dir": which, "total_bytes": used},
                    headers={"Cache-Control": "no-store"},
                )
            if which == "trash":
                items = list_trash()
            elif which in ("output", "input"):
                items = list_live(which, include_temp_videos=query.get("include_temp", "1") != "0")
            else:
                raise _Refusal(400, "bad_root", "dir must be output, input or trash")
            subfolders = sorted({i["subfolder"] for i in items})
            items = filter_items(
                items,
                q=query.get("q"),
                subfolder=query.get("subfolder"),
                kind=query.get("kind"),
                since=_num(query.get("since")),
                until=_num(query.get("until")),
            )
            try:
                offset = max(0, int(query.get("offset", "0")))
                limit = min(_MAX_LIST, max(1, int(query.get("limit", str(_DEFAULT_LIST)))))
            except ValueError:
                raise _Refusal(400, "bad_request", "offset/limit must be integers") from None
        except _Refusal as exc:
            return _error(exc)
        page = items[offset:offset + limit]
        return web.json_response(
            {
                "ok": True,
                "api": API_VERSION,
                "dir": which,
                "total": len(items),
                "total_bytes": sum(i["size"] for i in items),
                "offset": offset,
                "limit": limit,
                "items": page,
                "subfolders": subfolders,
            },
            headers={"Cache-Control": "no-store"},
        )

    def _move_gate(request):
        refused = _gate(request, mutating=True)
        if refused is None and _needs_setting(private_denial is not None and private_denial(request) is None):
            refused = _error(_opt_in_refusal(_AGENT_REFUSAL))
        return refused

    @routes.post("/comfyui_mcp_panel/media/trash")
    async def _trash(request):
        refused = _move_gate(request)
        if refused is not None:
            return refused
        try:
            body = await _json_body(request)
            items = _items(body)
        except _Refusal as exc:
            return _error(exc)
        dry_run = body.get("dry_run") is True
        stamp = _new_stamp()
        results = [trash_one(entry, stamp, dry_run=dry_run) for entry in items]
        moved = []
        for r in results:
            abs_path = r.pop("_abs", None)
            if abs_path:
                moved.extend(_abs_variants(r["root"], abs_path))
        assets = {"status": "dry_run"} if dry_run else _forget_assets(moved)
        return web.json_response(
            {
                "ok": True,
                "dry_run": dry_run,
                "stamp": None if dry_run else stamp,
                "counts": _tally(results),
                "results": results,
                "assets": assets,
            }
        )

    @routes.post("/comfyui_mcp_panel/media/restore")
    async def _restore(request):
        refused = _move_gate(request)
        if refused is not None:
            return refused
        try:
            body = await _json_body(request)
            items = _items(body)
        except _Refusal as exc:
            return _error(exc)
        dry_run = body.get("dry_run") is True
        results = [restore_one(entry, dry_run=dry_run) for entry in items]
        return web.json_response(
            {"ok": True, "dry_run": dry_run, "counts": _tally(results), "results": results}
        )

    @routes.post("/comfyui_mcp_panel/media/empty-trash")
    async def _empty(request):
        refused = _gate(request, mutating=True)
        if refused is not None:
            return refused
        # UI-only. The same-origin check above lets a request with NO Origin
        # through (a script on the host is not a cross-site page), which is
        # right for trash/restore but not for the one route that deletes: the
        # agent's HTTP client sends no Origin, and it must not be able to empty
        # the trash. Require the browser's own same-origin declaration.
        headers = getattr(request, "headers", None) or {}
        if not (headers.get("Origin") or headers.get("Referer")):
            return _error(
                _Refusal(
                    403,
                    "ui_only",
                    "emptying the trash is only available from the Media Manager in the ComfyUI page",
                )
            )
        if _needs_setting(same_machine is not None and same_machine(request)):
            return _error(_opt_in_refusal(_EMPTY_REFUSAL))
        try:
            body = await _json_body(request)
            items = _items(body, required=False)
        except _Refusal as exc:
            return _error(exc)
        if items is None:
            items = [i["id"] for i in list_trash()]
        results = [delete_one(entry) for entry in items]
        return web.json_response({"ok": True, "counts": _tally(results), "results": results})
