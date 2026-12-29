"""Checks for the behaviours the Comfy Registry has flagged, over the whole pack.

The other route tests cover single routes in depth. These go through every route and
every Python file that ships, so a new one is checked from its first commit. A new route
fails here until it has a valid request in REQUESTS. If a check fails, change the
behaviour. Do not reword the code to get past the check.

The two source checks find ordinary code. They are not built to find code that hides.

Run:
    python browser_tests/unit/test_registry_flags.py
"""

import ast
import asyncio
import json
import logging
import os
import re
import shutil
import sys
import types
import unittest
from unittest.mock import patch

from aiohttp import web
from aiohttp.test_utils import TestServer
from yarl import URL

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from test_route_callers import _REPO, APP_ID, P, PROMPT, REMOTE, _Case  # noqa: E402

PNG = b"\x89PNG\r\n\x1a\n" + b"\0" * 32
STAMP = "20260101-000000-abcdef"
TRASHED = "output:{}/b.png".format(STAMP)
GRAPH = '{"nodes": [], "links": []}'
MODEL = {"url": "https://1.1.1.1/a.safetensors", "folder": "loras", "filename": "a.safetensors"}

OWNER_SETTINGS = ("COMFYUI_MCP_MODEL_DOWNLOAD", "COMFYUI_MCP_MEDIA_TRASH")

# A caller on another computer, through a proxy on this one.
FAR = {"Host": "comfy.example", "X-Forwarded-For": REMOTE}
FOREIGN = (
    {"Origin": "https://other.example"},
    {"Origin": "null"},
    {"Referer": "https://other.example/"},
    {"Sec-Fetch-Site": "cross-site"},
)

# Routes that answer any caller, each with its reason. Every other route must refuse
# another site's page.
OPEN = {
    ("GET", "/version"): "the installed version and what this caller may use",
    ("GET", "/status"): "whether an agent runs; paths on this computer only for this computer",
}

# Routes that answer a program on another computer, each with its reason: comfyui-mcp
# may run on another computer than ComfyUI. Every other route needs the page this
# ComfyUI serves, or a program on this computer.
SHARED = {
    **OPEN,
    ("GET", "/bridge_url"): "comfyui-mcp reads the local address; the tunnel is left out",
    ("POST", "/advertise_bridge"): "comfyui-mcp says where it is; the browser checks the signature",
    ("GET", "/apps"): "comfyui-mcp's app tools",
    ("POST", "/apps"): "comfyui-mcp's app tools",
    ("GET", "/apps/{id}"): "comfyui-mcp's app tools",
    ("POST", "/apps/{id}/run"): "comfyui-mcp's app tools",
    ("GET", "/apps/{id}/runs/{prompt_id}"): "comfyui-mcp's app tools",
    ("GET", "/media/list"): "comfyui-mcp's media tools",
    ("POST", "/media/trash"): "only when the owner allows it",
    ("POST", "/media/restore"): "only when the owner allows it",
    ("POST", "/models/download"): "only when the owner allows model downloads",
    ("GET", "/models/download/{id}"): "only when the owner allows model downloads",
    ("POST", "/models/download/{id}/cancel"): "only when the owner allows model downloads",
    ("GET", "/models/downloads"): "only when the owner allows model downloads",
}

# A request for each route that gets past its input check, and the answer our own page
# gets: (query, body, status, whether it reads or writes files).
REQUESTS = {
    ("GET", "/version"): ("", None, 200, True),
    ("GET", "/status"): ("", None, 200, False),
    ("GET", "/backends"): ("", None, 200, False),
    ("GET", "/bridge_url"): ("", None, 200, False),
    ("POST", "/connect"): ("", {"backend": "codex"}, 503, False),
    ("POST", "/disconnect"): ("", {}, 200, False),
    ("POST", "/reload"): ("", {}, 503, False),
    ("POST", "/hard_restart"): ("", {}, 503, False),
    ("POST", "/advertise_bridge"): ("", {"local_url": "ws://127.0.0.1:1"}, 200, False),
    ("GET", "/launcher/status"): ("", None, 200, True),
    ("POST", "/launcher/start"): ("", {}, 200, True),
    ("POST", "/launcher/handshake"): ("", {}, 200, True),
    ("GET", "/apps"): ("", None, 200, True),
    ("POST", "/apps"): (
        "",
        {"manifest": {"id": APP_ID[:-1] + "1", "name": "y", "hideWorkflow": True}, "prompt": PROMPT},
        200,
        True,
    ),
    ("GET", "/apps/{id}"): ("", None, 200, True),
    ("PUT", "/apps/{id}"): ("", {"manifest": {"name": "y"}}, 200, True),
    ("DELETE", "/apps/{id}"): ("", None, 200, True),
    ("GET", "/apps/{id}/bundle"): ("", None, 200, True),
    ("GET", "/apps/{id}/thumbnail"): ("", None, 200, True),
    ("POST", "/apps/{id}/run"): ("", {"dry": True}, 200, True),
    ("GET", "/apps/{id}/runs/{prompt_id}"): ("", None, 200, False),
    ("GET", "/media/list"): ("", None, 200, True),
    ("POST", "/media/trash"): ("", {"items": [{"root": "output", "path": "a.png"}]}, 200, True),
    ("POST", "/media/restore"): ("", {"items": [TRASHED]}, 200, True),
    ("POST", "/media/empty-trash"): ("", {"items": [TRASHED]}, 200, True),
    ("POST", "/models/download"): ("", MODEL, 202, False),
    ("GET", "/models/download/{id}"): ("", None, 200, False),
    ("POST", "/models/download/{id}/cancel"): ("", {}, 200, False),
    ("GET", "/models/downloads"): ("", None, 200, False),
    ("GET", "/training/file"): ("?path={base}/home/.comfyui-mcp/training/t.png", None, 200, True),
    ("GET", "/training/list-outputs"): ("", None, 200, True),
    ("POST", "/training/resolve-paths"): ("", {"images": [{"filename": "a.png"}]}, 200, False),
}

# Every way the pack touches files, broken one at a time.
FILE_CALLS = (
    "builtins.open", "os.open", "os.scandir", "os.listdir", "os.makedirs", "os.mkdir", "os.rename",
    "os.replace", "os.link", "os.unlink", "os.remove", "os.rmdir", "shutil.move", "shutil.rmtree",
    "tempfile.NamedTemporaryFile", "tempfile.mkstemp",
)


class _Routes(_Case):
    async def asyncSetUp(self):
        # unittest turns asyncio's debug mode on, and aiohttp then puts tracebacks in its
        # answers. ComfyUI doesn't run that way.
        asyncio.get_running_loop().set_debug(False)
        await super().asyncSetUp()
        logging.disable(logging.CRITICAL)
        self.addCleanup(logging.disable, logging.NOTSET)
        real_sleep = asyncio.sleep
        no_waiting = patch("asyncio.sleep", lambda _seconds, *_: real_sleep(0))
        no_waiting.start()
        self.addCleanup(no_waiting.stop)
        self.launcher_calls = []

        async def launcher(request):
            self.launcher_calls.append(request.path)
            return web.json_response({"ok": True, "installed": True, "running": True})

        app = web.Application()
        app.router.add_route("*", "/{tail:.*}", launcher)
        self.launcher = TestServer(app)
        await self.launcher.start_server()
        self.addAsyncCleanup(self.launcher.close)
        # The owner of this ComfyUI allows all this, so those routes are reached too.
        for name in OWNER_SETTINGS:
            os.environ[name] = "1"
        await self.ask("GET", "/version")  # loads the last module of the pack
        self.page = {"Origin": self.own, "Sec-Fetch-Site": "same-origin"}
        self.fresh_files()

    def fresh_files(self):
        """The same files again, whatever the last request did to them."""
        apps = "user/comfyui-mcp-panel/apps/{}/".format(APP_ID)
        manifest = {"id": APP_ID, "name": "x", "hideWorkflow": True, "version": 1}
        launcher = {
            "protocol": self.pack._LAUNCHER_PROTOCOL, "host": "127.0.0.1",
            "port": self.launcher.port, "token": "t" * 32,
        }
        for folder in os.listdir(self.base):
            shutil.rmtree(os.path.join(self.base, folder))
        for name, content in {
            "output/a.png": PNG,
            "output/.cmcp-trash/{}/b.png".format(STAMP): PNG,
            "input/c.png": PNG,
            "temp/d.png": PNG,
            "models/loras/m.safetensors": b"",
            apps + "manifest.json": json.dumps(manifest).encode(),
            apps + "prompt.json": json.dumps(PROMPT).encode(),
            apps + "thumbnail.png": PNG,
            "user/default/workflows/w.json": GRAPH.encode(),
            "home/.comfyui-mcp/training/t.png": PNG,
            "home/.comfyui-mcp/launcher.json": json.dumps(launcher).encode(),
        }.items():
            path = os.path.join(self.base, *name.split("/"))
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "wb") as handle:
                handle.write(content)

    def routes(self):
        found = set()
        for route in self.client.server.app.router.routes():
            if route.method != "HEAD":
                found.add((route.method, route.resource.canonical[len(P):]))
        self.assertGreater(len(found), 20)
        return sorted(found)

    async def prepare(self, route):
        """Fresh files, and the address and body of a valid request to ``route``."""
        method, path = route
        self.fresh_files()
        query, body, _status, _files = REQUESTS.get(route, ("", None if method == "GET" else {}, None, False))
        found = APP_ID
        if path.startswith("/models/download/{id}"):
            started = (await self.ask("POST", "/models/download", MODEL))[1]
            found = started.get("id", "none") if isinstance(started, dict) else "none"
        path = path.replace("{id}", found).replace("{prompt_id}", "abc")
        return method, path + query.replace("{base}", self.base), body

    async def send(self, prepared, headers):
        method, path, body = prepared
        resp = await self.client.request(method, P + path, json=body, headers=headers)
        return resp.status, (await resp.read()).decode("utf-8", "replace")

    def files(self):
        found = {}
        for folder, _, names in os.walk(self.base):
            for name in names:
                with open(os.path.join(folder, name), "rb") as handle:
                    found[os.path.join(folder, name)] = handle.read()
        return found

    def memory(self):
        """What the pack's modules hold, as text, so that a changed value shows."""
        found = {}
        for name, module in sorted(sys.modules.items()):
            if name.split(".")[0] != self.pack.__name__:
                continue
            for key, value in vars(module).items():
                if not key.startswith("__") and not isinstance(value, (types.ModuleType, types.FunctionType, type)):
                    found[name + "." + key] = repr(value)
        return found

    def state(self):
        return self.files(), self.memory(), self.launcher_calls[:], self.refused[:]


class EveryRoute(_Routes):
    async def test_every_route_has_a_valid_request(self):
        """The other checks here mean little for a request that stops at the input check."""
        routes = self.routes()
        self.assertEqual(sorted(REQUESTS), routes)
        self.assertEqual(set(OPEN) - set(routes), set())
        for route in routes:
            with self.subTest(route=route):
                status, text = await self.send(await self.prepare(route), self.page)
                self.assertEqual(status, REQUESTS[route][2], text)

    async def test_another_site_is_refused_and_changes_nothing(self):
        """unauthenticated-side-effect, config-poisoning"""
        for route in self.routes():
            for headers in FOREIGN:
                with self.subTest(route=route, headers=headers):
                    request = await self.prepare(route)
                    before = self.state()
                    status, _ = await self.send(request, headers)
                    if route in OPEN:
                        self.assertEqual(status, REQUESTS[route][2])
                    else:
                        self.assertEqual(status, 403)
                    for was, now in zip(before, self.state()):
                        self.assertEqual(now, was)

    async def test_no_answer_gives_another_computer_or_site_a_full_path(self):
        """information-disclosure. The folder names of two linked copies count as well."""
        versions = sys.modules[self.pack.__name__ + ".py.pack_version"]
        linked = patch.object(versions, "linked_copies", lambda: {"marker-link": "marker-folder"})
        linked.start()
        self.addCleanup(linked.stop)
        self.assertIn("marker-link", (await self.send(await self.prepare(("GET", "/version")), self.page))[1])
        for allowed in ("", "1"):
            os.environ.update(dict.fromkeys(OWNER_SETTINGS, allowed))
            for route in self.routes():
                for headers in (FAR, FOREIGN[0]):
                    with self.subTest(route=route, headers=headers, allowed=allowed):
                        _, text = await self.send(await self.prepare(route), headers)
                        for private in (self.base, _REPO):
                            self.assertNotIn(json.dumps(private)[1:-1], text)
                        self.assertNotIn("marker-", text)

    async def test_another_computer_gets_an_answer_only_where_listed(self):
        """information-disclosure, unauthenticated-side-effect"""
        for route in self.routes():
            with self.subTest(route=route):
                request = await self.prepare(route)
                before = self.state()
                status, _ = await self.send(request, FAR)
                if route in SHARED:
                    self.assertNotEqual(status, 403)
                else:
                    self.assertEqual(status, 403)
                    for was, now in zip(before, self.state()):
                        self.assertEqual(now, was)

    async def test_no_caller_chooses_which_site_is_contacted(self):
        """server-side-request-forgery"""
        for host in ("example.com", "127.0.0.1", "169.254.169.254", "huggingface.co.example.com"):
            for headers in (self.page, FAR):
                await self.prepare(("POST", "/models/download"))
                sent = {**MODEL, "url": "https://{}/a.safetensors".format(host)}
                self.refused.clear()
                status, reply = await self.ask("POST", "/models/download", sent, headers)
                self.assertEqual((status, reply["code"]), (400, "host_not_allowed"), host)
                self.assertEqual(self.refused, [])  # not even looked up

    async def test_the_owners_settings_are_off_by_default(self):
        """unauthenticated-side-effect"""
        os.environ.update(dict.fromkeys(OWNER_SETTINGS, ""))
        far_page = {"Host": "comfy.example", "Origin": "http://comfy.example", "X-Forwarded-For": REMOTE}
        for route, why in {**SHARED, ("POST", "/media/empty-trash"): "owner"}.items():
            if "owner" not in why:
                continue
            for headers in (FAR, far_page):
                with self.subTest(route=route, headers=headers):
                    request = await self.prepare(route)
                    before = self.state()
                    status, _ = await self.send(request, headers)
                    if headers is far_page and route[1] in ("/media/trash", "/media/restore"):
                        self.assertEqual(status, 200)  # the Media view works from any computer
                        continue
                    self.assertEqual(status, 403)
                    for was, now in zip(before, self.state()):
                        self.assertEqual(now, was)

    async def test_the_security_page_lists_every_route_with_its_check(self):
        """SECURITY.md is for people who review the package, so it must match the code."""
        with open(os.path.join(_REPO, "SECURITY.md"), encoding="utf-8") as page:
            rows = [line.split("|") for line in page if re.match(r"\| `(GET|POST|PUT|DELETE) /", line)]
        listed = {}
        for row in rows:
            for method, path in re.findall(r"`(GET|POST|PUT|DELETE) (/[^`]*)`", row[1]):
                self.assertNotIn((method, path), listed)
                listed[method, path] = row[2].strip()
        self.assertEqual(sorted(listed), self.routes())
        owners = {route for route, why in SHARED.items() if "owner" in why} | {("POST", "/media/empty-trash")}
        for route, check in listed.items():
            with self.subTest(route=route):
                if route in OPEN:
                    self.assertEqual(check, "none")
                elif route in owners:
                    self.assertEqual(check, "owner setting")
                elif route in SHARED:
                    self.assertEqual(check, "page")
                else:
                    here = route[1].startswith("/launcher/")
                    self.assertIn(check, ("this computer only",) if here else ("private",))

    async def test_no_route_changes_a_workflow_file(self):
        """Workflows are saved through ComfyUI's own route, whoever asks."""
        far_page = {
            "Host": "comfy.example", "Origin": "http://comfy.example", "Referer": "http://comfy.example/",
            "Sec-Fetch-Site": "same-origin", "X-Forwarded-For": REMOTE,
        }

        def workflows():
            root = os.path.join(self.base, "user", "default")
            return {name: text for name, text in self.files().items() if name.startswith(root)}

        for route in self.routes():
            for headers in ({}, self.page, far_page):
                with self.subTest(route=route, headers=headers):
                    request = await self.prepare(route)
                    before = workflows()
                    self.assertTrue(before)
                    await self.send(request, headers)
                    self.assertEqual(workflows(), before)

    async def test_there_is_no_civitai_route(self):
        """No route may ask CivitAI: the view asks comfyui-mcp, or CivitAI itself."""
        paths = {route.resource.canonical for route in self.client.server.app.router.routes()}
        self.assertEqual([path for path in sorted(paths) if "/civitai/" in path.lower() + "/"], [])

    async def test_a_sign_in_saved_by_an_earlier_version_is_left_alone(self):
        """information-disclosure"""
        saved = os.path.join(self.base, "user", "comfyui-mcp-panel", "civitai-oauth.json")
        content = b'{"access": "marker-a", "refresh": "marker-r"}'
        for route in self.routes():
            for headers in (self.page, {}, FAR):
                with self.subTest(route=route, headers=headers):
                    request = await self.prepare(route)
                    with open(saved, "wb") as handle:
                        handle.write(content)
                    _, text = await self.send(request, headers)
                    self.assertNotIn("marker-", text)
                    with open(saved, "rb") as handle:
                        self.assertEqual(handle.read(), content)

    async def test_the_log_names_no_private_address_or_file(self):
        """information-disclosure: ComfyUI serves its log to every caller."""
        lines = []

        class Keep(logging.Handler):
            def emit(self, record):
                lines.append(record.getMessage())

        keep = Keep(level=logging.DEBUG)
        root = logging.getLogger()
        level = root.level
        root.addHandler(keep)
        root.setLevel(logging.DEBUG)
        logging.disable(logging.NOTSET)
        self.addCleanup(root.setLevel, level)
        self.addCleanup(root.removeHandler, keep)
        tunnel = {"url": "wss://marker-tunnel.example/?token=marker-token", "sig": "a" * 64}
        with patch.object(self.pack, "_log", lines.append):
            status, text = await self.send(("POST", "/advertise_bridge", tunnel), FAR)
            self.assertEqual(status, 200, text)
            for route in self.routes():
                await self.send(await self.prepare(route), self.page)
            # A download ends after its answer.
            for _ in range(200):
                await asyncio.sleep(0)
        self.assertTrue([line for line in lines if "bridge advertised" in line])
        self.assertTrue([line for line in lines if "model download" in line])
        for line in lines:
            self.assertNotIn("marker-", line)
            self.assertNotIn(self.base, line)

    async def test_a_file_error_never_puts_its_path_in_an_answer(self):
        """information-disclosure"""
        secret = os.path.join(self.base, "private-folder")

        for route in self.routes():
            reached = []

            def broken(*_args, **_kwargs):
                reached.append(1)
                raise PermissionError(13, "Permission denied", secret)

            for call in FILE_CALLS:
                with self.subTest(route=route, call=call):
                    request = await self.prepare(route)
                    with patch(call, broken):
                        _, text = await self.send(request, self.page)
                    self.assertNotIn("private-folder", text)
            with self.subTest(route=route):
                if REQUESTS.get(route, ("", None, None, False))[3]:
                    self.assertTrue(reached, "this route no longer reads or writes files")


class Credentials(_Case):
    async def test_a_redirect_gets_no_credential(self):
        """No download may send the caller's key to another site than the one that was asked."""
        os.environ["COMFYUI_MCP_MODEL_DOWNLOAD"] = "1"
        await self.ask("GET", "/version")  # loads the last module of the pack
        downloads = sys.modules[self.pack.__name__ + ".py.model_download"]
        asked = []

        class Answer:
            def __init__(self, url):
                first = len(asked) == 1
                self.url, self.status = URL(url), 307 if first else 404
                self.headers = {"Location": "https://b2.civitai.com/a.safetensors"} if first else {}

            async def __aenter__(self):
                return self

            async def __aexit__(self, *_):
                return None

        def get(_session, url, headers=None, **_options):
            asked.append((URL(url).host, {name.lower(): value for name, value in (headers or {}).items()}))
            return Answer(url)

        async def yes(_host):
            return True

        keys = {"Authorization": "Bearer made-up", "X-API-Key": "made-up"}
        spec = {**MODEL, "url": "https://civitai.com/api/download/models/1", "headers": keys}
        with patch("aiohttp.ClientSession.get", get), patch.object(downloads, "_host_is_public", yes):
            status, reply = await self.ask("POST", "/models/download", spec)
        self.assertEqual((status, reply["code"]), (202, "not_found"), reply)
        self.assertEqual([host for host, _ in asked], ["civitai.com", "b2.civitai.com"])
        self.assertEqual(asked[0][1].get("authorization"), "Bearer made-up")
        self.assertEqual(asked[0][1].get("x-api-key"), "made-up")
        self.assertNotIn("made-up", repr(asked[1][1]))
        self.assertFalse({"authorization", "x-api-key"} & set(asked[1][1]))
        self.assertNotIn("made-up", json.dumps(reply))


class StartCommand(_Case):
    async def test_no_answer_puts_what_a_caller_sent_into_a_command(self):
        """command-injection: people paste the start command into a terminal."""
        for given in ("http://other.example;marker", "http://$(marker)", "http://other.example/`marker`"):
            for path in ("/connect", "/disconnect", "/reload", "/hard_restart"):
                for where in ("body", "query"):
                    with self.subTest(path=path, given=given, where=where):
                        resp = await self.client.post(
                            P + path,
                            json={"comfyui_url": given} if where == "body" else {},
                            params={"comfyui_url": given} if where == "query" else {},
                        )
                        answer = await resp.json()
                        self.assertNotIn("marker", json.dumps(answer))
                        self.assertNotIn("other.example", json.dumps(answer))


def shipped_sources():
    paths = [os.path.join(_REPO, "__init__.py")]
    for folder, _, names in os.walk(os.path.join(_REPO, "py")):
        paths += [os.path.join(folder, name) for name in names if name.endswith(".py")]
    for path in sorted(paths):
        with open(path, encoding="utf-8") as handle:
            yield os.path.relpath(path, _REPO).replace(os.sep, "/"), handle.read()


def shipped_python():
    return ((file, ast.parse(text)) for file, text in shipped_sources())


def in_functions(tree):
    """Every node with the name of the function it is in, and its parent."""
    todo = [(tree, None, None)]
    while todo:
        node, function, parent = todo.pop()
        yield node, function, parent
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            function = node.name
        todo += [(child, function, node) for child in ast.iter_child_nodes(node)]


def imports(tree):
    """``(name in this file, full dotted name)`` for everything that is imported."""
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                yield alias.asname or alias.name.split(".")[0], alias.name
        elif isinstance(node, ast.ImportFrom) and not node.level:
            for alias in node.names:
                yield alias.asname or alias.name, "{}.{}".format(node.module, alias.name)


def is_module(name, modules):
    return any(name == module or name.startswith(module + ".") for module in modules)


# Other ways to send a request. aiohttp is the only one that the redirect check knows.
OTHER_CLIENTS = (
    "urllib.request", "urllib3", "http.client", "requests", "httpx", "websocket", "websockets", "pycurl",
    "ftplib", "smtplib", "telnetlib", "xmlrpc", "socketserver", "ssl",
)
SENDS = {"post", "put", "patch", "delete", "head", "options", "request", "_request", "ws_connect"}
CONNECTS = {"open_connection", "create_connection", "start_connection", "sock_connect", "urlopen", "urlretrieve"}


def outgoing_problems(tree):
    """``(function, what)`` for each request that may follow a redirect by itself, and for
    each way of sending one that this check can't judge."""
    found = set()
    names = dict(imports(tree))
    for name in names.values():
        if is_module(name, OTHER_CLIENTS):
            found.add((None, "import " + name))
        if name in ("aiohttp.request", "aiohttp.ClientSession"):
            found.add((None, "import " + name))
    nodes = list(in_functions(tree))

    # Whatever a session was put into, by any name, and anything called a session.
    def makes_a_session(value):
        value = value.value if isinstance(value, ast.Await) else value
        value = value.func if isinstance(value, ast.Call) else value
        return "session" in (getattr(value, "attr", None) or getattr(value, "id", None) or "").lower()

    sessions = set()
    for node, _, _ in nodes:
        targets, value = [], None
        if isinstance(node, ast.Assign):
            targets, value = node.targets, node.value
        elif isinstance(node, (ast.AnnAssign, ast.NamedExpr)):
            targets, value = [node.target], node.value
        elif isinstance(node, ast.withitem) and node.optional_vars is not None:
            targets, value = [node.optional_vars], node.context_expr
        if value is not None and makes_a_session(value):
            sessions |= {target.id for target in targets if isinstance(target, ast.Name)}

    for node, function, parent in nodes:
        if not (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)):
            continue
        name, owner = node.func.attr, node.func.value
        if name in CONNECTS:
            found.add((function, name))
            continue
        if getattr(owner, "id", None) == "routes":
            continue  # registers one of our own routes
        given = {k.arg: k.value for k in node.keywords}
        sends = name in SENDS or (
            name == "get"
            and (
                isinstance(parent, (ast.Await, ast.withitem))
                or getattr(owner, "id", None) in sessions
                or makes_a_session(owner)
                or bool(set(given) & {"headers", "allow_redirects", "timeout", "params"})
            )
        )
        if not sends:
            continue
        rule = given.get("allow_redirects")
        if not (isinstance(rule, ast.Constant) and rule.value is False):
            found.add((function, name))
    return found


PROCESS_MODULES = (
    "subprocess", "_posixsubprocess", "asyncio.subprocess", "pty", "multiprocessing", "runpy", "pip", "ensurepip",
    "venv", "importlib", "ctypes", "cffi", "concurrent.futures.process",
)
PROCESS_NAMES = {
    "create_subprocess_exec", "create_subprocess_shell", "subprocess_exec", "subprocess_shell",
    "ProcessPoolExecutor", "import_module", "__import__",
}
OS_NAMES = {"system", "popen", "startfile", "fork", "forkpty", "posix_spawn", "posix_spawnp"} | {
    kind + form for kind in ("exec", "spawn") for form in ("l", "le", "lp", "lpe", "v", "ve", "vp", "vpe")
}


def process_problems(tree):
    """Everything in ``tree`` that starts a program, installs a package, or loads a module
    by a name that is only known when it runs."""
    found = set()
    names = list(imports(tree))
    for _, name in names:
        module, _, last = name.rpartition(".")
        if is_module(name, PROCESS_MODULES) or last in PROCESS_NAMES:
            found.add("import " + name)
        if module in ("os", "posix", "nt") and (last in OS_NAMES or last == "*"):
            found.add("import " + name)
    os_names = {local for local, name in names if name in ("os", "posix", "nt")}
    for node in ast.walk(tree):
        if isinstance(node, ast.Name) and node.id in PROCESS_NAMES:
            found.add(node.id)
        elif isinstance(node, ast.Attribute):
            if node.attr in PROCESS_NAMES:
                found.add(node.attr)
            elif node.attr in OS_NAMES and getattr(node.value, "id", None) in os_names:
                found.add("os." + node.attr)
        elif isinstance(node, ast.Call) and getattr(node.func, "id", None) == "getattr" and len(node.args) > 1:
            if getattr(node.args[0], "id", None) in os_names:
                wanted = getattr(node.args[1], "value", None)
                if not isinstance(wanted, str) or wanted in OS_NAMES:
                    found.add("getattr(os)")
    return found


class EveryFile(unittest.TestCase):
    def test_no_request_follows_a_redirect_by_itself(self):
        """ssrf, data-exfiltration: a redirect must not choose where the server connects."""
        found = {(file, *problem) for file, tree in shipped_python() for problem in outgoing_problems(tree)}
        self.assertEqual(found, set())

    def test_no_file_names_where_civitai_signs_people_in(self):
        """No file of this pack may sign in to CivitAI: comfyui-mcp does that, and keeps the sign-in."""
        for file, text in shipped_sources():
            for name in ("auth.civitai.", "/oauth/", "civitai-oauth"):
                self.assertFalse(name in text.lower(), "{} names {}".format(file, name))

    def test_the_launcher_is_only_ever_on_this_computer(self):
        source = next(tree for file, tree in shipped_python() if file == "__init__.py")
        hosts = [
            ast.literal_eval(node.value)
            for node in source.body
            if isinstance(node, ast.Assign) and getattr(node.targets[0], "id", "") == "_BRIDGE_HOST"
        ]
        self.assertEqual(hosts, ["127.0.0.1"])

    def test_no_file_starts_a_program_or_installs_a_package(self):
        """command-injection, code-install: an install goes through ComfyUI-Manager."""
        for file, tree in shipped_python():
            self.assertEqual(process_problems(tree), set(), file)

    def test_the_request_check_sees_every_form(self):
        body = "async def f(session, url):\n    {}\n"
        for line in (
            "async with session.get(url) as r: pass",
            "async with session.get(url, allow_redirects=True) as r: pass",
            "async with session.get(url, allow_redirects=url) as r: pass",
            "async with session.ws_connect(url) as r: pass",
            "resp = await session.get(url)",
            "pending = session.get(url)",
            "s = aiohttp.ClientSession(); r = s.get(url)",
            "async with make_session() as s: r = s.get(url)",
            "resp = await x.request('GET', url)",
            "import urllib.request; urllib.request.urlopen(url)",
            "from urllib.request import urlopen; urlopen(url)",
            "from aiohttp import request",
            "import requests as r",
            "await asyncio.open_connection(url, 80)",
        ):
            self.assertTrue(outgoing_problems(ast.parse(body.format(line))), line)
        for line in (
            "async with session.get(url, allow_redirects=False) as r: pass",
            "resp = await session.request('GET', url, allow_redirects=False)",
            "x = request.headers.get('Origin')",
            "x = {}.get(url)",
        ):
            self.assertEqual(outgoing_problems(ast.parse(body.replace("{}", "%s") % line)), set(), line)

    def test_the_process_check_sees_every_form(self):
        for code in (
            "import subprocess", "import os, subprocess", "import subprocess as s", "from subprocess import run",
            "import asyncio\nasyncio.create_subprocess_exec(a)", "from asyncio import create_subprocess_exec",
            "loop.subprocess_exec(a, b)", "import os\nos.system(a)", "from os import system", "from os import *",
            "import os as o\no.system(a)", "import os\nrun = os.popen", "import os\ngetattr(os, 'system')(a)",
            "import os\ngetattr(os, a)", "import os\nos.posix_spawn(a, b, c)", "import pty", "import pip",
            "import importlib\nimportlib.import_module('subprocess')", "from importlib import import_module",
            "__import__('subprocess')", "import multiprocessing.pool",
            "from concurrent.futures import ProcessPoolExecutor",
            "import concurrent.futures\nconcurrent.futures.ProcessPoolExecutor()",
        ):
            self.assertTrue(process_problems(ast.parse(code)), code)
        for code in (
            "import os\nos.path.join(a)", "import os\ngetattr(os, 'O_NOFOLLOW', 0)", "import platform\nplatform.system()",
            "x = 'subprocess.run(a)'  # import subprocess", "from . import pipeline",
        ):
            self.assertEqual(process_problems(ast.parse(code)), set(), code)


if __name__ == "__main__":
    unittest.main()
