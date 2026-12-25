"""ComfyUI-origin helpers for the panel's LoRA-training wizard.

Two routes, same register() pattern as py/civitai_proxy.py:

- POST /comfyui_mcp_panel/training/resolve-paths
    The wizard picks images by ComfyUI reference ({filename, subfolder, type})
    but the trainer's train_prepare_dataset MCP tool needs absolute host paths.
    This resolves refs against ComfyUI's folder_paths roots (output/input/temp),
    containment- and existence-checked.

- GET /comfyui_mcp_panel/training/file?path=...
    train_start action:"status" reports sample images as ABSOLUTE paths under the training
    root (~/.comfyui-mcp/training/) — unreadable by the browser. This serves
    them back over the ComfyUI origin, restricted to that root.

- GET /comfyui_mcp_panel/training/list-outputs?limit=..&pattern=..
    Structured (JSON) recent-output listing for the wizard's image picker — the
    MCP get_image action:"list_outputs" returns markdown for LLMs; the grid needs data.
"""

import asyncio
import logging
import os
import pathlib
import stat as stat_module

try:
    from . import media_bytes as _media_bytes
except ImportError:  # loaded by file path in the unit tests
    import media_bytes as _media_bytes

logger = logging.getLogger(__name__)

# Formats the trainer accepts (mirrors train_prepare_dataset's IMAGE_EXTS) —
# drives the output picker so every selectable image can actually be staged.
_PICK_EXTS = {".png", ".jpg", ".jpeg", ".webp"}
# Anything the /file route may serve (training samples, previews).
_SERVE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif"}

_TYPE_DIRS = {
    "output": "get_output_directory",
    "input": "get_input_directory",
    "temp": "get_temp_directory",
}


def _training_roots() -> list:
    """Roots the /file route may serve from: the env override when set, plus the
    default. Both processes (ComfyUI + orchestrator) normally share the default;
    when the orchestrator is launched with an override ComfyUI doesn't have,
    sample paths land outside every root here and we 403 — which is correct:
    two processes with different training roots can't share a job registry
    anyway (codex finding; fail closed, never widen containment client-side)."""
    roots = []
    override = os.environ.get("COMFYUI_MCP_TRAINING_DIR", "").strip()
    if override:
        roots.append(override)
    base = os.environ.get("COMFYUI_MCP_DATA_DIR", "").strip() or os.path.join(
        pathlib.Path.home(), ".comfyui-mcp"
    )
    roots.append(os.path.join(base, "training"))
    return roots


# Traversal caps for _newest_outputs (codex finding: the walk was unbounded, so
# repeated list-outputs calls against a huge outputs tree could saturate the
# shared worker executor). Generous for real output dirs — 20k files is far
# beyond what the picker's `limit<=200` newest-first view needs — but a hard
# ceiling regardless of tree size.
_MAX_SCAN_FILES = 20000
_MAX_SCAN_DIRS = 2000


def _newest_outputs(root: str, pattern: str, limit: int) -> list:
    """The `limit` newest image files under `root` (sync; runs in a worker
    thread). A size-bounded heap avoids materializing the whole tree, and the
    walk itself is capped (_MAX_SCAN_FILES / _MAX_SCAN_DIRS) with sibling dirs
    visited newest-mtime-first, so on a pathologically large tree the budget is
    spent on the most recent subtrees before the caps stop the scan."""
    import heapq

    heap = []  # min-heap by mtime, max size `limit`
    scanned_files = 0
    scanned_dirs = 0
    for dirpath, dirnames, filenames in os.walk(root):
        scanned_dirs += 1
        if scanned_dirs > _MAX_SCAN_DIRS:
            break
        # Visit newest sibling dirs first so the scan budget favors recent
        # outputs (os.walk honors in-place reordering of dirnames in topdown
        # mode). Dir symlinks are never followed (os.walk default).
        def _dir_mtime(d):
            try:
                return os.lstat(os.path.join(dirpath, d)).st_mtime
            except OSError:
                return 0.0
        dirnames.sort(key=_dir_mtime, reverse=True)
        for name in filenames:
            scanned_files += 1
            if scanned_files > _MAX_SCAN_FILES:
                return [item for _mtime, _i, item in sorted(heap, key=lambda x: -x[0])]
            if os.path.splitext(name)[1].lower() not in _PICK_EXTS:
                continue
            if pattern and pattern not in name.lower():
                continue
            full = os.path.join(dirpath, name)
            try:
                # lstat, not stat: never follow file symlinks — a link planted
                # in outputs/ must not leak metadata about (or list) a target
                # outside the tree (codex finding).
                st = os.lstat(full)
            except OSError:
                continue
            if not stat_module.S_ISREG(st.st_mode):
                continue
            sub = os.path.relpath(dirpath, root)
            item = {
                "filename": name,
                "subfolder": "" if sub == "." else sub.replace(os.sep, "/"),
                "type": "output",
                "size": st.st_size,
                "mtime": st.st_mtime,
            }
            if len(heap) < limit:
                heapq.heappush(heap, (st.st_mtime, id(item), item))
            elif st.st_mtime > heap[0][0]:
                heapq.heapreplace(heap, (st.st_mtime, id(item), item))
    return [item for _mtime, _i, item in sorted(heap, key=lambda x: -x[0])]


# More than the picker can select; a bound on the work one request may ask for.
_MAX_REFS = 2000


def _plain_relative(rel):
    """Whether ``rel`` names something below a folder by its text alone.

    Decided BEFORE the filesystem sees the path. On Windows, merely resolving
    ``\\\\host\\share`` makes the machine connect to that host and offer the user's
    login, so a containment check made after ``realpath`` comes too late."""
    if "\0" in rel or rel.startswith(("/", "\\")) or os.path.splitdrive(rel)[0]:
        return False
    return ".." not in rel.replace("\\", "/").split("/")


def _lexically_inside(path, roots):
    """Whether ``path`` is written as a path below one of ``roots``. Text only,
    for the same reason as ``_plain_relative``."""
    if "\0" in path:
        return False
    norm = os.path.normcase(os.path.normpath(path))
    return any(
        norm.startswith(os.path.normcase(os.path.normpath(root)).rstrip(os.sep) + os.sep)
        for root in roots
    )


def _resolve_ref(item):
    """One image reference as ``{"path", ...}`` or ``{"error"}``."""
    import folder_paths  # ComfyUI's own path registry (host-provided)

    if not isinstance(item, dict):
        return {"error": "not an object"}
    filename = str(item.get("filename") or "").strip()
    subfolder = str(item.get("subfolder") or "").strip()
    typ = str(item.get("type") or "output").strip()
    getter = _TYPE_DIRS.get(typ)
    if not filename:
        return {"error": "filename required"}
    if getter is None:
        return {"error": f"type must be one of {sorted(_TYPE_DIRS)}"}
    if not _plain_relative(filename) or not _plain_relative(subfolder):
        return {"error": f"escapes {typ} directory"}
    rel = os.path.join(subfolder, filename) if subfolder else filename
    root = os.path.realpath(getattr(folder_paths, getter)())
    path = os.path.realpath(os.path.join(root, rel))
    # Containment again on the resolved file: a symlink may lead out of the root.
    if not path.startswith(root + os.sep):
        return {"error": f"escapes {typ} directory: {rel}"}
    if not os.path.isfile(path):
        return {"error": f"not found: {rel}"}
    return {"path": path, "filename": filename, "subfolder": subfolder or None, "type": typ}


def _training_image(raw):
    """``(path, None)`` for a servable training image, else ``(None, (error, status))``."""
    configured = _training_roots()
    roots = [os.path.realpath(r) for r in configured]
    outside = (None, ("path is outside the training root", 403))
    if not _lexically_inside(raw, configured + roots):
        return outside
    path = os.path.realpath(raw)
    if not any(path.startswith(root + os.sep) for root in roots):
        return outside
    if os.path.splitext(path)[1].lower() not in _SERVE_EXTS:
        return None, ("not an image file", 400)
    if not os.path.isfile(path):
        return None, ("not found", 404)
    return path, None


def _image_type_of(path):
    """The image type a file's own first bytes show, or None."""
    try:
        with open(path, "rb") as handle:
            return _media_bytes.image_type(handle.read(_media_bytes.HEAD_BYTES))
    except OSError:
        return None


# The code is for programs, the sentence for people. Keep both.
_REFUSED = {
    "error": "cross_origin_denied",
    "message": "Refused: this endpoint only answers the ComfyUI page it was served from. "
               "Behind a reverse proxy, pass the Host header through "
               "(nginx: proxy_set_header Host $http_host;)",
}


def register(routes, web, cross_origin_denial=None, private_denial=None):
    """Register the training-wizard routes on ``PromptServer.instance.routes``.

    Both arguments are the pack's own request checks (callables taking the
    request; ``None`` lets it through). ``cross_origin_denial`` refuses another
    site's page. ``private_denial`` also refuses a caller on another computer that
    names no page. Neither is a login."""

    def _refused(request, denial):
        if denial is not None and denial(request) is not None:
            return web.json_response(_REFUSED, status=403)
        return None

    @routes.post("/comfyui_mcp_panel/training/resolve-paths")
    async def _resolve_paths(request):
        # The reply holds full paths on this machine, which the trainer needs. They
        # are for this ComfyUI's own page and local programs, as far as can be told.
        refused = _refused(request, private_denial or cross_origin_denial)
        if refused is not None:
            return refused
        try:
            spec = await request.json()
        except Exception:
            return web.json_response({"error": "invalid JSON"}, status=400)
        images = spec.get("images") if isinstance(spec, dict) else None
        if not isinstance(images, list) or not images:
            return web.json_response({"error": "images must be a non-empty list"}, status=400)
        if len(images) > _MAX_REFS:
            return web.json_response({"error": f"at most {_MAX_REFS} images per request"}, status=400)
        out = await asyncio.to_thread(lambda: [_resolve_ref(item) for item in images])
        return web.json_response({"paths": out})

    @routes.get("/comfyui_mcp_panel/training/file")
    async def _training_file(request):
        refused = _refused(request, private_denial or cross_origin_denial)
        if refused is not None:
            return refused
        raw = (request.query.get("path") or "").strip()
        if not raw:
            return web.json_response({"error": "path required"}, status=400)
        path, problem = await asyncio.to_thread(_training_image, raw)
        if problem is not None:
            return web.json_response({"error": problem[0]}, status=problem[1])
        kind = await asyncio.to_thread(_image_type_of, path)
        if kind is None:
            return web.json_response({"error": "not an image file"}, status=415)
        return web.FileResponse(path, headers={"Content-Type": kind, **_media_bytes.NOSNIFF})

    @routes.get("/comfyui_mcp_panel/training/list-outputs")
    async def _list_outputs(request):
        refused = _refused(request, private_denial or cross_origin_denial)
        if refused is not None:
            return refused
        try:
            limit = int(request.query.get("limit", "60"))
        except ValueError:
            limit = 60
        limit = max(1, min(limit, 200))
        pattern = (request.query.get("pattern") or "").strip().lower()

        import folder_paths  # ComfyUI's own path registry (host-provided)

        root = folder_paths.get_output_directory()
        # Off the event loop (a large output dir or slow/network storage would
        # otherwise block ComfyUI's HTTP/WS handling), and bounded: keep only
        # the `limit` newest entries instead of collecting-then-sorting the
        # whole tree (codex finding).
        images = await asyncio.to_thread(_newest_outputs, root, pattern, limit)
        return web.json_response({"images": images})
