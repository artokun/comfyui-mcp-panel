"""Unit tests for _provider_auth / _provider_state sign-in readiness.

Dev-only. Run from the repo root:

    python -m unittest browser_tests.unit.test_provider_auth

The Comfy Registry flagged 0.15.184 as credential-exfiltration because the pack
opened Claude's login file and probed Codex's and Gemini's. The pack must not
touch another tool's login/token files at all: sign-in status for Claude, Codex
and Gemini is the orchestrator's to report (its bridge `backends` frame, which
the panel prefers, and its degraded connect ack for a signed-out session). The
host probe therefore reports `auth: None` ("unknown, don't block") for them.
"""

import builtins
import importlib.util
import os
import tempfile
import unittest
from unittest.mock import patch

_REPO = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..")


def _load_init():
    spec = importlib.util.spec_from_file_location(
        "cmcp_panel_init", os.path.join(_REPO, "__init__.py")
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


mod = _load_init()

_LOGIN_BACKENDS = ("claude", "codex", "gemini", "dsh")


class ProviderAuthNeverReadsLoginFiles(unittest.TestCase):
    def setUp(self):
        # A fake home with every dot-dir a login CLI might use, so a probe that
        # crept back in would have something to find.
        self._home = tempfile.mkdtemp(prefix="cmcp-home-")
        for sub in (".claude", ".codex", ".gemini"):
            os.makedirs(os.path.join(self._home, sub), exist_ok=True)
        self._orig_expanduser = os.path.expanduser
        os.path.expanduser = lambda p: (
            self._home if p == "~" else self._orig_expanduser(p)
        )
        # Record every filesystem touch under the fake home.
        self.touched = []
        home = self._home

        def _spy(fn, name):
            def wrapped(path, *args, **kwargs):
                if isinstance(path, (str, os.PathLike)) and str(os.fspath(path)).startswith(home):
                    self.touched.append((name, str(os.fspath(path))))
                return fn(path, *args, **kwargs)

            return wrapped

        self._orig = {
            "open": builtins.open,
            "isfile": os.path.isfile,
            "exists": os.path.exists,
            "stat": os.stat,
        }
        builtins.open = _spy(self._orig["open"], "open")
        os.path.isfile = _spy(self._orig["isfile"], "isfile")
        os.path.exists = _spy(self._orig["exists"], "exists")
        os.stat = _spy(self._orig["stat"], "stat")

    def tearDown(self):
        builtins.open = self._orig["open"]
        os.path.isfile = self._orig["isfile"]
        os.path.exists = self._orig["exists"]
        os.stat = self._orig["stat"]
        os.path.expanduser = self._orig_expanduser

    def test_login_backends_report_unknown(self):
        for backend in _LOGIN_BACKENDS:
            self.assertIsNone(mod._provider_auth(backend), msg=backend)

    def test_no_file_under_home_dot_dirs_is_touched(self):
        for backend in _LOGIN_BACKENDS:
            mod._provider_auth(backend)
        # Nothing under the user's home at all: no open, no stat, no isfile.
        self.assertEqual(self.touched, [])

    def test_unknown_auth_does_not_block_an_installed_cli(self):
        orig = mod._provider_cli
        mod._provider_cli = lambda provider: True
        try:
            for backend in _LOGIN_BACKENDS:
                self.assertEqual(
                    mod._provider_state(backend),
                    {"cli": True, "auth": None, "ready": True},
                    msg=backend,
                )
        finally:
            mod._provider_cli = orig

    def test_missing_cli_is_still_not_ready(self):
        orig = mod._provider_cli
        mod._provider_cli = lambda provider: False
        try:
            for backend in _LOGIN_BACKENDS:
                self.assertEqual(
                    mod._provider_state(backend),
                    {"cli": False, "auth": None, "ready": False},
                    msg=backend,
                )
        finally:
            mod._provider_cli = orig


class InitSourceNamesNoLoginFiles(unittest.TestCase):
    """Regression: the shipped __init__.py must not name another tool's login
    files, in code or comments (a reviewer reads both)."""

    FORBIDDEN = (
        ".credentials.json",
        "claudeAiOauth",
        "oauth_creds",
        "GEMINI_CLI_HOME",
        '".codex"',
        '".gemini"',
        '".claude"',
    )

    def test_no_credential_path_literals(self):
        import re

        with open(os.path.join(_REPO, "__init__.py"), encoding="utf-8") as fh:
            src = fh.read()
        hits = [token for token in self.FORBIDDEN if token in src]
        # `auth.json` as a whole file name (not e.g. the panel's own
        # civitai-oauth.json, which lives in py/ and is ours).
        if re.search(r"(?<![\w-])auth\.json", src):
            hits.append("auth.json")
        self.assertEqual(hits, [])


class ProviderAuthDsh(unittest.TestCase):
    def test_explicit_dsh_path_is_host_only_and_absolute(self):
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, "bin.js")
            with open(path, "w", encoding="utf-8") as f:
                f.write("throw Error('must not execute')")
            with patch.dict(os.environ, COMFYUI_MCP_DSH_BIN=path):
                self.assertTrue(mod._provider_cli("dsh"))
            with patch.dict(os.environ, COMFYUI_MCP_DSH_BIN="bin.js"):
                self.assertFalse(mod._provider_cli("dsh"))

    def test_dsh_shim_needs_the_npm_package(self):
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, "dsh.cmd")
            with open(path, "w", encoding="utf-8") as f:
                f.write("exit 1")
            with patch.dict(os.environ, COMFYUI_MCP_DSH_BIN=path):
                self.assertFalse(mod._provider_cli("dsh"))
                package = os.path.join(root, "node_modules", "@deepseek-ai", "dsh")
                os.makedirs(os.path.join(package, "lib"))
                with open(os.path.join(package, "lib", "bin.js"), "w", encoding="utf-8"):
                    pass
                with open(os.path.join(package, "package.json"), "w", encoding="utf-8") as f:
                    f.write('{"name":"@deepseek-ai/dsh","bin":{"dsh":"./lib/bin.js"}}')
                self.assertTrue(mod._provider_cli("dsh"))


if __name__ == "__main__":
    unittest.main()
