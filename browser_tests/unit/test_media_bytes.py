"""Files served from ComfyUI's origin are images by their bytes, whatever they
are called: app thumbnails and training samples through their real routes.

Run:
    python browser_tests/unit/test_media_bytes.py
"""

import base64
import os
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "py"))

from aiohttp import web  # noqa: E402
from aiohttp.test_utils import TestClient, TestServer  # noqa: E402

import apps_routes  # noqa: E402
import media_bytes  # noqa: E402
import training_routes  # noqa: E402

APP_ID = "123e4567-e89b-42d3-a456-426614174000"
PROMPT = {"1": {"class_type": "SaveImage", "inputs": {}}}
IMAGES = {
    "image/png": b"\x89PNG\r\n\x1a\n" + b"\0" * 30,
    "image/jpeg": b"\xff\xd8\xff\xe0" + b"\0" * 30,
    "image/gif": b"GIF89a" + b"\0" * 30,
    "image/webp": b"RIFF\x10\0\0\0WEBPVP8 " + b"\0" * 30,
    "image/avif": b"\0\0\0\x20ftypavif" + b"\0" * 30,
}
OTHERS = {
    "svg": b"<svg xmlns='http://www.w3.org/2000/svg'><script>1</script></svg>",
    "svg with xml header": b"<?xml version='1.0'?><svg/>",
    "html": b"<!doctype html><script>1</script>",
    "html after space": b"\n\n  <html>",
    "bmp": b"BM" + b"\0" * 40,
    "tiff": b"II*\0" + b"\0" * 40,
    "heic": b"\0\0\0\x20ftypheic" + b"\0" * 30,
    "heic with a generic brand": b"\0\0\0\x18ftypmif1\0\0\0\0mif1heic" + b"\0" * 30,
    "avif named only after the brand list": b"\0\0\0\x14ftypmif1\0\0\0\0mif1avif" + b"\0" * 30,
    "riff that is not webp": b"RIFF\x10\0\0\0WAVEfmt ",
    "png signature cut short": b"\x89PNG",
    "matroska": b"\x1a\x45\xdf\xa3\x01\0\0\0\0\0\0\x1f\x42\x82\x88matroska",
    "empty": b"",
}


class Types(unittest.TestCase):
    def test_images(self):
        for kind, data in IMAGES.items():
            self.assertEqual(media_bytes.image_type(data), kind)
            self.assertIsNone(media_bytes.video_type(data), kind)
        for name, data in OTHERS.items():
            self.assertIsNone(media_bytes.image_type(data), name)
            self.assertIsNone(media_bytes.video_type(data), name)


    def test_avif_under_a_generic_brand(self):
        data = b"\0\0\0\x1cftypmif1\0\0\0\0mif1avifmiaf" + b"\0" * 30
        self.assertEqual(media_bytes.image_type(data), "image/avif")

    def test_mp4_brands(self):
        for brand in (b"isom", b"mp42", b"M4V ", b"M4VH", b"3gp5", b"cmfc", b"hvc1", b"qt  "):
            data = b"\0\0\0\x20ftyp" + brand + b"\0" * 30
            self.assertEqual(media_bytes.video_type(data), "video/mp4", brand)
            self.assertIsNone(media_bytes.image_type(data), brand)


class ServedFiles(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = os.path.realpath(tmp.name)
        folders = types.SimpleNamespace(get_user_directory=lambda: self.home)
        for patcher in (patch.dict(sys.modules, {"folder_paths": folders}),
                        patch.object(training_routes, "_training_roots", lambda: [self.home])):
            patcher.start()
            self.addCleanup(patcher.stop)
        routes = web.RouteTableDef()
        apps_routes.register(routes, web)
        training_routes.register(routes, web)
        app = web.Application(client_max_size=32 * 1024 * 1024)
        app.add_routes(routes)
        self.client = TestClient(TestServer(app))
        await self.client.start_server()
        self.addAsyncCleanup(self.client.close)

    def app(self, data):
        return {"manifest": {"id": APP_ID, "name": "x", "hideWorkflow": True}, "prompt": PROMPT,
                "thumbnail_b64": base64.b64encode(data).decode()}

    async def assert_served(self, resp, kind, data):
        self.assertEqual((resp.status, resp.content_type), (200, kind))
        self.assertEqual(resp.headers["X-Content-Type-Options"], "nosniff")
        self.assertEqual(await resp.read(), data)

    async def test_thumbnails(self):
        apps, one = "/comfyui_mcp_panel/apps", "/comfyui_mcp_panel/apps/" + APP_ID
        for name, data in OTHERS.items():
            if data:  # an empty thumbnail means none was given
                resp = await self.client.post(apps, json=self.app(data))
                self.assertEqual(resp.status, 400, name)
                self.assertIn("PNG", (await resp.json())["error"])
        # Nothing was left behind by the refused ones.
        self.assertEqual((await self.client.get(one)).status, 404)
        self.assertEqual((await self.client.post(apps, json=self.app(IMAGES["image/png"]))).status, 200)
        for kind, data in IMAGES.items():
            self.assertEqual((await self.client.put(one, json=self.app(data))).status, 200)
            await self.assert_served(await self.client.get(one + "/thumbnail"), kind, data)
        self.assertEqual((await self.client.put(one, json=self.app(OTHERS["svg"]))).status, 400)
        await self.assert_served(await self.client.get(one + "/thumbnail"), "image/avif", IMAGES["image/avif"])

    async def test_a_thumbnail_saved_before_this_check(self):
        one = "/comfyui_mcp_panel/apps/" + APP_ID
        await self.client.post("/comfyui_mcp_panel/apps", json=self.app(IMAGES["image/png"]))
        path = os.path.join(apps_routes._bundle_dir(apps_routes._apps_root(), APP_ID), "thumbnail.png")
        with open(path, "wb") as handle:
            handle.write(OTHERS["svg"])
        self.assertEqual((await self.client.get(one + "/thumbnail")).status, 415)

    async def test_training_samples(self):
        async def get(name, data):
            path = os.path.join(self.home, name)
            with open(path, "wb") as handle:
                handle.write(data)
            return await self.client.get("/comfyui_mcp_panel/training/file", params={"path": path})

        for kind in ("image/png", "image/jpeg", "image/gif", "image/webp"):
            await self.assert_served(await get("a.png", IMAGES[kind]), kind, IMAGES[kind])
        for name, data in OTHERS.items():
            self.assertEqual((await get("a.png", data)).status, 415, name)
        self.assertEqual((await get("a.svg", OTHERS["svg"])).status, 400)


if __name__ == "__main__":
    unittest.main()
