"""The /civitai/media route fetches on the server, so what it refuses matters:
a redirect to a host that is not CivitAI's, a value that is not one path
segment, and a reply that is a page or script instead of a picture or video.

Run:
    python browser_tests/unit/test_civitai_media_route.py
"""

import asyncio
import os
import socket
import sys
import unittest
from unittest.mock import AsyncMock, patch

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "py"))

from aiohttp import web  # noqa: E402
from aiohttp.test_utils import TestClient, TestServer  # noqa: E402

import civitai_proxy as cp  # noqa: E402

ROUTE = "/comfyui_mcp_panel/civitai/media"
JPEG = b"\xff\xd8\xff\xe0" + b"j" * 40
SVG = b"<svg xmlns='http://www.w3.org/2000/svg'><script>1</script></svg>"
HTML = b"<!doctype html><script>1</script>"
MP4 = b"\x00\x00\x00\x20ftypisom" + b"m" * 40
WEBM = b"\x1a\x45\xdf\xa3\x01\x00\x00\x00\x00\x00\x00\x1f\x42\x82\x84webm"
# What the image host answers: (Content-Type, body) by requested id.
REPLIES = {
    "jpeg": ("image/jpeg", JPEG),
    "untyped": ("application/octet-stream", JPEG),
    "mislabelled": ("image/png", JPEG),
    "video": ("video/mp4", MP4),
    "webm": ("video/webm", WEBM),
    "html": ("text/html", HTML),
    "svg": ("image/svg+xml", SVG),
    "svg-as-jpeg": ("image/jpeg", SVG),
    "html-as-png": ("image/png", HTML),
    "html-untyped": ("application/octet-stream", HTML),
    "html-as-video": ("video/mp4", HTML),
    "jpeg-as-html": ("text/html", JPEG),
    "empty": ("image/jpeg", b""),
}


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
            ctype, body = REPLIES.get(kind, REPLIES["jpeg"])
            return web.Response(body=body, headers={"Content-Type": ctype})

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

    async def test_pictures_and_videos_are_served_as_what_their_bytes_are(self):
        for uuid, ctype in (("jpeg", "image/jpeg"), ("untyped", "image/jpeg"), ("mislabelled", "image/jpeg"),
                            ("video", "video/mp4"), ("webm", "video/webm")):
            resp = await self.get(uuid)
            self.assertEqual((resp.status, resp.content_type), (200, ctype), uuid)
            self.assertEqual(resp.headers["X-Content-Type-Options"], "nosniff")
            self.assertEqual(await resp.read(), REPLIES[uuid][1])

    async def test_a_page_or_svg_is_refused_whatever_it_claims_to_be(self):
        for uuid in ("svg", "svg-as-jpeg", "html", "html-as-png", "html-untyped", "html-as-video",
                     "jpeg-as-html", "empty"):
            resp = await self.get(uuid)
            self.assertEqual(resp.status, 502, uuid)
            self.assertNotIn(b"<", await resp.read())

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

    async def test_the_address_that_was_checked_is_the_one_that_is_dialed(self):
        # The name passes the check, then answers with this machine when it is dialed.
        dialed = []

        async def connected(_reader, writer):
            dialed.append(1)
            writer.close()

        listener = await asyncio.start_server(connected, "127.0.0.1", 0)
        self.addCleanup(listener.close)
        port = listener.sockets[0].getsockname()[1]
        self.location = "https://blobs-b2.civitai.com:{}/private".format(port)
        answer = [{"hostname": "blobs-b2.civitai.com", "host": "127.0.0.1", "port": port,
                   "family": socket.AF_INET, "proto": 0, "flags": 0}]
        with patch.object(cp, "_resolves_public", AsyncMock(return_value=True)), \
                patch("aiohttp.resolver.ThreadedResolver.resolve", AsyncMock(return_value=answer)):
            self.assertEqual((await self.get("redirect")).status, 502)
            self.assertEqual(dialed, [])
            # The guard is what stopped it: without it the same answer is dialed.
            with patch.object(cp, "_ip_public", return_value=True):
                await self.get("redirect")
            self.assertEqual(dialed, [1])

    async def test_a_vpn_that_answers_with_private_addresses_does_not_block_civitai_itself(self):
        # Such a VPN names a non-public address for every host. The first address is
        # this module's own constant; only a redirect can name another.
        base = "http://localhost:{}/cdn".format(self.client.port)
        with patch.object(cp, "_CDN_BASE", base), patch.object(cp, "_ip_public", return_value=False):
            self.assertEqual((await self.get("jpeg")).status, 200)
            self.location = "https://blobs-b2.civitai.com/a.jpg"
            self.assertEqual((await self.get("redirect")).status, 502)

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
