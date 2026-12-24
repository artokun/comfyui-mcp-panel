"""One check per behaviour the Comfy Registry has flagged, for every route at once.

The other route tests cover single routes in depth. These cover the whole pack, so a
new route or a new outgoing request is checked from its first commit. If one of these
fails, change the behaviour. Do not reword the code to get past the check.

Run:
    python browser_tests/unit/test_registry_flags.py
"""

import ast
import asyncio
import json
import logging
import os
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from test_route_callers import _REPO, APP_ID, P, PROMPT, REMOTE, _Case  # noqa: E402

# A caller on another computer, through a proxy on this one.
FAR = {"Host": "comfy.example", "X-Forwarded-For": REMOTE}

FOREIGN = (
    {"Origin": "https://other.example"},
    {"Origin": "null"},
    {"Referer": "https://other.example/"},
    {"Sec-Fetch-Site": "cross-site"},
)

# Routes that answer any caller, each with its reason. They change nothing, and what
# they say is public. Every other route must refuse another site's page.
OPEN = {
    ("GET", "/version"): "the installed version and what this caller may use",
    ("GET", "/status"): "whether an agent runs; the install path is for local callers only",
    ("GET", "/backends"): "which agent programs are installed",
    ("GET", "/civitai/oauth/status"): "says signed out to a caller that may not use the session",
    ("POST", "/connect"): "reports whether an agent runs; starts nothing",
    ("POST", "/disconnect"): "reports whether an agent runs; stops nothing",
    ("POST", "/reload"): "returns the fixed start command",
    ("POST", "/hard_restart"): "returns the fixed start command",
}

# The only request that does not say what to do with a redirect: the launcher on this
# computer, at a fixed loopback address.
REDIRECTS_NOT_SET = {("__init__.py", "_launcher_request")}


def shipped_python():
    paths = [os.path.join(_REPO, "__init__.py")]
    folder = os.path.join(_REPO, "py")
    paths += [os.path.join(folder, name) for name in sorted(os.listdir(folder)) if name.endswith(".py")]
    for path in paths:
        with open(path, encoding="utf-8") as handle:
            yield os.path.relpath(path, _REPO).replace(os.sep, "/"), ast.parse(handle.read())


def requests_without_a_redirect_rule(tree):
    """Names of the functions that send a request and don't pass ``allow_redirects=False``.

    A request is ``async with <x>.get/post/...(url, ...)``, which is how aiohttp is used."""
    found = []

    def visit(node, function):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            function = node.name
        if isinstance(node, ast.AsyncWith):
            for item in node.items:
                call = item.context_expr
                if not (isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute)):
                    continue
                if call.func.attr not in ("get", "post", "put", "patch", "delete", "head", "options", "request"):
                    continue
                given = [k.value for k in call.keywords if k.arg == "allow_redirects"]
                if not (given and isinstance(given[0], ast.Constant) and given[0].value is False):
                    found.append(function)
        for child in ast.iter_child_nodes(node):
            visit(child, function)

    visit(tree, None)
    return found


class EveryRoute(_Case):
    async def asyncSetUp(self):
        # unittest turns asyncio's debug mode on, and aiohttp then puts tracebacks in its
        # answers. ComfyUI doesn't run that way.
        asyncio.get_running_loop().set_debug(False)
        await super().asyncSetUp()
        # Something to lose, and something to read. Our own folder exists from first use.
        app = {"manifest": {"id": APP_ID, "name": "x", "hideWorkflow": True}, "prompt": PROMPT}
        self.assertEqual((await self.ask("POST", "/apps", app))[0], 200)

    def routes(self):
        found = set()
        for route in self.client.server.app.router.routes():
            if route.method != "HEAD":
                found.add((route.method, route.resource.canonical[len(P):]))
        self.assertGreater(len(found), 20)
        return sorted(found)

    async def call(self, method, path, headers=None):
        path = path.replace("{id}", APP_ID).replace("{prompt_id}", "abc")
        body = None if method == "GET" else {}
        return await self.ask(method, path, body, headers)

    def files(self):
        found = {}
        for folder, _, names in os.walk(self.base):
            found[folder] = None
            for name in names:
                with open(os.path.join(folder, name), "rb") as handle:
                    found[os.path.join(folder, name)] = handle.read()
        return found

    def assert_no_path(self, body, where):
        text = json.dumps(body)
        for private in (self.base, _REPO, os.path.expanduser("~")):
            self.assertNotIn(json.dumps(private)[1:-1], text, where)

    async def test_another_site_is_refused_everywhere_but_on_the_open_routes(self):
        """unauthenticated-side-effect, config-poisoning"""
        before = self.files()
        for method, path in self.routes():
            for headers in FOREIGN:
                with self.subTest(route=(method, path), headers=headers):
                    status, _ = await self.call(method, path, headers)
                    if (method, path) in OPEN:
                        self.assertNotIn(status, (403, 404, 500))
                    else:
                        self.assertEqual(status, 403)
        self.assertEqual(self.files(), before)

    async def test_the_open_list_names_only_routes_that_exist(self):
        self.assertEqual(set(OPEN) - set(self.routes()), set())

    async def test_no_answer_gives_another_computer_or_site_a_full_path(self):
        """information-disclosure"""
        for method, path in self.routes():
            with self.subTest(route=(method, path)):
                self.assert_no_path((await self.call(method, path, FAR))[1], "another computer")
                self.assert_no_path((await self.call(method, path, FOREIGN[0]))[1], "another site")

    async def test_a_file_error_never_puts_its_path_in_an_answer(self):
        """information-disclosure"""
        secret = os.path.join(self.base, "private-folder")
        calls = []
        # Each refused file is logged with a traceback, on purpose.
        logging.disable(logging.CRITICAL)
        self.addCleanup(logging.disable, logging.NOTSET)

        def denied(*_args, **_kwargs):
            calls.append(1)
            raise PermissionError(13, "Permission denied", secret)

        for method, path in self.routes():
            with self.subTest(route=(method, path)):
                with patch("builtins.open", denied), patch("os.scandir", denied), patch(
                    "os.listdir", denied
                ), patch("os.makedirs", denied):
                    _, body = await self.call(method, path, {"Origin": self.own})
                self.assertNotIn("private-folder", json.dumps(body))
        self.assertTrue(calls)


class StartCommand(_Case):
    async def test_the_start_command_never_contains_what_a_caller_sent(self):
        """command-injection: people paste this command into a terminal."""
        plain = (await self.ask("POST", "/connect", {}))[1]["start_command"]
        for given in ("http://other.example;marker", "http://$(marker)", "http://other.example/`marker`"):
            for path, body in (
                ("/connect", {"comfyui_url": given}),
                ("/reload", {"comfyui_url": given}),
                ("/hard_restart", {"comfyui_url": given}),
            ):
                _, answer = await self.ask("POST", path, body)
                self.assertEqual(answer["start_command"], plain, (path, given))
        self.assertRegex(plain, r"\A[a-z0-9@ -]+\Z")


class EveryRequest(unittest.TestCase):
    """ssrf, data-exfiltration: a redirect must not choose where the server connects."""

    def test_no_request_follows_a_redirect_by_itself(self):
        found = {(file, name) for file, tree in shipped_python() for name in requests_without_a_redirect_rule(tree)}
        self.assertEqual(found, REDIRECTS_NOT_SET)

    def test_the_launcher_is_only_ever_on_this_computer(self):
        source = next(tree for file, tree in shipped_python() if file == "__init__.py")
        hosts = [
            ast.literal_eval(node.value)
            for node in source.body
            if isinstance(node, ast.Assign) and getattr(node.targets[0], "id", "") == "_BRIDGE_HOST"
        ]
        self.assertEqual(hosts, ["127.0.0.1"])

    def test_the_check_sees_a_request_that_follows_redirects(self):
        for extra, expected in (("", ["f"]), (", allow_redirects=True", ["f"]), (", allow_redirects=False", [])):
            code = "async def f(s, u):\n    async with s.get(u{}) as r:\n        return r\n".format(extra)
            self.assertEqual(requests_without_a_redirect_rule(ast.parse(code)), expected)


if __name__ == "__main__":
    unittest.main()
