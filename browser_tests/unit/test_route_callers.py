"""Who may use the pack's routes, tested through the routes themselves.

The whole pack is loaded as a package and registered in a live aiohttp app, the
way ComfyUI does it, then called as: a program on this computer, a program on
another computer, the page this ComfyUI served, another site's page, a page that
points its own domain at this computer (DNS rebinding), and a proxied caller.

Run:
    python browser_tests/unit/test_route_callers.py
"""

import asyncio
import importlib.util
import ipaddress
import json
import os
import socket
import sys
import tempfile
import types
import unittest
from unittest.mock import AsyncMock, patch

import aiohttp
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

_REPO = os.path.realpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
P = "/comfyui_mcp_panel"
APP_ID = "123e4567-e89b-42d3-a456-426614174000"
PROMPT = {"1": {"class_type": "SaveImage", "inputs": {"filename_prefix": "a"}}}
REMOTE = "192.0.2.50"


class _Queue:
    """The two PromptQueue methods the pack reads."""

    def __init__(self):
        self.running, self.pending, self.history = [], [], {}

    def get_current_queue(self):
        return self.running, self.pending

    def get_history(self, prompt_id=None):
        return {prompt_id: self.history[prompt_id]} if prompt_id in self.history else {}


class _UserManager:
    """The one UserManager method the pack calls."""

    def __init__(self, base):
        self.root = os.path.join(base, "user", "default")

    def get_request_user_filepath(self, _request, name, create_dir=False):
        return os.path.join(self.root, *name.split("/")) if name else self.root


# What a developer's own setup may point the pack at.
_OWN_SETTINGS = ("COMFYUI_MCP_BRIDGE_PORT", "COMFYUI_MCP_APPS_DIR", "COMFYUI_MCP_TRAINING_DIR",
                 "COMFYUI_MCP_DATA_DIR", "COMFYUI_MCP_MEDIA_TRASH", "COMFYUI_PATH", "COMFYUI_URL")


def _load_pack(routes, base):
    server = types.ModuleType("server")
    server.PromptServer = types.SimpleNamespace(
        instance=types.SimpleNamespace(
            routes=routes, prompt_queue=_Queue(), address="127.0.0.1", port=1, user_manager=_UserManager(base)
        )
    )
    folder_paths = types.ModuleType("folder_paths")
    folder_paths.base_path = base
    folder_paths.models_dir = os.path.join(base, "models")
    folder_paths.get_output_directory = lambda: os.path.join(base, "output")
    folder_paths.get_input_directory = lambda: os.path.join(base, "input")
    folder_paths.get_temp_directory = lambda: os.path.join(base, "temp")
    folder_paths.get_user_directory = lambda: os.path.join(base, "user")
    modules = patch.dict(sys.modules, {"server": server, "folder_paths": folder_paths})
    modules.start()
    name = "cmcp_panel_callers"
    for loaded in [m for m in sys.modules if m == name or m.startswith(name + ".")]:
        del sys.modules[loaded]
    spec = importlib.util.spec_from_file_location(
        name, os.path.join(_REPO, "__init__.py"), submodule_search_locations=[_REPO]
    )
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module, server.PromptServer.instance, modules


class _Case(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = os.path.realpath(tmp.name)
        for folder in ("output", "input", "temp", "user", "models", "home"):
            os.makedirs(os.path.join(self.base, folder))
        self.isolate()
        with open(os.path.join(self.base, "output", "a.png"), "wb") as handle:
            handle.write(b"\x89PNG\r\n\x1a\n")
        routes = web.RouteTableDef()
        self.pack, self.server, modules = _load_pack(routes, self.base)
        self.addCleanup(modules.stop)
        # An address that needs no lookup stands in for the model sites.
        downloads = sys.modules[self.pack.__name__ + ".py.model_download"]
        downloads._MODEL_HOSTS += ("1.1.1.1",)
        self.pack._BRIDGE_PORT = self.free_port()
        self.pack._BACKEND_PORTS = dict.fromkeys(self.pack._BACKEND_PORTS, self.pack._BRIDGE_PORT)
        self.pack._LEGACY_BRIDGE_PORT = self.free_port()
        app = web.Application()
        app.add_routes(routes)
        self.client = TestClient(TestServer(app))
        await self.client.start_server()
        self.addAsyncCleanup(self.client.close)
        self.own = "http://127.0.0.1:{}".format(self.client.port)

    def isolate(self):
        """Nothing here may reach the developer's own agent, launcher, logins or network.

        The home folder is a temporary one, so no launcher.json and no login is found.
        The ports to probe are free ones (set after loading). Every other connection may
        only go to this computer, and never to the ports an agent uses."""
        self.home = os.path.join(self.base, "home")
        environment = patch.dict(os.environ, {"HOME": self.home, "USERPROFILE": self.home})
        environment.start()
        self.addCleanup(environment.stop)
        for name in _OWN_SETTINGS:
            os.environ.pop(name, None)
        self.refused = []
        loop = asyncio.get_running_loop()
        connect, resolve = loop.sock_connect, loop.getaddrinfo

        def is_address(host):
            try:
                ipaddress.ip_address(host)
            except ValueError:
                return False
            return True

        async def sock_connect(sock, address):
            if address[0] not in ("127.0.0.1", "::1") or address[1] == 9180 or 9190 <= address[1] <= 9199:
                self.refused.append(address)
                raise ConnectionRefusedError(61, "refused by the test")
            return await connect(sock, address)

        async def getaddrinfo(host, port, **options):
            # An address needs no lookup.
            if host not in ("localhost", None) and not is_address(host):
                self.refused.append((host, port))
                raise socket.gaierror(8, "refused by the test")
            return await resolve(host, port, **options)

        loop.sock_connect, loop.getaddrinfo = sock_connect, getaddrinfo

    @staticmethod
    def free_port():
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            return probe.getsockname()[1]

    def from_other_computer(self):
        real = self.pack._socket_ip
        return patch.object(
            self.pack,
            "_socket_ip",
            lambda request, name: ipaddress.ip_address(REMOTE) if name == "peername" else real(request, name),
        )

    async def ask(self, method, path, body=None, headers=None):
        """8188 in ``headers`` stands for the port of the test server."""
        port = ":{}".format(self.client.port)
        headers = {name: value.replace(":8188", port) for name, value in (headers or {}).items()}
        resp = await self.client.request(method, P + path, json=body, headers=headers)
        text = await resp.text()
        try:
            return resp.status, json.loads(text)
        except ValueError:
            return resp.status, text


class StatusPath(_Case):
    async def test_only_a_caller_on_this_computer_is_told_the_install_path(self):
        for headers in ({}, {"Host": "localhost:8188"}, {"Host": "[::1]:8188"}):
            status, body = await self.ask("GET", "/status", headers=headers)
            self.assertEqual((status, body["comfyui_path"]), (200, self.base), headers)
        for headers in (
            {"Host": "evil.example:8188"},
            {"Host": "127.0.0.1.evil.example"},
            {"Host": "192.168.1.9:8188"},
            {"Host": "127.0.0.1:8188", "X-Forwarded-For": "203.0.113.9"},
            {"Host": "127.0.0.1:8188", "CF-Connecting-IP": "203.0.113.9"},
            {"Host": "127.0.0.1:8188", "X-Forwarded-Proto": "https"},
            {"Host": "127.0.0.1:8188", "Via": "1.1 proxy"},
            {"Origin": "https://evil.example"},
            {"Sec-Fetch-Site": "cross-site"},
            {"Sec-Fetch-Site": "same-site"},
        ):
            status, body = await self.ask("GET", "/status", headers=headers)
            self.assertEqual((status, body["comfyui_path"]), (200, ""), headers)
        with self.from_other_computer():
            status, body = await self.ask("GET", "/status")
        self.assertEqual((status, body["comfyui_path"]), (200, ""))
        self.assertNotIn(self.base, json.dumps(body))

    async def test_a_login_in_comfyui_url_is_not_shown(self):
        for given, shown in (
            ("http://me:secret@host:8188/x", "http://host:8188/x"),
            ("http://host:8188/a@b", "http://host:8188/a@b"),
            ("me:secret@host:8188", "host:8188"),
        ):
            with patch.dict(self.pack.os.environ, {"COMFYUI_URL": given}):
                _, body = await self.ask("GET", "/status")
            self.assertEqual(body["comfyui_url"], shown)


class AdvertisedPort(_Case):
    """The server connects only to a port advertised from its own computer."""

    async def probed(self, port):
        seen = []

        def probe(_host, asked, *_rest):
            seen.append(asked)
            return {"running": False, "port_held_by_other_process": False}

        with patch.object(self.pack, "_probe_bridge", probe):
            for method, path in (("GET", "/status"), ("GET", "/backends"), ("POST", "/connect"),
                                 ("POST", "/disconnect"), ("POST", "/reload"), ("POST", "/hard_restart")):
                await self.ask(method, path)
        self.assertTrue(seen)
        return port in seen

    async def test_a_remote_caller_cannot_choose_a_port_for_the_server_to_open(self):
        port = self.free_port()
        url = "ws://127.0.0.1:{}".format(port)
        with self.from_other_computer():
            self.assertEqual((await self.ask("POST", "/advertise_bridge", {"local_url": url}))[0], 200)
        # The browser is still offered it: it means the advertiser's own computer.
        self.assertEqual((await self.ask("GET", "/bridge_url"))[1]["local_url"], url)
        self.assertFalse(await self.probed(port))

    async def test_a_proxied_or_rebound_caller_cannot_either(self):
        port = self.free_port()
        for headers in ({"X-Forwarded-For": "203.0.113.9"}, {"Host": "evil.example"}):
            await self.ask("POST", "/advertise_bridge", {"url": "ws://127.0.0.1:%d" % port}, headers)
            self.assertFalse(await self.probed(port), headers)

    async def test_the_local_orchestrator_is_still_followed_to_its_port(self):
        port = self.free_port()
        await self.ask("POST", "/advertise_bridge", {"local_url": "ws://127.0.0.1:%d" % port})
        self.assertTrue(await self.probed(port))
        # A later advertisement from elsewhere does not displace it.
        with self.from_other_computer():
            await self.ask("POST", "/advertise_bridge", {"local_url": "ws://127.0.0.1:1"})
        self.assertTrue(await self.probed(port))
        self.assertFalse(await self.probed(1))

    async def test_the_bridge_address_goes_to_our_page_or_a_program_only(self):
        url = "ws://127.0.0.1:9180"
        await self.ask("POST", "/advertise_bridge", {"local_url": url})
        port = self.client.port
        for headers in (
            {},  # comfyui-mcp itself
            {"Referer": self.own + "/", "Sec-Fetch-Site": "same-origin"},
            # over http on the network a browser sends no Sec-Fetch-Site
            {"Host": "192.168.1.9:{}".format(port), "Referer": "http://192.168.1.9:{}/".format(port)},
            # https in front of it, with the Host passed on, and without
            {"Host": "comfy.example", "Referer": "https://comfy.example/", "X-Forwarded-Proto": "https"},
            {"Referer": "https://comfy.example/", "Sec-Fetch-Site": "same-origin", "X-Forwarded-Proto": "https"},
        ):
            status, body = await self.ask("GET", "/bridge_url", headers=headers)
            self.assertEqual((status, "local_url" in body), (200, True), headers)
        for headers in (
            {"Origin": "https://evil.example"},
            {"Origin": "null"},
            {"Referer": "https://evil.example/", "Sec-Fetch-Site": "cross-site"},
            {"Sec-Fetch-Site": "cross-site"},
            {"Sec-Fetch-Site": "same-site"},
        ):
            status, body = await self.ask("GET", "/bridge_url", headers=headers)
            self.assertEqual((status, "local_url" in body), (403, False), headers)

    async def test_the_tunnel_goes_to_our_page_or_this_computer_only(self):
        tunnel, sig = "wss://tunnel.example/?token=marker", "a" * 64
        await self.ask("POST", "/advertise_bridge", {"url": tunnel, "sig": sig, "local_url": "ws://127.0.0.1:1"})
        for headers in ({}, {"Origin": self.own}, {"X-Forwarded-Proto": "https", "Sec-Fetch-Site": "same-origin"}):
            _, body = await self.ask("GET", "/bridge_url", headers=headers)
            self.assertEqual((body["url"], body["sig"]), (tunnel, sig), headers)
        # comfyui-mcp on another computer reads the local address only.
        for headers in ({"Host": "comfy.example", "X-Forwarded-For": REMOTE}, {"Host": "other.example"}):
            status, body = await self.ask("GET", "/bridge_url", headers=headers)
            self.assertEqual((status, body["local_url"], body["url"], body["sig"]),
                             (200, "ws://127.0.0.1:1", None, None), headers)

    async def test_only_host_and_port_of_an_advertised_address_are_kept(self):
        for given, kept in (
            ("ws://127.0.0.1:9180/a?token=marker#b", "ws://127.0.0.1:9180"),
            ("ws://me:marker@localhost:9180", "ws://localhost:9180"),
            ("ws://[::1]:9180/", "ws://[::1]:9180"),
            ("ws://127.0.0.1", "ws://127.0.0.1"),
        ):
            self.assertEqual((await self.ask("POST", "/advertise_bridge", {"local_url": given}))[0], 200)
            for method, path in (("GET", "/bridge_url"), ("GET", "/status"), ("POST", "/connect")):
                _, body = await self.ask(method, path)
                self.assertEqual(body.get("local_url", body.get("bridge_url")), kept, path)
        status, _ = await self.ask("POST", "/advertise_bridge", {"local_url": "ws://127.0.0.1:99999"})
        self.assertEqual(status, 400)

    async def test_other_callers_see_only_host_and_port_of_comfyui_url(self):
        with patch.dict(self.pack.os.environ, {"COMFYUI_URL": "http://host:8188/x?token=marker"}):
            for headers in ({}, {"Origin": self.own}):
                _, body = await self.ask("GET", "/status", headers=headers)
                self.assertEqual(body["comfyui_url"], "http://host:8188/x?token=marker", headers)
            for headers in ({"X-Forwarded-For": REMOTE}, {"Origin": "https://evil.example"}):
                _, body = await self.ask("GET", "/status", headers=headers)
                self.assertEqual(body["comfyui_url"], "http://host:8188", headers)

    async def test_the_agent_routes_answer_our_page_or_this_computer_only(self):
        network = {"Host": "192.168.1.9:8188", "Origin": "http://192.168.1.9:8188"}
        runpod = {"Host": "abc-8188.proxy.example", "Origin": "https://abc-8188.proxy.example",
                  "X-Forwarded-For": REMOTE, "X-Forwarded-Proto": "https"}
        rewritten = {"Origin": "https://comfy.example", "Sec-Fetch-Site": "same-origin", "Via": "1.1 proxy"}
        for path in ("/connect", "/disconnect", "/reload", "/hard_restart"):
            for headers in ({}, {"Origin": self.own}, runpod, rewritten):
                self.assertNotEqual((await self.ask("POST", path, {}, headers))[0], 403, (path, headers))
            with self.from_other_computer():
                self.assertNotEqual((await self.ask("POST", path, {}, network))[0], 403, path)
                self.assertEqual((await self.ask("POST", path, {}))[0], 403, path)
            for headers in ({"Origin": "https://evil.example"}, {"Sec-Fetch-Site": "cross-site"},
                            {"Host": "comfy.example", "X-Forwarded-For": REMOTE}):
                self.assertEqual((await self.ask("POST", path, {}, headers))[0], 403, (path, headers))
        for headers in ({}, network, runpod, rewritten):
            self.assertEqual((await self.ask("GET", "/backends", headers=headers))[0], 200, headers)
        self.assertEqual((await self.ask("GET", "/backends", headers={"Origin": "null"}))[0], 403)

    async def test_the_full_path_of_a_model_is_for_this_computer_only(self):
        os.environ["COMFYUI_MCP_MODEL_DOWNLOAD"] = "1"
        spec = {"url": "https://1.1.1.1/a", "folder": "loras", "subfolder": "x/y", "filename": "a.safetensors"}
        here = (await self.ask("POST", "/models/download", spec))[1]["path"]
        self.assertEqual(here, os.path.join(self.base, "models", "loras", "x", "y", "a.safetensors"))
        for headers in ({"X-Forwarded-For": REMOTE}, {"X-Forwarded-For": REMOTE, "Origin": self.own}):
            _, body = await self.ask("GET", "/models/downloads", headers=headers)
            self.assertEqual(body["downloads"][0]["path"], "models/loras/x/y/a.safetensors")

    async def test_another_site_cannot_advertise(self):
        for headers in ({"Origin": "https://evil.example"}, {"Sec-Fetch-Site": "cross-site"}):
            status, _ = await self.ask("POST", "/advertise_bridge", {"local_url": "ws://127.0.0.1:1"}, headers)
            self.assertEqual(status, 403)
        self.assertIsNone((await self.ask("GET", "/bridge_url"))[1]["local_url"])


class PrivateRoutes(_Case):
    REFS = {"images": [{"filename": "a.png"}]}

    async def test_full_paths_go_to_our_page_or_a_local_program_only(self):
        async def ask(headers=None):
            return await self.ask("POST", "/training/resolve-paths", self.REFS, headers)

        expected = os.path.join(self.base, "output", "a.png")
        self.assertEqual((await ask())[1]["paths"][0]["path"], expected)
        with self.from_other_computer():
            for headers in ({"Origin": self.own}, {"Referer": self.own + "/"}):
                self.assertEqual((await ask(headers))[1]["paths"][0]["path"], expected)
            for headers in ({}, {"Origin": "https://evil.example"}, {"Origin": "null"}):
                status, body = await ask(headers)
                self.assertEqual(status, 403)
                self.assertNotIn(self.base, json.dumps(body))

    async def test_the_civitai_session_is_used_for_our_page_or_a_local_program_only(self):
        proxy = sys.modules[self.pack.__name__ + ".py.civitai_proxy"]
        sent = []

        async def upstream(request):
            sent.append(request.headers.get("Authorization"))
            return web.json_response({})

        app = web.Application()
        app.router.add_route("*", "/{tail:.*}", upstream)
        site = TestServer(app)
        await site.start_server()
        self.addAsyncCleanup(site.close)
        base = str(site.make_url("")).rstrip("/")

        async def call(path, headers=None, method="GET"):
            sent.clear()
            status, _ = await self.ask(
                "POST", "/civitai/api", {"url": base + path, "method": method, "auth": True}, headers
            )
            return status, sent[:]

        tokens = {"access": "T", "refresh": None, "exp": 9e12}
        with patch.object(proxy, "_host_ok", lambda _url: True), \
                patch.object(proxy, "_load_tokens", lambda: tokens), \
                patch.object(proxy, "_issuer_rejected_access", AsyncMock(return_value=False)), \
                patch.object(proxy, "_DOWNLOAD_BASE", base + "/dl/"):
            page = {"Origin": self.own}
            with self.from_other_computer():
                for method, paths in (("GET", proxy._SESSION_READS), ("POST", proxy._SESSION_WRITES)):
                    for path in paths:
                        self.assertEqual(await call(path, page, method), (200, ["Bearer T"]), path)
                        self.assertEqual(await call(path, None, method), (403, []), path)
                self.assertEqual(await call("/api/trpc/image.getInfinite", {"Origin": "https://evil.example"}), (403, []))
                # Outside what the panel does for the user, the session is not sent at all.
                self.assertEqual(await call("/api/trpc/user.getSettings", page), (200, [None]))
                self.assertEqual(await call("/api/trpc/user.delete", page, "POST"), (200, [None]))
                self.assertEqual(await call("/api/trpc/collection.getAllUser", page, "POST"), (200, [None]))
                for headers, bearers in (({}, []), ({"Referer": self.own + "/"}, ["Bearer T"])):
                    sent.clear()
                    await self.ask("GET", "/civitai/download?versionId=1", headers=headers)
                    self.assertEqual(sent, bearers, headers)
            sent.clear()
            await self.ask("GET", "/civitai/download?versionId=1")
            self.assertEqual(sent, ["Bearer T"])
            for path in ("/civitai/download?versionId=1", "/civitai/media?uuid=a"):
                sent.clear()
                status, _ = await self.ask("GET", path, headers={"Origin": "https://evil.example"})
                self.assertEqual((status, sent), (403, []), path)


def _passed_on(host, *names, page="https://comfy.example"):
    """What a proxy that says so sends: ``names`` are its headers."""
    return {"Host": host, "Origin": page, "Sec-Fetch-Site": "same-origin", **dict.fromkeys(names, REMOTE)}


OWN_NAME = socket.gethostname()
# Our own page, opened on another computer, as it arrives here through what people put in
# front of ComfyUI. All of them connect from this computer.
THROUGH = {
    "tailscale serve": _passed_on(
        "box.tail.example", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto", "Tailscale-User-Login",
        page="https://box.tail.example"),
    "tailscale serve, only its own header": _passed_on("127.0.0.1:8188", "Tailscale-User-Login"),
    "a pod's proxy": _passed_on(
        "abc-8188.proxy.example", "X-Forwarded-For", "X-Forwarded-Proto", page="https://abc-8188.proxy.example"),
    "cloudflared": _passed_on("comfy.example", "Cf-Connecting-Ip", "Cf-Ray"),
    "cloudflared, host replaced": _passed_on("localhost:8188", "Cf-Ray"),
    "caddy": _passed_on("comfy.example", "X-Forwarded-For", "Via"),
    "nginx, host passed on": _passed_on("comfy.example"),
    "nginx, host replaced, https": _passed_on("127.0.0.1:8188"),
    "nginx, host replaced, address in the page": _passed_on("127.0.0.1:8188", page="https://203.0.113.9"),
    "nginx, only X-Real-IP": _passed_on("127.0.0.1:8188", "X-Real-IP"),
    "a port passed on, by address": {"Host": "100.64.0.9:8188", "Origin": "http://100.64.0.9:8188"},
    "a port passed on, by name": {"Host": OWN_NAME + ":8188", "Origin": "http://" + OWN_NAME + ":8188"},
    "a port passed on, by local name": {
        "Host": OWN_NAME.split(".")[0] + ".local:8188",
        "Referer": "http://" + OWN_NAME.split(".")[0] + ".local:8188/"},
    "a page that hides where it is": {"Host": "127.0.0.1:8188", "Sec-Fetch-Site": "same-origin"},
}
LAUNCHER = (("GET", "/launcher/status"), ("POST", "/launcher/start"), ("POST", "/launcher/handshake"))


class ThisComputer(_Case):
    """A request that something on this computer passed on is not from this computer."""

    async def is_local(self, headers):
        """The answer of everything that treats this computer in a special way."""
        started = AsyncMock(return_value={"ok": True})
        with patch.object(self.pack, "_launcher_request", started):
            launcher = {(await self.ask(*route, headers=headers))[0] for route in LAUNCHER}
        self.assertEqual(started.await_count, 3 if launcher == {200} else 0)
        port = self.free_port()
        await self.ask("POST", "/advertise_bridge", {"local_url": "ws://127.0.0.1:%d" % port}, headers)
        seen = []
        with patch.object(self.pack, "_probe_bridge", lambda _host, asked, *_: seen.append(asked) or {
                "running": False, "port_held_by_other_process": False}):
            _, status = await self.ask("GET", "/status", headers=headers)
        listening = sys.modules[self.pack.__name__ + ".py.model_download"]
        with patch.object(listening, "_listen_hosts", lambda: ["127.0.0.1"]):
            _, version = await self.ask("GET", "/version", headers=headers)
            download, _ = await self.ask("POST", "/models/download", {}, headers)
        return {
            "launcher": launcher == {200},
            "path": status["comfyui_path"] == self.base,
            "port": port in seen,
            "offer": version["model_download"]["enabled"],
            "download": download != 403,
            "empty": (await self.ask("POST", "/media/empty-trash", {}, headers))[0] == 200,
        }

    async def test_our_page_through_a_proxy_is_on_another_computer(self):
        for name, headers in THROUGH.items():
            with self.subTest(name):
                self.assertEqual(set((await self.is_local(headers)).values()), {False})

    async def test_our_page_on_this_computer(self):
        for host in ("127.0.0.1", "localhost", "[::1]"):
            for header in ("Origin", "Referer"):
                headers = {"Host": host + ":8188", header: "http://" + host + ":8188"}
                self.assertEqual(set((await self.is_local(headers)).values()), {True}, headers)

    async def test_a_program_through_a_proxy_is_on_another_computer(self):
        for name, headers in THROUGH.items():
            program = {k: v for k, v in headers.items() if k not in ("Origin", "Referer", "Sec-Fetch-Site")}
            if program == {"Host": "127.0.0.1:8188"}:
                continue  # nothing is left that tells it from a program here
            with self.subTest(name):
                for method, path in (("POST", "/connect"), ("GET", "/backends"), ("POST", "/media/trash"),
                                     ("GET", "/civitai/oauth/status"), *LAUNCHER):
                    body = {} if method == "POST" else None
                    self.assertEqual((await self.ask(method, path, body, program))[0], 403, path)

    async def test_nginx_speaks_http_1_0_to_the_server_behind_it(self):
        for headers in ({}, {"Origin": self.own}):
            async with aiohttp.ClientSession(version=aiohttp.HttpVersion10) as session:
                async with session.get(self.own + P + "/status", headers=headers) as resp:
                    self.assertEqual((await resp.json())["comfyui_path"], "")
                async with session.post(self.own + P + "/launcher/start", headers=headers) as resp:
                    self.assertEqual(resp.status, 403)

    async def test_this_computers_own_network_address(self):
        """Opened here by address or name, a request comes from the address it goes to."""
        own = "192.168.1.9"
        name = OWN_NAME.split(".")[0].lower()
        with patch.object(self.pack, "_socket_ip", lambda _request, _end: ipaddress.ip_address(own)):
            for host in (own, name, name + ".local"):
                headers = {"Host": host + ":8188", "Origin": "http://" + host + ":8188"}
                _, body = await self.ask("GET", "/status", headers=headers)
                self.assertEqual(body["comfyui_path"], self.base, host)
            for host in ("192.168.1.10", "comfy.example", "127.0.0.1", "localhost"):
                headers = {"Host": host + ":8188", "Origin": "http://" + host + ":8188"}
                _, body = await self.ask("GET", "/status", headers=headers)
                self.assertEqual(body["comfyui_path"], "", host)

    async def test_a_page_on_another_port_is_on_another_computer(self):
        """A program that listens on another port passes the connection on unchanged."""

        async def copy(reader, writer):
            try:
                while data := await reader.read(65536):
                    writer.write(data)
                    await writer.drain()
            except ConnectionError:
                pass
            finally:
                writer.close()

        async def passed_on(reader, writer):
            there = await asyncio.open_connection("127.0.0.1", self.client.port)
            await asyncio.gather(copy(reader, there[1]), copy(there[0], writer))

        front = await asyncio.start_server(passed_on, "127.0.0.1", 0)
        self.addCleanup(front.close)
        port = front.sockets[0].getsockname()[1]
        for host in ("127.0.0.1", "localhost"):
            address = "http://{}:{}".format(host, port)
            for headers in ({}, {"Origin": address}, {"Referer": address + "/"}):
                async with aiohttp.ClientSession(headers=headers) as session:
                    async with session.get(address + P + "/status") as resp:
                        self.assertEqual((resp.status, (await resp.json())["comfyui_path"]), (200, ""), headers)
                    async with session.post(address + P + "/launcher/start", json={}) as resp:
                        self.assertEqual(resp.status, 403, headers)
        # The same with ComfyUI's network address behind it.
        own = "192.168.1.9"
        name = OWN_NAME.split(".")[0].lower()
        with patch.object(self.pack, "_socket_ip", lambda _request, _end: ipaddress.ip_address(own)):
            for host in (own, name):
                address = "{}:{}".format(host, port)
                answers = await self.is_local({"Host": address, "Origin": "http://" + address})
                self.assertEqual(set(answers.values()), {False}, host)
                # Neither end alone is enough.
                for headers in ({"Host": address, "Origin": "http://" + host + ":8188"},
                                {"Host": host + ":8188", "Origin": "http://" + address}):
                    self.assertEqual((await self.ask("GET", "/status", headers=headers))[1]["comfyui_path"], "")

    async def test_an_address_without_a_port_means_the_usual_one(self):
        for port, page, expected in ((80, "http://localhost", True), (443, "https://localhost", False),
                                     (80, "https://localhost", False), (8188, "http://localhost", False)):
            with patch.object(self.pack, "_socket_port", lambda _request, port=port: port):
                _, body = await self.ask("GET", "/status", headers={"Host": "localhost", "Origin": page})
            self.assertEqual(body["comfyui_path"], self.base if expected else "", (port, page))
        loopback = ipaddress.ip_address("127.0.0.1")
        self.assertTrue(self.pack._names_this_computer("https://localhost", loopback, 443))
        for unusable in ("localhost", "//localhost", "http://localhost:x", "http://localhost:99999", "null"):
            self.assertFalse(self.pack._names_this_computer(unusable, loopback, None), unusable)

    async def test_the_address_of_the_connection_decides_and_not_the_host(self):
        headers = {"Host": "127.0.0.1:8188", "Origin": "http://127.0.0.1:8188"}
        self.assertEqual(set((await self.is_local(headers)).values()), {True})
        ends = {"peername": REMOTE, "sockname": "192.168.1.9"}
        with patch.object(self.pack, "_socket_ip", lambda _request, end: ipaddress.ip_address(ends[end])):
            for host in ("127.0.0.1", "localhost", REMOTE, "192.168.1.9", OWN_NAME):
                headers = {"Host": host + ":8188", "Origin": "http://" + host + ":8188"}
                _, body = await self.ask("GET", "/status", headers=headers)
                self.assertEqual(body["comfyui_path"], "", host)
                self.assertEqual((await self.ask("POST", "/launcher/start", {}, headers))[0], 403, host)

    async def test_a_browser_outside_the_container_is_on_another_computer(self):
        """Docker: the request comes from the gateway, also from the same computer."""
        ends = {"peername": "172.17.0.1", "sockname": "172.17.0.2"}
        with patch.object(self.pack, "_socket_ip", lambda _request, end: ipaddress.ip_address(ends[end])):
            headers = {"Host": "localhost:8188", "Origin": "http://localhost:8188"}
            self.assertEqual((await self.ask("POST", "/launcher/start", {}, headers))[0], 403)
            self.assertEqual((await self.ask("POST", "/media/empty-trash", {}, headers))[0], 403)
            self.assertEqual((await self.ask("GET", "/status", headers=headers))[1]["comfyui_path"], "")


class BehindAProxy(_Case):
    """A proxy that rewrites Host makes our own page look like another site."""

    async def test_our_page_works_when_the_browser_vouches_for_it(self):
        page = {"Host": "comfyui:8188", "Origin": "https://pod.example"}
        for path in ("/apps", "/training/list-outputs"):
            self.assertEqual((await self.ask("GET", path, None, page))[0], 403, path)
            vouched = dict(page, **{"Sec-Fetch-Site": "same-origin"})
            self.assertEqual((await self.ask("GET", path, None, vouched))[0], 200, path)
            for site in ("same-site", "cross-site", "none", ""):
                other = dict(page, **{"Sec-Fetch-Site": site})
                self.assertEqual((await self.ask("GET", path, None, other))[0], 403, (path, site))

    async def test_the_refusal_says_what_the_proxy_must_pass_on(self):
        page = {"Host": "box", "Origin": "http://box:8080"}
        for method, path, field in (("GET", "/apps", "error"), ("POST", "/civitai/api", "error"),
                                    ("POST", "/advertise_bridge", "message")):
            status, body = await self.ask(method, path, None if method == "GET" else {}, page)
            self.assertEqual(status, 403, path)
            self.assertIn("proxy_set_header Host $http_host;", body[field], path)

    async def test_a_page_on_another_port_is_refused_without_an_origin(self):
        for site, expected in (("same-site", 403), ("cross-site", 403), ("same-origin", 200), ("none", 200)):
            self.assertEqual((await self.ask("GET", "/apps", None, {"Sec-Fetch-Site": site}))[0], expected, site)

    async def test_a_sandboxed_page_is_still_refused(self):
        headers = {"Origin": "null", "Sec-Fetch-Site": "same-origin"}
        self.assertEqual((await self.ask("GET", "/apps", None, headers))[0], 403)


class Apps(_Case):
    BODY = {"manifest": {"id": APP_ID, "name": "x", "hideWorkflow": True}, "prompt": PROMPT}

    async def test_another_site_can_neither_read_nor_change_apps(self):
        self.assertEqual((await self.ask("POST", "/apps", self.BODY))[0], 200)
        evil = {"Origin": "https://evil.example"}
        one = "/apps/" + APP_ID
        for method, path, body in (
            ("GET", "/apps", None), ("POST", "/apps", self.BODY), ("GET", one, None), ("GET", one + "/bundle", None),
            ("PUT", one, {"manifest": {"name": "y"}}), ("DELETE", one, None), ("GET", one + "/thumbnail", None),
            ("POST", one + "/run", {}), ("GET", one + "/runs/p", None),
        ):
            self.assertEqual((await self.ask(method, path, body, evil))[0], 403, (method, path))
        # comfyui-mcp calls these without an Origin, possibly from another computer.
        with self.from_other_computer():
            self.assertEqual((await self.ask("GET", one))[1]["name"], "x")
            self.assertEqual((await self.ask("POST", one + "/run", {"dry": True}))[1]["prompt"], PROMPT)
            # It has no tool for these, so from there only our page may use them.
            for headers, status in ((None, 403), ({"Origin": self.own}, 200)):
                for method, path, body in (
                    ("GET", one + "/bundle", None), ("PUT", one, {"manifest": {"name": "y"}}), ("DELETE", one, None),
                ):
                    self.assertEqual((await self.ask(method, path, body, headers))[0], status, (method, path))

    async def test_file_errors_do_not_name_paths(self):
        one = "/apps/" + APP_ID
        bundle = os.path.join(self.base, "user", "comfyui-mcp-panel", "apps", APP_ID)
        os.makedirs(os.path.join(bundle, "manifest.json"))
        os.makedirs(os.path.join(bundle, "prompt.json"))
        with self.assertLogs(level="WARNING") as log:
            for method, path, body in (("GET", one, None), ("GET", one + "/bundle", None),
                                       ("PUT", one, {"manifest": {"name": "y"}})):
                status, reply = await self.ask(method, path, body)
                self.assertGreaterEqual(status, 400)
                self.assertIn("ComfyUI's log", reply["error"])
                self.assertNotIn(self.base, json.dumps(reply))
        self.assertIn(self.base, "\n".join(log.output))

    async def test_the_callers_own_mistakes_are_still_explained_and_write_nothing(self):
        await self.ask("POST", "/apps", self.BODY)
        one = "/apps/" + APP_ID
        status, reply = await self.ask("PUT", one, {"manifest": {"name": "new"}, "prompt": {"x": 1}})
        self.assertEqual(status, 400)
        self.assertNotIn("log", reply["error"])
        self.assertEqual((await self.ask("GET", one))[1]["name"], "x")
        for method, path in (("POST", "/apps"), ("PUT", one), ("POST", one + "/run")):
            self.assertEqual((await self.ask(method, path, [1]))[0], 400)

    async def test_saving_apps_cannot_fill_the_disk(self):
        apps = sys.modules[self.pack.__name__ + ".py.apps_routes"]
        root = os.path.join(self.base, "user", "comfyui-mcp-panel", "apps")

        def body(number, text="x"):
            return {
                "manifest": {"id": APP_ID[:-1] + str(number), "name": "x", "hideWorkflow": True},
                "prompt": {"1": {"class_type": "A", "inputs": {"text": text}}},
            }

        async def as_text(method, path, sent):
            """Sent the way a browser does: one character stays one character."""
            data = json.dumps(sent, ensure_ascii=False).encode()
            self.assertLess(len(data), apps._MAX_APP_BYTES)
            resp = await self.client.request(
                method, P + path, data=data, headers={"Content-Type": "application/json"})
            return resp.status, await resp.json()

        async def refused(method, path, sent, words, ask=self.ask):
            before = sorted(os.listdir(root)) if os.path.isdir(root) else []
            status, reply = await ask(method, path, sent)
            self.assertEqual(status, 413, reply)
            self.assertIn(words, reply["error"])
            self.assertEqual(sorted(os.listdir(root)) if os.path.isdir(root) else [], before)

        with patch.object(apps, "_MAX_APP_BYTES", 2000):
            await refused("POST", "/apps", body(1, "x" * 3000), "too large")
            # Small when sent, large on disk.
            await refused("POST", "/apps", body(1, "\u00e9" * 500), "too large", as_text)
            self.assertEqual((await self.ask("POST", "/apps", body(1, "x" * 900)))[0], 200)
            one = "/apps/" + APP_ID[:-1] + "1"
            await refused("PUT", one, {"prompt": body(1, "\u00e9" * 400)["prompt"]}, "too large", as_text)
        with patch.object(apps, "_MAX_APPS", 2):
            self.assertEqual((await self.ask("POST", "/apps", body(2)))[0], 200)
            await refused("POST", "/apps", body(3), "already 2 saved apps")
        with patch.object(apps, "_MAX_ALL_BYTES", 2500), patch.object(apps, "_MAX_APPS", 1):
            await refused("PUT", one, {"prompt": body(1, "x" * 2500)["prompt"]}, "together")
            # Somebody over a limit can still make an app smaller.
            self.assertEqual((await self.ask("PUT", one, {"prompt": PROMPT}))[0], 200)
        with patch.object(apps, "_MAX_ALL_BYTES", 2500):
            await refused("POST", "/apps", body(3, "x" * 2000), "together")

    async def test_many_new_apps_at_once_stay_within_the_limit(self):
        apps = sys.modules[self.pack.__name__ + ".py.apps_routes"]
        with patch.object(apps, "_MAX_APPS", 3):
            answers = await asyncio.gather(*(
                self.ask("POST", "/apps", {**self.BODY, "manifest": {
                    "id": APP_ID[:-1] + str(n), "name": "x", "hideWorkflow": True}})
                for n in range(10)
            ))
        self.assertEqual(sorted(status for status, _ in answers), [200] * 3 + [413] * 7)

    async def test_a_new_app_never_replaces_one(self):
        root = os.path.join(self.base, "user", "comfyui-mcp-panel", "apps")

        def named(name, app_id=APP_ID):
            return {**self.BODY, "manifest": {"id": app_id, "name": name, "hideWorkflow": True}}

        answers = await asyncio.gather(*(self.ask("POST", "/apps", named(str(n))) for n in range(8)))
        self.assertEqual(sorted(status for status, _ in answers), [200] + [409] * 7)
        winner = next(str(n) for n, (status, _) in enumerate(answers) if status == 200)
        for app_id in (APP_ID, APP_ID.upper()):
            self.assertEqual((await self.ask("POST", "/apps", named("late", app_id)))[0], 409)
        self.assertEqual((await self.ask("GET", "/apps/" + APP_ID))[1]["name"], winner)
        self.assertEqual(os.listdir(root), [APP_ID])

    async def test_a_new_app_that_cannot_be_written_leaves_nothing(self):
        apps = sys.modules[self.pack.__name__ + ".py.apps_routes"]
        real, written = apps._atomic_write, []

        def full_disk(path, data):
            if written:
                raise OSError(28, "No space left on device", path)
            written.append(path)
            real(path, data)

        with patch.object(apps, "_atomic_write", full_disk), self.assertLogs(level="WARNING"):
            self.assertEqual((await self.ask("POST", "/apps", self.BODY))[0], 400)
        self.assertEqual((await self.ask("GET", "/apps"))[1], {"apps": []})
        self.assertEqual((await self.ask("POST", "/apps", self.BODY))[0], 200)

    async def test_run_status_comes_from_the_queue_without_a_request(self):
        queue = self.server.prompt_queue
        queue.running = [(0, "run-1", {}, {}, [])]
        queue.pending = [(1, "wait-1", {}, {}, [])]
        queue.history = {"done-1": {"outputs": {"1": {"images": []}}, "status": {"status_str": "success"}}}
        with patch("aiohttp.ClientSession", side_effect=AssertionError("no request expected")):
            for prompt_id, state in (("run-1", "running"), ("wait-1", "pending"), ("done-1", "done"), ("no", "unknown")):
                _, body = await self.ask("GET", "/apps/{}/runs/{}".format(APP_ID, prompt_id))
                self.assertEqual(body["status"], state)
                if state == "done":
                    self.assertEqual(body["outputs"], {"1": {"images": []}})
                    self.assertEqual(body["status_detail"], {"status_str": "success"})


if __name__ == "__main__":
    unittest.main()
