"""three.js tab: serve the local copy of the official three.js editor.

  GET /comfyui_mcp_panel/three/<path>  -> files under three_editor/ (r187 editor,
                                          build/, examples/jsm/, local CDN deps)

The files live outside web/ on purpose: ComfyUI loads every .js under a pack's
web directory as a frontend extension. Same origin as ComfyUI, so the panel's
iframe can call the editor (window.editor / window.cmcpAgent) directly.
"""

import mimetypes
import os

ROOT = os.path.realpath(os.path.join(os.path.dirname(os.path.dirname(__file__)), "three_editor"))
# Module scripts must not go out as text/plain (Windows registry mimetypes can).
TYPES = {".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json",
         ".css": "text/css", ".html": "text/html", ".wasm": "application/wasm", ".svg": "image/svg+xml"}


def register(routes, web):
    @routes.get("/comfyui_mcp_panel/three/{tail:.*}")
    async def three_file(request):
        path = os.path.realpath(os.path.join(ROOT, request.match_info["tail"]))
        if os.path.commonpath([path, ROOT]) != ROOT or not os.path.isfile(path):
            return web.Response(status=404)
        ext = os.path.splitext(path)[1].lower()
        ctype = TYPES.get(ext) or mimetypes.guess_type(path)[0] or "application/octet-stream"
        return web.FileResponse(path, headers={"Content-Type": ctype, "Cache-Control": "no-cache"})
