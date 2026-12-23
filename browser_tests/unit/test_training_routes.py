"""resolve-paths answers with full paths on the ComfyUI machine, so another site
must not be able to read them.

Run:
    python browser_tests/unit/test_training_routes.py
"""

import os
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "py"))

from aiohttp import web  # noqa: E402
from aiohttp.test_utils import TestClient, TestServer  # noqa: E402

import training_routes  # noqa: E402


class ResolvePaths(unittest.IsolatedAsyncioTestCase):
    async def test_only_the_comfyui_page_gets_paths(self):
        routes = web.RouteTableDef()
        training_routes.register(
            routes, web, cross_origin_denial=lambda r: "no" if r.headers.get("Origin") == "https://example.com" else None
        )
        app = web.Application()
        app.add_routes(routes)
        client = TestClient(TestServer(app))
        await client.start_server()
        self.addAsyncCleanup(client.close)
        with tempfile.TemporaryDirectory() as out:
            open(os.path.join(out, "a.png"), "wb").close()
            fake = types.SimpleNamespace(get_output_directory=lambda: out)
            with patch.dict(sys.modules, {"folder_paths": fake}):
                async def ask(headers):
                    return await client.post(
                        "/comfyui_mcp_panel/training/resolve-paths",
                        json={"images": [{"filename": "a.png"}]}, headers=headers,
                    )

                refused = await ask({"Origin": "https://example.com"})
                self.assertEqual(refused.status, 403)
                self.assertNotIn("a.png", await refused.text())
                allowed = await ask({})
                self.assertEqual(allowed.status, 200)
                self.assertEqual((await allowed.json())["paths"][0]["path"], os.path.join(os.path.realpath(out), "a.png"))


if __name__ == "__main__":
    unittest.main()
