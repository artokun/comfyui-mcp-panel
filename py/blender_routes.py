"""Blender tab: same-origin bridge from the panel to a live Blender.

Talks to the "MCP for Blender" add-on socket (default 127.0.0.1:9876, override with
CMCP_BLENDER_HOST / CMCP_BLENDER_PORT): one JSON object {"type", "params"} out, one
JSON object back. The add-on renders the viewport with GPUOffScreen, so frames keep
coming while the Blender window is minimised.

Routes (all under /comfyui_mcp_panel/blender/):
  GET  status     -> {"online": bool, "scene": "...", "error": "..."}
  GET  frame.jpg  -> live viewport JPEG for the watch-only window (cached ~150 ms)
  POST exec       -> run bpy code, return printed output + scene + viewport (base64)
  POST look       -> viewport (base64) + scene summary
  POST select     -> select + frame named objects (the "highlight" of this tab)

exec runs arbitrary Python inside Blender, so every POST is refused for a declared
cross-site origin (the pack's _cross_origin_denial) and the socket is loopback-only
unless the operator sets CMCP_BLENDER_HOST themselves.
"""
import base64
import json
import os
import tempfile
import threading
import time
from os import environ
from socket import create_connection

HOST = environ.get("CMCP_BLENDER_HOST", "127.0.0.1")
PORT = int(environ.get("CMCP_BLENDER_PORT", "9876"))
_LOCK = threading.Lock()
_frame = {"t": 0.0, "bytes": None, "err": None}
_frame_lock = threading.Lock()


def _call(cmd_type, params=None, timeout=60.0):
    payload = json.dumps({"type": cmd_type, "params": params or {}}).encode("utf-8")
    with _LOCK:
        with create_connection((HOST, PORT), timeout=timeout) as s:
            s.settimeout(timeout)
            s.sendall(payload)
            buf = b""
            end = time.time() + timeout
            while time.time() < end:
                chunk = s.recv(65536)
                if not chunk:
                    break
                buf += chunk
                try:
                    reply = json.loads(buf.decode("utf-8"))
                    break
                except (ValueError, UnicodeDecodeError):
                    continue
            else:
                raise RuntimeError("Blender add-on timed out on " + cmd_type)
    if not buf:
        raise RuntimeError("Blender add-on closed the connection on " + cmd_type)
    if isinstance(reply, dict):
        if reply.get("status") == "error":
            raise RuntimeError(reply.get("message") or "Blender error")
        return reply.get("result", reply)
    return reply


def _viewport(max_size=1024, fmt="png"):
    fd, path = tempfile.mkstemp(suffix="." + fmt, prefix="cmcp_blender_")
    os.close(fd)
    try:
        _call("get_viewport_screenshot", {"max_size": int(max_size), "filepath": path, "format": fmt})
        with open(path, "rb") as f:
            return f.read()
    finally:
        try:
            os.remove(path)
        except OSError:
            pass


def _scene():
    try:
        info = _call("get_scene_info", {}, timeout=20)
    except Exception as e:
        return "(scene info unavailable: {})".format(e)
    if isinstance(info, dict):
        objs = [o for o in (info.get("objects") or []) if isinstance(o, dict)]
        names = ", ".join(str(o.get("name")) for o in objs[:40])
        return "{} objects: {}".format(info.get("object_count", len(objs)), names)
    return str(info)[:1500]


def _with_view(out, look, max_size):
    out["scene"] = _scene()
    if look:
        out["image"] = base64.b64encode(_viewport(max_size)).decode("ascii")
        out["mimeType"] = "image/png"
    return out


def register(routes, web, cross_origin_denial=None):
    import asyncio

    def _refuse(request):
        if cross_origin_denial is not None and cross_origin_denial(request) is not None:
            return web.json_response({"error": "cross-origin request refused"}, status=403)
        return None

    async def _run(fn, *a):
        return await asyncio.get_running_loop().run_in_executor(None, fn, *a)

    @routes.get("/comfyui_mcp_panel/blender/status")
    async def blender_status(request):
        try:
            scene = await _run(_scene)
            online = not scene.startswith("(scene info unavailable")
            return web.json_response({"online": online, "scene": scene, "port": PORT})
        except Exception as e:
            return web.json_response({"online": False, "error": str(e), "port": PORT})

    def _grab():
        with _frame_lock:
            now = time.time()
            if now - _frame["t"] >= 0.15:
                try:
                    _frame.update(t=now, bytes=_viewport(640, "jpeg"), err=None)
                except Exception as e:
                    _frame.update(t=now, bytes=None, err=str(e))
            return _frame["bytes"], _frame["err"]

    @routes.get("/comfyui_mcp_panel/blender/frame.jpg")
    async def blender_frame(request):
        data, err = await _run(_grab)
        if data is None:
            return web.json_response({"online": False, "error": err}, status=503,
                                     headers={"Cache-Control": "no-store"})
        return web.Response(body=data, content_type="image/jpeg", headers={"Cache-Control": "no-store"})

    async def _body(request):
        try:
            return await request.json()
        except Exception:
            return {}

    @routes.post("/comfyui_mcp_panel/blender/exec")
    async def blender_exec(request):
        r = _refuse(request)
        if r is not None:
            return r
        body = await _body(request)
        code = body.get("code") or ""
        if not code.strip():
            return web.json_response({"error": "no code"}, status=400)

        def work():
            res = _call("execute_code", {"code": code}, timeout=300)
            printed = res.get("result", "") if isinstance(res, dict) else str(res)
            return _with_view({"ok": True, "printed": (printed or "").strip()[:8000]},
                              body.get("look", True), body.get("max_size", 1024))
        try:
            return web.json_response(await _run(work))
        except Exception as e:
            return web.json_response({"ok": False, "error": str(e)}, status=502)

    @routes.post("/comfyui_mcp_panel/blender/look")
    async def blender_look(request):
        r = _refuse(request)
        if r is not None:
            return r
        body = await _body(request)
        try:
            return web.json_response(await _run(_with_view, {"ok": True}, True, body.get("max_size", 1024)))
        except Exception as e:
            return web.json_response({"ok": False, "error": str(e)}, status=502)

    @routes.post("/comfyui_mcp_panel/blender/select")
    async def blender_select(request):
        r = _refuse(request)
        if r is not None:
            return r
        body = await _body(request)
        names = [str(n) for n in (body.get("names") or [])][:50]
        code = (
            "import bpy\n"
            "names = %s\n"
            "for o in bpy.context.view_layer.objects: o.select_set(o.name in names)\n"
            "hit = [o for o in bpy.context.view_layer.objects if o.name in names]\n"
            "if hit: bpy.context.view_layer.objects.active = hit[0]\n"
            "for w in bpy.context.window_manager.windows:\n"
            "    for a in w.screen.areas:\n"
            "        if a.type == 'VIEW_3D':\n"
            "            for rg in a.regions:\n"
            "                if rg.type == 'WINDOW':\n"
            "                    with bpy.context.temp_override(window=w, area=a, region=rg):\n"
            "                        bpy.ops.view3d.view_selected()\n"
            "print('selected', [o.name for o in hit], 'missing', [n for n in names if n not in [o.name for o in hit]])\n"
        ) % json.dumps(names)

        def work():
            res = _call("execute_code", {"code": code}, timeout=60)
            printed = res.get("result", "") if isinstance(res, dict) else str(res)
            return _with_view({"ok": True, "printed": (printed or "").strip()}, True, 1024)
        try:
            return web.json_response(await _run(work))
        except Exception as e:
            return web.json_response({"ok": False, "error": str(e)}, status=502)
