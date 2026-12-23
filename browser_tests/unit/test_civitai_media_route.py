"""The /civitai/media route fetches on the server, so what it refuses matters:
a redirect to a host that is not CivitAI's, a value that is not one path
segment, and a reply that is a page or script instead of a picture or video.

Run:
    python browser_tests/unit/test_civitai_media_route.py
"""

import os
import sys
import unittest
from unittest.mock import AsyncMock, patch

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "py"))

from aiohttp import web  # noqa: E402
from aiohttp.test_utils import TestClient, TestServer  # noqa: E402

import civitai_proxy as cp  # noqa: E402

ROUTE = "/comfyui_mcp_panel/civitai/media"


class MediaRoute(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.private_hits = 0
        self.location = "/private"
        routes = web.RouteTableDef()
        cp.register(routes, web)
        app = web.Application()
        app.add_routes(routes)

        async def cdn(request):
            kind = request.match_info["uuid"]
            if kind == "redirect":
                raise web.HTTPMovedPermanently(location=self.location)
            ctype = {"html": "text/html", "svg": "image/svg+xml", "video": "video/mp4",
                     "binary": "application/octet-stream"}.get(kind, "image/jpeg")
            return web.Response(body=b"bytes", content_type=ctype)

        async def private(_request):
            self.private_hits += 1
            return web.Response(body=b"secret", content_type="image/jpeg")

        app.router.add_get("/cdn/{uuid}/{transform}/{name}", cdn)
        app.router.add_get("/private", private)
        self.client = TestClient(TestServer(app))
        await self.client.start_server()
        patcher = patch.object(cp, "_CDN_BASE", str(self.client.make_url("/cdn")))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addAsyncCleanup(self.client.close)

    async def get(self, uuid="ok", transform="width=450", ext="jpeg"):
        return await self.client.get(ROUTE, params={"uuid": uuid, "transform": transform, "ext": ext})

    async def test_pictures_and_videos_are_served(self):
        for uuid, ctype in (("ok", "image/jpeg"), ("video", "video/mp4"), ("binary", "application/octet-stream")):
            resp = await self.get(uuid)
            self.assertEqual((resp.status, resp.content_type), (200, ctype))
            self.assertEqual(resp.headers["X-Content-Type-Options"], "nosniff")
            self.assertEqual(await resp.read(), b"bytes")

    async def test_every_shape_the_panel_asks_for_is_accepted(self):
        for transform, ext in (
            ("anim=false,transcode=true,width=450,original=false,optimized=true", "jpeg"),
            ("transcode=true,width=450,optimized=true", "mp4"),
            ("original=true", "jpeg"),
        ):
            resp = await self.get("936f0e8d-c76f-4aa7-8b5c-37349f9b7da7", transform, ext)
            self.assertEqual(resp.status, 200, transform)

    async def test_a_redirect_to_this_machine_is_not_followed(self):
        for location in ("/private", str(self.client.make_url("/private"))):
            self.location = location
            self.assertEqual((await self.get("redirect")).status, 502)
        self.assertEqual(self.private_hits, 0)

    async def test_redirects_need_https_an_approved_host_and_a_public_address(self):
        for location, public in (
            ("http://blobs-b2.civitai.com/a.jpg", True),
            ("https://example.com/a.jpg", True),
            ("https://civitai.com.example.com/a.jpg", True),
            ("https://blobs-b2.civitai.com/a.jpg", False),
        ):
            self.location = location
            with patch.object(cp, "_resolves_public", AsyncMock(return_value=public)):
                self.assertEqual((await self.get("redirect")).status, 502, location)

    async def test_values_that_are_not_one_plain_segment_are_refused(self):
        for bad in (
            {"uuid": "../../private"}, {"uuid": "a?b"}, {"uuid": "a#b"}, {"uuid": ""}, {"uuid": "a/b"},
            {"transform": "../x"}, {"transform": "a?b=c"}, {"transform": ".."},
            {"ext": "html"}, {"ext": "svg"}, {"ext": "jpeg/../../x"},
        ):
            self.assertEqual((await self.get(**bad)).status, 400, bad)

    async def test_pages_and_svg_are_not_served_from_comfyui(self):
        for uuid in ("html", "svg"):
            self.assertEqual((await self.get(uuid)).status, 502, uuid)


if __name__ == "__main__":
    unittest.main()
