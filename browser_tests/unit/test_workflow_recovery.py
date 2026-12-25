"""Run the conditional workflow route over temporary ComfyUI user files."""

import asyncio
import hashlib
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "py"))
import workflow_recovery as recovery  # noqa: E402

ROUTE = "/comfyui_mcp_panel/workflow/recover-save"
NAME = "workflows/영상/H3 한글 테스트.json"
ORIGIN = "http://comfy.local:8188"
HEADERS = {"Origin": ORIGIN, "Sec-Fetch-Site": "same-origin", "Comfy-User": "alice"}


def graph(n, uid="same"):
    return json.dumps({
        "nodes": [{"id": i} for i in range(n)],
        "links": [],
        "extra": {"comfyui_mcp": {"workflow_uuid": uid}},
    })


class Users:
    def __init__(self, root):
        self.root = root

    def get_request_user_filepath(self, request, name, *, create_dir):
        if create_dir:
            raise ValueError("unexpected directory creation")
        user = request.headers.get("Comfy-User")
        if user not in ("alice", "bob"):
            raise KeyError("user")
        return str(self.root / user / (name or ""))


class WorkflowRecovery(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.file = self.root / "alice" / NAME
        self.other = self.root / "bob" / NAME
        self.old = graph(1).encode()
        for path in (self.file, self.other):
            path.parent.mkdir(parents=True)
            path.write_bytes(self.old)
        self.body = dict(path=NAME, baseline_sha256=hashlib.sha256(self.old).hexdigest(), graph_json=graph(2))
        routes = web.RouteTableDef()
        recovery.register(routes, web, Users(self.root), lambda r: r.headers.get("Origin") != ORIGIN)
        app = web.Application()
        app.add_routes(routes)
        self.client = TestClient(TestServer(app))
        await self.client.start_server()
        self.addAsyncCleanup(self.client.close)

    async def send(self, body=None, headers=HEADERS):
        async with self.client.post(ROUTE, json=self.body if body is None else body, headers=headers) as res:
            return res.status

    async def test_correct_user_and_duplicate_response(self):
        self.assertEqual(await self.send(), 200)
        self.assertEqual(self.file.read_bytes(), graph(2).encode())
        self.assertEqual(self.other.read_bytes(), self.old)
        with patch.object(recovery.os, "replace", side_effect=AssertionError("duplicate write")):
            self.assertEqual(await self.send(), 200)

    async def test_changed_or_deleted_file_cannot_be_replaced(self):
        self.file.write_bytes(graph(3).encode())
        self.assertEqual(await self.send(), 409)
        self.assertEqual(self.file.read_bytes(), graph(3).encode())
        self.file.unlink()
        self.assertEqual(await self.send(), 409)
        self.assertFalse(self.file.exists())

    async def test_change_while_preparing_the_replacement(self):
        with patch.object(recovery.os, "fsync", side_effect=lambda _fd: self.file.write_bytes(graph(9).encode())):
            self.assertEqual(await self.send(), 409)
        self.assertEqual(self.file.read_bytes(), graph(9).encode())
        self.assertEqual(list(self.file.parent.iterdir()), [self.file])

    async def test_concurrent_different_edits_have_one_winner(self):
        statuses = await asyncio.gather(self.send(), self.send(dict(self.body, graph_json=graph(4))))
        self.assertEqual(sorted(statuses), [200, 409])
        self.assertIn(self.file.read_bytes(), [graph(2).encode(), graph(4).encode()])

    async def test_identity_and_workflow_shape(self):
        for text, status in [(graph(2, "other"), 409), ("null", 400), ("{}", 400),
                             ('{"nodes":{},"links":[]}', 400), ("{", 400)]:
            self.assertEqual(await self.send(dict(self.body, graph_json=text)), status)
        self.assertEqual(await self.send(dict(self.body, baseline_sha256="0" * 64)), 409)
        self.assertEqual(self.file.read_bytes(), self.old)

    async def test_only_same_origin_browser_and_known_user(self):
        for headers in ({}, {"Origin": ORIGIN}, {"Sec-Fetch-Site": "same-origin"},
                        dict(HEADERS, Origin="https://other.example"),
                        {**HEADERS, "Sec-Fetch-Site": "cross-site"}, {**HEADERS, "Comfy-User": "unknown"}):
            self.assertEqual(await self.send(headers=headers), 403)
        async with self.client.post(ROUTE, json=self.body, headers={"Origin": ORIGIN}) as res:
            body = await res.json()
        self.assertEqual((body["saved"], body["error"]), (False, "cross_origin_denied"))
        self.assertIn("only answers the ComfyUI page", body["message"])
        async with self.client.post(ROUTE, data="{}", headers=HEADERS) as res:
            self.assertEqual(res.status, 415)
        with patch.object(recovery, "_MAX_BODY", 10):
            self.assertEqual(await self.send(), 413)
        with patch.object(recovery, "_MAX_GRAPH", 10):
            self.assertEqual(await self.send(), 413)
        self.assertEqual(self.file.read_bytes(), self.old)

    async def test_rejects_other_paths(self):
        for name in ("models/x.json", "/workflows/x.json", "workflows//x.json", "workflows/./x.json",
                     "workflows/../x.json", "workflows/%2e%2e/x.json", "workflows/a\\x.json",
                     "workflows/other.txt", "workflows/C:/x.json", "workflows/dir./x.json", 1, None):
            self.assertEqual(await self.send(dict(self.body, path=name)), 400, name)
        self.assertEqual(self.file.read_bytes(), self.old)

    async def test_links_and_parent_links(self):
        self.file.unlink()
        try:
            os.link(self.other, self.file)
        except OSError:
            self.skipTest("hard links unavailable")
        self.assertEqual(await self.send(), 400)
        self.file.unlink()
        try:
            self.file.symlink_to(self.other)
        except OSError:
            self.skipTest("symbolic links unavailable")
        self.assertEqual(await self.send(), 400)
        self.file.unlink()
        self.file.parent.rmdir()
        self.file.parent.symlink_to(self.other.parent, target_is_directory=True)
        self.assertEqual(await self.send(), 400)
        self.assertEqual(self.other.read_bytes(), self.old)


if __name__ == "__main__":
    unittest.main()
