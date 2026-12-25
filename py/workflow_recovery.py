"""Conditional, same-user recovery after an in-place userdata POST failed.

The filename travels in JSON. The browser and server both check the old
file, and the browser verifies the new one through ComfyUI's userdata API.
This endpoint cannot create, rename or delete a workflow.
"""

import asyncio
import hashlib
import json
import os
import stat
import tempfile
import threading

_MAX_GRAPH = 16 * 1024 * 1024
_MAX_BODY = 2 * _MAX_GRAPH + 4096


def _target(manager, request, name):
    if not isinstance(name, str) or len(name) > 2048 or not name.endswith(".json"):
        return None
    parts = name.split("/")
    if len(parts) < 2 or parts[0] != "workflows":
        return None
    if any(not part or part in (".", "..") or part.endswith((" ", ".")) for part in parts):
        return None
    if any(ord(c) < 32 or c in "\\:%" for c in name):
        return None
    # Resolve both paths with the caller's Comfy-User. Never fall back to
    # the default user's directory if the server rejects this user.
    root = manager.get_request_user_filepath(request, None, create_dir=False)
    path = manager.get_request_user_filepath(request, name, create_dir=False)
    if not root or not path or path != os.path.join(root, *parts):
        return None
    return root, parts


def _existing(root, parts):
    path = root
    for part in parts:
        path = os.path.join(path, part)
        entry = os.lstat(path)
        if stat.S_ISLNK(entry.st_mode) or getattr(entry, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise ValueError("link")
    if not stat.S_ISREG(entry.st_mode) or entry.st_nlink != 1 or entry.st_size > _MAX_GRAPH:
        raise ValueError("not a single regular workflow")
    return path, (entry.st_dev, entry.st_ino, entry.st_size, entry.st_mtime_ns, entry.st_ctime_ns)


def _graph(content):
    graph = json.loads(content)
    if not isinstance(graph, dict) or not all(isinstance(graph.get(k), list) for k in ("nodes", "links")):
        raise ValueError("invalid workflow")
    extra = graph.get("extra")
    stamp = extra.get("comfyui_mcp") if isinstance(extra, dict) else None
    return stamp.get("workflow_uuid") if isinstance(stamp, dict) else None


def _recover(target, baseline, text):
    data = text.encode("utf-8")
    if len(data) > _MAX_GRAPH:
        return 413
    new_id = _graph(data)
    path, before = _existing(*target)
    with open(path, "rb") as existing:
        current = existing.read(_MAX_GRAPH + 1)
    if current == data:
        return 200
    if hashlib.sha256(current).hexdigest() != baseline:
        return 409
    old_id = _graph(current)
    if old_id and old_id != new_id:
        return 409

    # Prepare a complete replacement beside the file. Recheck the original
    # after the slow work, including directory links and changes by other tabs.
    scratch = None
    try:
        with tempfile.NamedTemporaryFile(dir=os.path.dirname(path), delete=False) as out:
            scratch = out.name
            out.write(data)
            out.flush()
            os.fsync(out.fileno())
        if _existing(*target) != (path, before):
            return 409
        os.replace(scratch, path)
        scratch = None
        return 200
    finally:
        if scratch:
            try:
                os.unlink(scratch)
            except FileNotFoundError:
                pass


# The code is for programs, the sentence for people. Keep both.
_REFUSED = {
    "saved": False,
    "error": "cross_origin_denied",
    "message": "Refused, nothing was saved: this endpoint only answers the ComfyUI page it was served from, "
               "and only when the browser confirms that. Browsers do so over https and on ComfyUI's own "
               "computer (localhost), not over plain http from another computer.",
}


def register(routes, web, manager, cross_origin_denial):
    if not callable(getattr(manager, "get_request_user_filepath", None)):
        return
    # Keep the check and replacement serialized even if the browser drops
    # the response and aiohttp cancels the awaiting request handler.
    lock = threading.Lock()

    def guarded_recovery(target, baseline, text):
        with lock:
            return _recover(target, baseline, text)

    @routes.post("/comfyui_mcp_panel/workflow/recover-save")
    async def recover_save(request):
        headers = request.headers
        if not headers.get("Origin") or headers.get("Sec-Fetch-Site") != "same-origin" or cross_origin_denial(request):
            return web.json_response(_REFUSED, status=403)
        if request.content_type != "application/json" or headers.get("Content-Encoding"):
            return web.Response(status=415)
        if not request.content_length or request.content_length > _MAX_BODY:
            return web.Response(status=413)
        try:
            payload = json.loads(await request.read())
            if not isinstance(payload, dict):
                return web.Response(status=400)
            target = _target(manager, request, payload.get("path"))
            baseline = payload.get("baseline_sha256")
            text = payload.get("graph_json")
            if not target or not isinstance(text, str) or not isinstance(baseline, str) or len(baseline) != 64:
                return web.Response(status=400)
            status = await asyncio.to_thread(guarded_recovery, target, baseline, text)
            return web.json_response({"saved": status == 200}, status=status)
        except (KeyError, PermissionError):
            return web.Response(status=403)
        except (TypeError, ValueError, RecursionError):
            return web.Response(status=400)
        except FileNotFoundError:
            return web.Response(status=409)
        except OSError:
            return web.Response(status=500)
