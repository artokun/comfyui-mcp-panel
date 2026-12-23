"""resolve-paths answers with full paths on the ComfyUI machine, so another site
must not be able to read them. And a path from a request is judged by its text
before the filesystem sees it: on Windows, resolving a network path already
connects to the machine it names.

Run:
    python browser_tests/unit/test_training_routes.py
"""

import ntpath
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


class PathsAreJudgedBeforeTheyAreTouched(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        routes = web.RouteTableDef()
        training_routes.register(routes, web)
        app = web.Application()
        app.add_routes(routes)
        self.client = TestClient(TestServer(app))
        await self.client.start_server()
        self.addAsyncCleanup(self.client.close)

    async def file(self, path):
        return await self.client.get("/comfyui_mcp_panel/training/file", params={"path": path})

    async def resolve(self, images):
        resp = await self.client.post("/comfyui_mcp_panel/training/resolve-paths", json={"images": images})
        return resp.status, await resp.json()

    async def test_windows_network_paths_never_reach_the_filesystem(self):
        touched = []

        def record(answer):
            def call(path, *_args, **_kwargs):
                touched.append(str(path))
                return answer(path)
            return call

        winpath = types.SimpleNamespace(**{k: getattr(ntpath, k) for k in dir(ntpath) if k[0] != "_"})
        winpath.realpath = record(ntpath.normpath)
        winpath.isfile = record(lambda _path: True)
        winos = types.SimpleNamespace(path=winpath, sep="\\")
        root = r"C:\Users\a\.comfyui-mcp\training"
        folders = types.SimpleNamespace(get_output_directory=lambda: r"C:\ComfyUI\output")
        with patch.object(training_routes, "os", winos), patch.object(
            training_routes, "_training_roots", lambda: [root]
        ), patch.dict(sys.modules, {"folder_paths": folders}):
            for path in (r"\\198.51.100.7\s\a.png", "//198.51.100.7/s/a.png", r"\\?\UNC\198.51.100.7\s\a.png",
                         root + r"\..\..\..\..\..\\198.51.100.7\s\a.png", r"D:\a.png"):
                resp = await self.client.get("/comfyui_mcp_panel/training/file", params={"path": path})
                self.assertEqual(resp.status, 403, path)
            refs = [{"filename": r"\\198.51.100.7\s\a.png"}, {"filename": "a.png", "subfolder": "//198.51.100.7/s"},
                    {"filename": "a.png", "subfolder": r"\\198.51.100.7\s"}, {"filename": r"D:\a.png"},
                    {"filename": "D:a.png"}, {"filename": r"x\..\..\a.png"}]
            _, body = await self.resolve(refs)
            self.assertTrue(all("escapes" in item["error"] for item in body["paths"]), body)
            self.assertFalse([p for p in touched if "198.51.100.7" in p or p.startswith("D:")], touched)
            # Ordinary Windows references still resolve.
            _, body = await self.resolve([{"filename": "a.png", "subfolder": r"day\one"}])
            self.assertEqual(body["paths"][0]["path"], r"C:\ComfyUI\output\day\one\a.png")
            self.assertEqual(training_routes._training_image(root + "/job/a.png")[1], None)

    async def test_training_images_are_served_and_nothing_else(self):
        with tempfile.TemporaryDirectory() as home:
            root = os.path.join(home, "link")
            real = os.path.join(home, "real")
            os.makedirs(os.path.join(real, "job"))
            os.symlink(real, root)
            for name in ("real/job/a.png", "real/job/a.txt", "secret.png"):
                with open(os.path.join(home, name), "wb") as handle:
                    handle.write(b"\x89PNG\r\n\x1a\n")
            os.symlink(os.path.join(home, "secret.png"), os.path.join(real, "job", "out.png"))
            with patch.object(training_routes, "_training_roots", lambda: [root]):
                for path, status in (
                    (root + "/job/a.png", 200),
                    (os.path.realpath(real) + "/job/a.png", 200),  # the trainer may report either spelling
                    (root + "/job/a.txt", 400),
                    (root + "/job/none.png", 404),
                    (root + "/job/out.png", 403),
                    (root + "/../secret.png", 403),
                    (os.path.join(home, "secret.png"), 403),
                    ("job/a.png", 403),
                    (root + "/job/a\0.png", 403),
                ):
                    self.assertEqual((await self.file(path)).status, status, path)

    async def test_bodies_that_are_not_a_short_list_are_refused(self):
        for images in ([], "a", None, [{"filename": "a"}] * (training_routes._MAX_REFS + 1)):
            self.assertEqual((await self.resolve(images))[0], 400)
        resp = await self.client.post("/comfyui_mcp_panel/training/resolve-paths", json=[1])
        self.assertEqual(resp.status, 400)


if __name__ == "__main__":
    unittest.main()
