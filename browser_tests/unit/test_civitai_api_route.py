"""aiohttp-LEVEL integration tests for the /civitai/api passthrough route (#705).

The panel's user-facing CivitAI error now QUOTES the upstream response body, so
this route's contract matters in a way it did not before: it must hand the body
back verbatim with the upstream status — whatever shape that body is in (JSON,
HTML, empty) — and it must bound what it buffers without ever truncating a body
into unparseable garbage.

These mount the REAL route via civitai_proxy.register — exactly as __init__.py
does — in a live aiohttp Application, driven against a mock "civitai" upstream.

Run (needs aiohttp, i.e. ComfyUI's interpreter):
    python -m unittest browser_tests.unit.test_civitai_api_route
    python browser_tests/unit/test_civitai_api_route.py
"""

import os
import re
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "py"))

from aiohttp import web  # noqa: E402
from aiohttp.test_utils import TestClient, TestServer  # noqa: E402

import civitai_proxy as cp  # noqa: E402

# The exact body CivitAI served during the outage reported in #705 (the em dash
# is spelled as an escape so this file stays plain ASCII).
OUTAGE_BODY = '{"error":"Model search is temporarily overloaded \\u2014 please retry."}'
# A CDN/edge error page: a 5xx that never reached the API at all.
HTML_BODY = "<!DOCTYPE html><html><body><h1>503 Service Temporarily Unavailable</h1></body></html>"


def _build_app():
    """Mount the real /api route plus the mock upstream it proxies to."""
    routes = web.RouteTableDef()
    cp.register(routes, web)

    async def mock_models(request):
        case = request.query.get("case", "ok")
        if case == "outage":
            return web.Response(body=OUTAGE_BODY, status=503, content_type="application/json")
        if case == "html":
            return web.Response(body=HTML_BODY, status=503, content_type="text/html")
        if case == "empty":
            return web.Response(body=b"", status=503)
        if case == "terminal":
            return web.Response(
                body='{"error":"Invalid enum value for sort"}',
                status=400,
                content_type="application/json",
            )
        if case == "oversize":
            # Deliberately past whatever cap is in force for this test.
            filler = "x" * (cp._API_CAP + 1024)
            return web.Response(
                body='{"items":"' + filler + '"}', status=200, content_type="application/json"
            )
        if case == "undersize":
            # Comfortably under the cap: must survive byte for byte.
            filler = "y" * max(1, cp._API_CAP // 2)
            return web.Response(
                body='{"items":"' + filler + '"}', status=200, content_type="application/json"
            )
        if case == "echo_headers":
            # Reflect what actually reached the upstream, so a test can prove
            # which browser-supplied headers the proxy let through.
            return web.json_response({k.lower(): v for k, v in request.headers.items()})
        if case == "echo_auth":
            # An upstream that reflects the request's auth header back into its
            # error body.
            return web.Response(
                body='{"error":"rejected: ' + request.headers.get("Authorization", "none") + '"}',
                status=401,
                content_type="application/json",
            )
        return web.Response(body='{"items":[1,2,3]}', status=200, content_type="application/json")

    app = web.Application()
    app.add_routes(routes)
    app.router.add_get("/api/v1/models", mock_models)

    async def mock_cdn(request):
        return web.Response(body=b"\xff\xd8\xff" + request.path.encode(), content_type="image/jpeg")

    app.router.add_get("/cdn/acct/{tail:.*}", mock_cdn)
    return app


class ApiPassthrough(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.client = TestClient(TestServer(_build_app()))
        await self.client.start_server()
        self.upstream = str(self.client.make_url("/")).rstrip("/") + "/api/v1/models"
        # The route proxies allow-listed hosts only; point that check at the
        # mock server for the duration of the test (same stubbing approach the
        # /download route's integration test uses for its SSRF guards).
        self._host_ok = cp._host_ok
        cp._host_ok = lambda url: True
        self._cap = cp._API_CAP

    async def asyncTearDown(self):
        cp._host_ok = self._host_ok
        cp._API_CAP = self._cap
        await self.client.close()

    async def _post(self, case):
        return await self.client.post(
            "/comfyui_mcp_panel/civitai/api", json={"url": self.upstream + "?case=" + case}
        )

    # --- the body must reach the panel, which is what #705 depends on ---------

    async def test_error_body_is_forwarded_verbatim_with_the_upstream_status(self):
        """#705's premise: the actionable sentence must survive the proxy."""
        resp = await self._post("outage")
        self.assertEqual(resp.status, 503)
        self.assertEqual(await resp.text(), OUTAGE_BODY)

    async def test_html_error_page_is_forwarded_not_swallowed(self):
        resp = await self._post("html")
        self.assertEqual(resp.status, 503)
        self.assertEqual(await resp.text(), HTML_BODY)

    async def test_empty_error_body_keeps_its_status(self):
        resp = await self._post("empty")
        self.assertEqual(resp.status, 503)
        self.assertEqual(await resp.text(), "")

    async def test_terminal_4xx_body_is_forwarded_too(self):
        resp = await self._post("terminal")
        self.assertEqual(resp.status, 400)
        self.assertIn("Invalid enum value", await resp.text())

    async def test_success_body_is_unchanged(self):
        resp = await self._post("ok")
        self.assertEqual(resp.status, 200)
        self.assertEqual(await resp.json(), {"items": [1, 2, 3]})

    # --- the bound, and the thing the bound must never do --------------------

    async def test_a_body_under_the_cap_survives_intact(self):
        """A truncated body would be a NEW misleading error in place of the old
        one, so the cap must be invisible to anything legitimately sized."""
        cp._API_CAP = 256 * 1024
        resp = await self._post("undersize")
        self.assertEqual(resp.status, 200)
        self.assertEqual(len((await resp.json())["items"]), cp._API_CAP // 2)

    async def test_an_over_cap_body_is_refused_rather_than_truncated(self):
        cp._API_CAP = 256 * 1024
        resp = await self._post("oversize")
        self.assertEqual(resp.status, 502)
        body = await resp.json()
        self.assertIn("exceeded", body["error"])
        # The defining property: nothing partial is handed onward.
        self.assertNotIn("xxxx", body["error"])
        self.assertLess(len(await resp.text()), 1024)
        # This refusal is OURS, so it must be attributed to us and must not be
        # advertised as worth retrying — the panel would otherwise narrate the
        # proxy's own limit as a transient CivitAI outage.
        self.assertEqual(body["source"], cp._PROXY_SOURCE)
        self.assertIs(body["retryable"], False)

    # --- proxy-authored errors declare who spoke and whether to retry ---------

    async def test_proxy_authored_errors_are_tagged_and_classified(self):
        """`source` keeps the panel from quoting our guard rails as CivitAI's
        words; `retryable` keeps it from advising a retry that cannot work. The
        status alone carries neither fact — our 502 covers both a transient
        "could not reach CivitAI" and a permanent allow-list refusal."""
        cp._host_ok = self._host_ok  # this test wants the REAL allow-list
        resp = await self.client.post(
            "/comfyui_mcp_panel/civitai/api", json={"url": "not-a-url"}
        )
        self.assertEqual(resp.status, 400)
        body = await resp.json()
        self.assertEqual(body["source"], cp._PROXY_SOURCE)
        self.assertIs(body["retryable"], False)
        self.assertIn("allow-list", body["error"])

    async def test_an_unreachable_upstream_is_marked_retryable(self):
        # Point the route at a port nothing is listening on: the request fails at
        # the socket, which IS worth retrying, and must say so.
        resp = await self.client.post(
            "/comfyui_mcp_panel/civitai/api",
            json={"url": "http://127.0.0.1:1/api/v1/models"},
        )
        self.assertEqual(resp.status, 502)
        body = await resp.json()
        self.assertEqual(body["source"], cp._PROXY_SOURCE)
        self.assertIs(body["retryable"], True)
        self.assertIn("could not reach CivitAI", body["error"])
        # Which address was tried goes to ComfyUI's log, not to the caller.
        self.assertNotIn("127.0.0.1", body["error"])

    # --- where redaction lives, pinned on purpose ----------------------------

    async def test_the_proxy_forwards_bodies_verbatim_by_design(self):
        """An upstream can echo the request's auth header back into its error
        body. The proxy does NOT rewrite bodies; the redaction that keeps a
        credential off the screen lives where the text is DISPLAYED (the browser
        client's describeUpstreamFailure). This pins that split so a later change
        cannot quietly assume the proxy is scrubbing on its behalf."""
        resp = await self._post("echo_auth")
        self.assertEqual(resp.status, 401)
        # No OAuth session exists here, so no Authorization header was sent at
        # all — the proxy only attaches one when a stored session is present.
        self.assertIn("none", await resp.text())


    # --- browser-supplied headers are allow-listed -----------------------------

    async def test_browser_cannot_inject_credentials_or_override_headers(self):
        """The spec's ``headers`` come from the browser. Only a small allow-list
        may pass: a browser must never be able to attach a credential
        (Authorization, Cookie, an API-key header), retarget the request, or
        replace the bot-gate headers this module sets."""
        resp = await self.client.post(
            "/comfyui_mcp_panel/civitai/api",
            json={
                "url": self.upstream + "?case=echo_headers",
                "headers": {
                    "Authorization": "Bearer injected-by-the-browser-0123456789",
                    "Cookie": "session=stolen",
                    "X-Api-Key": "injected",
                    "User-Agent": "browser-override",
                    "Referer": "https://evil.example/",
                    "Accept": "application/json",
                    "Accept-Language": "de",
                },
            },
        )
        self.assertEqual(resp.status, 200)
        seen = await resp.json()
        self.assertNotIn("authorization", seen)
        self.assertNotIn("x-api-key", seen)
        self.assertNotIn("stolen", seen.get("cookie", ""))
        self.assertEqual(seen["user-agent"], cp._API_HEADERS["User-Agent"])
        self.assertEqual(seen["referer"], cp._API_HEADERS["Referer"])
        # Harmless content negotiation still passes through.
        self.assertEqual(seen["accept"], "application/json")
        self.assertEqual(seen["accept-language"], "de")


class MediaRoute(unittest.IsolatedAsyncioTestCase):
    async def test_media_url_is_base_uuid_transform_name(self):
        """The CDN base (CivitAI's published image location) carries its own
        path; /media appends uuid/transform/x.ext to it and nothing else."""
        client = TestClient(TestServer(_build_app()))
        await client.start_server()
        orig = cp._CDN_BASE
        try:
            cp._CDN_BASE = str(client.make_url("/cdn/acct")).rstrip("/")
            resp = await client.get(
                "/comfyui_mcp_panel/civitai/media",
                params={"uuid": "u-1", "transform": "width=450", "ext": "jpeg"},
            )
            self.assertEqual(resp.status, 200)
            self.assertEqual(await resp.read(), b"\xff\xd8\xff/cdn/acct/u-1/width=450/x.jpeg")
        finally:
            cp._CDN_BASE = orig
            await client.close()


class BrowserHeaderFilter(unittest.TestCase):
    def test_only_allow_listed_string_headers_survive(self):
        out = cp._browser_headers(
            {
                "authorization": "Bearer x" * 4,
                "AUTHORIZATION": "x",
                "Host": "evil.example",
                "Content-Type": "application/json",
                "accept": 1,  # non-string values are dropped
            }
        )
        self.assertEqual(out, {"Content-Type": "application/json"})

    def test_non_dict_is_empty(self):
        for bad in (None, "authorization: x", ["authorization"], 3):
            self.assertEqual(cp._browser_headers(bad), {})

    def test_search_host_is_no_longer_proxied(self):
        # Keyword search moved to civitai.red's tRPC; the MeiliSearch host (and
        # the key it needed) is gone from the allow-list entirely.
        self.assertFalse(cp._host_ok("https://search-new.civitai.com/multi-search"))
        self.assertTrue(cp._host_ok("https://civitai.red/api/trpc/semanticImageSearch.search"))

    def test_api_origin_is_pinned(self):
        self.assertTrue(cp._host_ok("https://civitai.red/api/v1/images"))
        for url in ("http://civitai.red/api/trpc/collection.getAllUser",
                    "https://auth.civitai.com/api/auth/oauth/token",
                    "https://civitai.red:9999/api/v1/images", "https://civitai.red/"):
            self.assertFalse(cp._host_ok(url), url)

    def test_only_what_the_panel_asks_for_is_proxied(self):
        for path in ("v1/models/12", "v1/models?limit=1", "v1/creators?query=a",
                     "trpc/leaderboard.getLeaderboard?input=%7B%7D", "trpc/reaction.toggle"):
            self.assertTrue(cp._host_ok("https://civitai.red/api/" + path), path)
        for path in ("", "v1/me", "v1/models/", "v1/models/12/x", "v1/models/a",
                     "v1/models/../me", "v1/models/%2e%2e/me", "v1/images/../me", "trpc/user.getSettings",
                     "trpc/image.getInfinite,user.getSettings", "download/models/1"):
            self.assertFalse(cp._host_ok("https://civitai.red/api/" + path), path)

    def test_every_address_in_the_civitai_view_is_allowed(self):
        root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
        with open(os.path.join(root, "web", "js", "cmcp-civitai.js"), encoding="utf-8") as handle:
            found = set(re.findall(r"\$\{API\}(/[A-Za-z0-9_./-]+)", handle.read()))
        self.assertGreater(len(found), 8)
        for path in found:
            path += "1" if path.endswith("/") else ""
            self.assertTrue(cp._host_ok("https://civitai.red/api" + path), path)


class SearchWithSession(unittest.IsolatedAsyncioTestCase):
    """Hit the real proxy and a loopback tRPC responder. Never read saved sessions."""

    async def asyncSetUp(self):
        from unittest.mock import AsyncMock, patch

        self.calls = []
        self.responses = []
        routes = web.RouteTableDef()
        cp.register(routes, web)
        app = web.Application()
        app.add_routes(routes)

        async def upstream(request):
            self.calls.append((request.method, request.path_qs, request.headers.get("Authorization")))
            status, content = self.responses.pop(0) if self.responses else (200, {"ok": True})
            if status == 307:
                raise web.HTTPTemporaryRedirect(location="/api/trpc/second")
            if status == 0:
                # Drop a POST before headers (its outcome is unknowable). For
                # GET drop the response body after headers, so this tests the
                # proxy loop independently of aiohttp's stale-socket reconnect.
                if request.method == "GET":
                    reply = web.StreamResponse(headers={"Content-Length": "128"})
                    await reply.prepare(request)
                    await reply.write(b"{")
                    request.transport.close()
                    return reply
                request.transport.close()
            return web.json_response(content, status=status or 500)

        app.router.add_route("*", "/api/trpc/{name}", upstream)
        self.client = TestClient(TestServer(app))
        await self.client.start_server()
        self.addAsyncCleanup(self.client.close)
        self.token = AsyncMock(return_value="fixture")
        for mock in (patch.object(cp, "_host_ok", return_value=True),
                     patch.object(cp, "_load_tokens", return_value=None),
                     patch.object(cp, "_valid_access_token", self.token)):
            mock.start()
            self.addCleanup(mock.stop)

    def refused(self, code=-32003):
        return (403, {"error": {"json": {
            "code": code, "data": {"code": "FORBIDDEN"},
            "message": "Your API key does not have the required scope for this action",
        }}})

    async def call(self, endpoint="semanticImageSearch.search", method="GET"):
        url = self.client.make_url("/api/trpc/" + endpoint + "?input=fixture")
        return await self.client.post(
            "/comfyui_mcp_panel/civitai/api",
            json={"url": str(url), "method": method, "auth": True},
        )

    async def test_only_a_scoped_search_retries_as_public(self):
        self.responses = [self.refused(), (200, {"result": "public"})]
        response = await self.call()
        self.assertEqual(await response.json(), {"result": "public"})
        self.assertEqual([c[2] for c in self.calls], ["Bearer fixture", None])
        self.assertEqual(self.calls[0][:2], self.calls[1][:2])

    async def test_ordinary_reads_keep_their_retry_and_session(self):
        self.responses = [(429, {}), (503, {}), self.refused(), (200, {"ok": True})]
        response = await self.call()
        self.assertEqual(await response.json(), {"ok": True})
        self.assertEqual([c[2] for c in self.calls], ["Bearer fixture"] * 3 + [None])

    async def test_public_fallback_runs_at_most_once(self):
        for response in (self.refused(), (503, {}), (0, {})):
            self.calls = []
            self.responses = [self.refused(), response]
            self.assertEqual((await self.call()).status, response[0] or 502)
            self.assertEqual([c[2] for c in self.calls], ["Bearer fixture", None])

    async def test_other_denials_and_private_reads_never_downgrade(self):
        for endpoint, reply in (
            ("semanticImageSearch.search", (403, {"error": "other"})),
            ("semanticImageSearch.search", self.refused(-32001)),
            ("semanticImageSearch.search", (401, self.refused()[1])),
            ("collection.getAllUser", self.refused()),
            ("image.getGenerationData", self.refused()),
        ):
            self.calls = []
            self.responses = [reply]
            self.assertEqual((await self.call(endpoint)).status, reply[0])
            self.assertEqual([c[2] for c in self.calls], ["Bearer fixture"])

    async def test_signed_out_performs_one_search(self):
        self.token.return_value = None
        self.responses = [self.refused()]
        self.assertEqual((await self.call()).status, 403)
        self.assertEqual([c[2] for c in self.calls], [None])

    async def test_no_replay_of_a_toggle_including_unknown_outcome(self):
        for status in (401, 403, 429, 503, 307, 0):
            self.calls = []
            self.responses = [(status, self.refused()[1])]
            reply = await self.call("reaction.toggle", "POST")
            self.assertEqual(reply.status, 502 if status in (0, 307) else status)
            self.assertEqual([c[2] for c in self.calls], ["Bearer fixture"])
            if status == 0:
                self.assertFalse((await reply.json())["retryable"])


if __name__ == "__main__":
    unittest.main()
