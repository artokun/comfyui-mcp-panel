"""Exercise the real CivitAI sign-in listener with a local issuer and throwaway storage."""
import asyncio
import base64
import hashlib
import json
import os
import secrets
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qs, urlencode, urlparse

from aiohttp import ClientConnectionError, ClientSession, web
from aiohttp.test_utils import TestClient, TestServer

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "py"))
import civitai_proxy as cp  # noqa: E402

ROOT = "/comfyui_mcp_panel/civitai/oauth"


class LocalOAuth(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "test-session.json"
        self.issued_access = "fixture-" + secrets.token_hex(16)
        self.issued_refresh = "fixture-" + secrets.token_hex(16)
        self.exchange = []
        self.outcome = 200
        self.wait = asyncio.Event()
        self.release = asyncio.Event()
        self.release.set()

        async def issue(request):
            self.exchange.append(dict(await request.post()))
            self.wait.set()
            await self.release.wait()
            if self.outcome == 0:
                request.transport.close()
            if self.outcome == 307:
                raise web.HTTPTemporaryRedirect(location="/token")
            if self.outcome != 200:
                return web.json_response({"error": "fixture-provider-error"}, status=self.outcome or 500)
            return web.json_response({
                "access_token": self.issued_access, "refresh_token": self.issued_refresh, "expires_in": 3600,
            })

        self.verified = []
        self.reactions = []
        self.collection_writes = []
        self.verification = (401, {"error": "invalid_token"})
        self.chunked = False
        self.reaction_status = 200
        self.generation_reads = []
        self.generation_status = 200
        self.generation_blocked = asyncio.Event()
        self.generation_release = asyncio.Event()
        self.generation_release.set()

        async def verify(request):
            header = request.headers.get("Authorization")
            self.verified.append(header)
            if header == "Bearer " + self.issued_access:
                return web.json_response({"email": "private@example.com"})
            status, payload = self.verification
            if status == 307:
                raise web.HTTPTemporaryRedirect(location="/token")
            if self.chunked:
                response = web.StreamResponse(status=status, headers={"Content-Type": "application/json"})
                await response.prepare(request)
                await response.write(b"{")
                await asyncio.sleep(0.01)
                await response.write(json.dumps(payload).encode()[1:])
                await response.write_eof()
                return response
            return web.json_response(payload, status=status)

        async def react(request):
            header = request.headers.get("Authorization")
            self.reactions.append((header, (await request.json())["json"]["entityId"]))
            valid = header == "Bearer " + self.issued_access
            return web.json_response(
                {"result": {"data": {"json": None}}} if valid else {"error": "UNAUTHORIZED"},
                status=self.reaction_status if valid else 401,
            )

        async def save_item(request):
            self.collection_writes.append(request.headers.get("Authorization"))
            return web.json_response({"error": "UNAUTHORIZED"}, status=401)

        async def generation(request):
            header = request.headers.get("Authorization")
            self.generation_reads.append(header)
            self.generation_blocked.set()
            await self.generation_release.wait()
            if header == "Bearer " + self.issued_access and self.generation_status == 200:
                return web.json_response({"result": {"data": {"json": {"meta": {"seed": 108}}}}})
            return web.json_response({"error": {"json": {"code": -32001}}}, status=401)

        issuer = web.Application()
        issuer.router.add_post("/token", issue)
        issuer.router.add_get("/userinfo", verify)
        issuer.router.add_post("/api/trpc/reaction.toggle", react)
        issuer.router.add_post("/api/trpc/collection.saveItem", save_item)
        issuer.router.add_post("/api/trpc/collection.upsert", save_item)
        issuer.router.add_get("/api/trpc/image.getGenerationData", generation)
        self.issuer = TestServer(issuer)
        await self.issuer.start_server()
        self.addAsyncCleanup(self.issuer.close)
        for key, value in (
            ("_token_path", lambda: str(self.path)),
            ("_OAUTH_EXCHANGE_URL", str(self.issuer.make_url("/token"))),
        ):
            mock = patch.object(cp, key, value)
            mock.start()
            self.addCleanup(mock.stop)

        for mock in (
            patch.object(cp, "_OAUTH_USERINFO_URL", str(self.issuer.make_url("/userinfo"))),
            patch.object(cp, "_host_ok", lambda url: url in {
                str(self.issuer.make_url("/api/trpc/reaction.toggle")),
                str(self.issuer.make_url("/api/trpc/collection.saveItem")),
                str(self.issuer.make_url("/api/trpc/collection.upsert")),
                str(self.issuer.make_url("/api/trpc/image.getGenerationData?input=42")),
            }),
        ):
            mock.start()
            self.addCleanup(mock.stop)

        @web.middleware
        async def stock_origin_guard(request, handler):
            if request.headers.get("Sec-Fetch-Site") == "cross-site":
                return web.Response(status=403)
            return await handler(request)

        app = web.Application(middlewares=[stock_origin_guard])
        routes = web.RouteTableDef()
        cp.register(routes, web, app)
        app.add_routes(routes)
        self.ui = TestClient(TestServer(app))
        await self.ui.start_server()
        self.addAsyncCleanup(self.ui.close)
        self.browser = ClientSession()
        self.addAsyncCleanup(self.browser.close)
        self.origin = str(self.ui.make_url("/")).rstrip("/")
        self.headers = {"Origin": self.origin, "Sec-Fetch-Site": "same-origin"}

    async def start(self, stay=False):
        resp = await self.ui.post(ROOT + "/start?stay_signed_in=" + str(int(stay)), headers=self.headers)
        self.assertEqual(resp.status, 200)
        self.assertEqual(resp.headers["Cache-Control"], "no-store")
        payload = await resp.json()
        params = {k: v[0] for k, v in parse_qs(urlparse(payload["authorize_url"]).query).items()}
        return payload["attempt"], params

    async def callback(self, params, extra=None, **kwargs):
        query = extra if extra is not None else {"state": params["state"], "code": "fixture-code"}
        return await self.browser.get(
            params["redirect_uri"] + "?" + urlencode(query, doseq=True),
            headers={"Sec-Fetch-Site": "cross-site", **kwargs}, allow_redirects=False,
        )

    async def status(self, attempt=""):
        resp = await self.ui.get(ROOT + "/status?attempt=" + attempt)
        return await resp.json()

    async def assert_retired(self, params):
        # cleanup drains in-flight requests outside their own handlers.
        for _ in range(100):
            try:
                async with self.browser.get(params["redirect_uri"]) as resp:
                    await resp.read()
            except ClientConnectionError:
                return
            await asyncio.sleep(0.01)
        self.fail("callback listener still accepts requests")

    async def test_cross_site_callback_survives_stock_guard_with_exact_verifier_and_local_port(self):
        attempt, params = await self.start(True)
        redirect = urlparse(params["redirect_uri"])
        self.assertEqual(redirect.hostname, "127.0.0.1")
        self.assertEqual(redirect.path, cp._CALLBACK_PATH)
        self.assertNotEqual(redirect.port, urlparse(self.origin).port)
        self.assertEqual(params["code_challenge_method"], "S256")
        self.assertEqual(params["scope"], "917537 offline_access")
        self.assertNotIn("code_verifier", params)
        self.assertTrue((await self.status(attempt))["pending"])
        blocked = await self.ui.get(cp._CALLBACK_PATH, headers={"Sec-Fetch-Site": "cross-site"})
        self.assertEqual(blocked.status, 403)
        reply = await self.callback(params)
        self.assertEqual(reply.status, 200)
        self.assertEqual(reply.headers["Referrer-Policy"], "no-referrer")
        self.assertNotIn("fixture-", await reply.text())
        self.assertEqual(len(self.exchange), 1)
        posted = self.exchange[0]
        self.assertEqual(posted["redirect_uri"], params["redirect_uri"])
        digest = hashlib.sha256(posted["code_verifier"].encode("ascii")).digest()
        self.assertEqual(base64.urlsafe_b64encode(digest).decode().rstrip("="), params["code_challenge"])
        self.assertEqual(await self.status(attempt), {"signed_in": True, "refreshable": True, "pending": False})
        if os.name != "nt":
            self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
        await self.assert_retired(params)

    async def test_without_offline_opt_in_no_refresh_credential_is_kept(self):
        _, params = await self.start()
        self.assertEqual(params["scope"], "917537")
        self.assertEqual((await self.callback(params)).status, 200)
        self.assertIsNone(json.loads(self.path.read_text())["refresh"])
        self.assertTrue((await self.status())["signed_in"])
        self.assertEqual((await self.ui.post(ROOT + "/logout", headers=self.headers)).status, 200)
        self.assertFalse(self.path.exists())

    async def test_no_cross_origin_or_legacy_get_start(self):
        for origin in ("http://example.org", "null", "", self.origin + "/path"):
            r = await self.ui.post(ROOT + "/start", headers={"Origin": origin})
            self.assertEqual(r.status, 403)
        self.assertEqual((await self.ui.get(ROOT + "/start?origin=" + self.origin)).status, 405)
        self.assertFalse(self.path.exists())

    async def lan(self, path, **kwargs):
        # The peer is loopback here, so a LAN page is told apart by its host.
        headers = {"Host": "192.168.1.50:8188", "Origin": "http://192.168.1.50:8188"}
        headers.update(kwargs.pop("headers", {}))
        return await self.ui.post(ROOT + path, headers=headers, **kwargs)

    async def test_lan_browser_completes_with_the_pasted_return_address(self):
        login = await (await self.lan("/start?stay_signed_in=1")).json()
        params = {k: v[0] for k, v in parse_qs(urlparse(login["authorize_url"]).query).items()}
        # Civitai only accepts the registered loopback return, never the LAN host.
        self.assertEqual(urlparse(params["redirect_uri"]).hostname, "127.0.0.1")
        good = params["redirect_uri"] + "?" + urlencode({"code": "fixture-code", "state": params["state"]})
        port = urlparse(good).port
        for attempt, address in (
            ("other", good), (None, good), (login["attempt"], None), (login["attempt"], ""),
            (login["attempt"], good.replace(params["state"], "wrong")),
            (login["attempt"], good + "&state=second"),
            (login["attempt"], good.replace("127.0.0.1", "example.org")),
            (login["attempt"], good.replace(str(port), "1")),
            (login["attempt"], good.replace("/callback", "/other")),
            (login["attempt"], "http://[bad"),
        ):
            reply = await self.lan("/complete", json={"attempt": attempt, "address": address})
            self.assertEqual(reply.status, 422, address)
        self.assertEqual(self.exchange, [])
        self.assertTrue((await self.status(login["attempt"]))["pending"])
        reply = await self.lan("/complete", json={"attempt": login["attempt"], "address": " " + good[7:] + "\n"})
        self.assertEqual(reply.status, 200)
        self.assertNotIn("fixture-", await reply.text())
        self.assertEqual(len(self.exchange), 1)
        self.assertEqual(self.exchange[0]["redirect_uri"], params["redirect_uri"])
        self.assertTrue((await self.status())["signed_in"])
        await self.assert_retired(params)
        again = await self.lan("/complete", json={"attempt": login["attempt"], "address": good})
        self.assertEqual(again.status, 422)
        self.assertEqual((await self.lan("/logout")).status, 200)
        self.assertFalse(self.path.exists())

    async def test_lan_return_can_land_on_a_port_the_browsers_own_computer_holds(self):
        login = await (await self.lan("/start?callback_port=45678")).json()
        params = {k: v[0] for k, v in parse_qs(urlparse(login["authorize_url"]).query).items()}
        self.assertEqual(params["redirect_uri"], "http://127.0.0.1:45678" + cp._CALLBACK_PATH)
        with self.assertRaises(ClientConnectionError):  # ComfyUI opened nothing itself
            await self.browser.get(params["redirect_uri"])
        reply = await self.lan("/complete", json={
            "attempt": login["attempt"],
            "address": params["redirect_uri"] + "?" + urlencode({"code": "x", "state": params["state"]}),
        })
        self.assertEqual(reply.status, 200)
        self.assertEqual(self.exchange[0]["redirect_uri"], params["redirect_uri"])
        self.assertTrue((await self.status())["signed_in"])
        for port in ("", "80", "65536", "99999999999", "-1", "\u0661\u0662\u0663\u0664", "1024@example.org"):
            reply = await self.lan("/start", params={"callback_port": port})
            self.assertEqual(reply.status, 400, port)

    async def test_lan_refused_exchange_ends_the_attempt(self):
        login = await (await self.lan("/start")).json()
        params = {k: v[0] for k, v in parse_qs(urlparse(login["authorize_url"]).query).items()}
        self.outcome = 400
        reply = await self.lan("/complete", json={
            "attempt": login["attempt"],
            "address": params["redirect_uri"] + "?" + urlencode({"code": "x", "state": params["state"]}),
        })
        self.assertEqual(reply.status, 400)
        self.assertNotIn("fixture-provider-error", await reply.text())
        self.assertFalse((await self.status(login["attempt"]))["pending"])

    async def test_lan_sign_in_still_requires_comfyuis_own_page(self):
        for headers in (
            {"Origin": "http://example.org"}, {"Origin": "null"}, {"Origin": ""},
            {"Origin": "http://192.168.1.50:9999"}, {"Sec-Fetch-Site": "same-site"},
        ):
            for path in ("/start", "/complete", "/cancel", "/logout"):
                self.assertEqual((await self.lan(path, headers=headers)).status, 403, (path, headers))
        # A TLS proxy forwards the public host while ComfyUI itself sees http.
        proxied = await self.lan("/start", headers={"Host": "comfy.example.org", "Origin": "https://comfy.example.org"})
        self.assertEqual(proxied.status, 200)

    async def test_wrong_host_invalid_and_duplicate_states_do_not_claim_the_listener(self):
        _, params = await self.start()
        self.assertEqual((await self.callback(params, Host="example.org")).status, 400)
        for state in (None, "wrong", [params["state"], params["state"]]):
            query = {"code": "fixture"}
            if state is not None:
                query["state"] = state
            self.assertEqual((await self.callback(params, query)).status, 400)
        self.assertEqual(self.exchange, [])
        self.assertEqual((await self.callback(params)).status, 200)

    async def test_duplicate_callback_cannot_race_the_exchange_and_logout_wins(self):
        _, params = await self.start(True)
        self.release.clear()
        job = asyncio.create_task(self.callback(params))
        try:
            await asyncio.wait_for(self.wait.wait(), 2)
            self.assertEqual((await self.callback(params)).status, 400)
            await self.ui.post(ROOT + "/logout", headers=self.headers)
        finally:
            self.release.set()
        self.assertEqual((await job).status, 400)
        self.assertEqual(len(self.exchange), 1)
        self.assertFalse(self.path.exists())
        await self.assert_retired(params)

    async def test_expiry_and_replacement_retire_only_their_own_listener(self):
        old, first = await self.start()
        new, second = await self.start()
        await self.assert_retired(first)
        await self.ui.post(ROOT + "/cancel?attempt=" + old, headers=self.headers)
        self.assertTrue((await self.status(new))["pending"])
        await self.ui.post(ROOT + "/cancel?attempt=" + new, headers=self.headers)
        await self.assert_retired(second)
        with patch.object(cp, "_LOGIN_TTL", 0.05):
            attempt, last = await self.start()
            await self.assert_retired(last)
            self.assertFalse((await self.status(attempt))["pending"])
        self.assertFalse(self.path.exists())

    async def test_denial_exchange_failure_redirect_and_storage_failure_never_report_success(self):
        _, params = await self.start()
        self.assertEqual((await self.callback(params, {"state": params["state"], "error": "access_denied"})).status, 400)
        self.assertEqual(self.exchange, [])
        for outcome in (400, 500, 307):
            self.outcome = outcome
            _, params = await self.start()
            reply = await self.callback(params)
            self.assertGreaterEqual(reply.status, 400)
            self.assertNotIn("fixture-provider-error", await reply.text())
        self.assertEqual(len(self.exchange), 3)
        self.outcome = 200
        with patch.object(cp, "_save_tokens", return_value=False):
            _, params = await self.start()
            self.assertEqual((await self.callback(params)).status, 400)
        self.assertFalse(self.path.exists())

    async def test_issuer_receives_only_one_refresh_for_concurrent_requests(self):
        cp._save_tokens({"access": "old", "refresh": "one-use", "exp": time.time() - 1})
        statuses = await asyncio.gather(*(self.status() for _ in range(12)))
        self.assertTrue(all(s["signed_in"] for s in statuses))
        self.assertEqual([f["refresh_token"] for f in self.exchange], ["one-use"])
        self.assertEqual(cp._load_tokens()["refresh"], self.issued_refresh)

    async def test_a_download_refreshes_when_every_name_resolves_to_a_private_address(self):
        # Some VPNs answer that way. The refresh token is retired before it is sent,
        # so a refused connection here would sign the person out.
        async def file(request):
            self.verified.append(request.headers.get("Authorization"))
            return web.json_response({"nodes": []})

        app = web.Application()
        app.router.add_get("/dl/{id}", file)
        civitai = TestServer(app)
        await civitai.start_server()
        self.addAsyncCleanup(civitai.close)
        cp._save_tokens({"access": "old", "refresh": "one-use", "exp": time.time() - 1})
        with patch.object(cp, "_ip_public", return_value=False), \
                patch.object(cp, "_DOWNLOAD_BASE", "http://localhost:%d/dl/" % civitai.port), \
                patch.object(cp, "_OAUTH_EXCHANGE_URL", "http://localhost:%d/token" % self.issuer.port):
            resp = await self.ui.get("/comfyui_mcp_panel/civitai/download?versionId=1", headers=self.headers)
        self.assertEqual((resp.status, self.verified), (200, ["Bearer " + self.issued_access]))
        self.assertEqual(cp._load_tokens()["refresh"], self.issued_refresh)

    async def test_uncertain_refresh_result_is_not_replayed(self):
        cp._save_tokens({"access": "old", "refresh": "one-use", "exp": time.time() - 1})
        self.outcome = 0
        for _ in range(3):
            self.assertFalse((await self.status())["signed_in"])
        self.assertEqual(len(self.exchange), 1)

    async def test_uncertain_refresh_keeps_unexpired_access_only(self):
        cp._save_tokens({"access": "old", "refresh": "one-use", "exp": time.time() + 45})
        self.outcome = 0
        for _ in range(2):
            state = await self.status()
            self.assertTrue(state["signed_in"])
            self.assertFalse(state["refreshable"])
        self.assertEqual(len(self.exchange), 1)

    async def like(self, image_id=42):
        url = str(self.issuer.make_url("/api/trpc/reaction.toggle"))
        spec = {
            "url": url,
            "method": "POST",
            "auth": True,
            "body": {"json": {"entityType": "image", "entityId": image_id, "reaction": "Like"}},
        }
        return await self.ui.post("/comfyui_mcp_panel/civitai/api", json=spec, headers=self.headers)

    async def collection(self, action="saveItem"):
        spec = {
            "url": str(self.issuer.make_url("/api/trpc/collection." + action)),
            "method": "POST", "auth": True,
            "body": {"json": {"imageId": 42, "type": "Image", "collections": [{"collectionId": 81}]}},
        }
        return await self.ui.post("/comfyui_mcp_panel/civitai/api", json=spec, headers=self.headers)

    async def test_expired_favorites_write_rechecks_the_session_without_repeating_the_write(self):
        self.save_stale(refresh=None)
        self.assertEqual((await self.collection()).status, 401)
        self.assertFalse((await self.status())["signed_in"])
        self.assertEqual(self.verified, ["Bearer old"])
        self.assertEqual(self.collection_writes, ["Bearer old"])
        self.assertEqual(self.exchange, [])

    async def test_collection_401_does_not_sign_out_a_valid_user_or_replay_a_write(self):
        self.save_stale()
        self.verification = (200, {"sub": "test-user"})
        self.assertEqual((await self.collection("upsert")).status, 401)
        self.assertTrue((await self.status())["signed_in"])
        self.assertEqual(self.verified, ["Bearer old"])
        self.assertEqual(self.exchange, [])
        self.assertEqual(self.collection_writes, ["Bearer old"])

    async def test_signed_out_collection_writes_stop_at_the_proxy(self):
        for action in ("saveItem", "upsert"):
            self.assertEqual((await self.collection(action)).status, 401)
        self.assertEqual(self.collection_writes, [])

    def save_stale(self, refresh="one-use"):
        cp._save_tokens({"access": "old", "refresh": refresh, "exp": time.time() + 3600})

    async def generation(self):
        spec = {
            "url": str(self.issuer.make_url("/api/trpc/image.getGenerationData?input=42")),
            "method": "GET", "auth": True,
        }
        return await self.ui.post("/comfyui_mcp_panel/civitai/api", json=spec, headers=self.headers)

    async def test_rejected_metadata_read_recovers_once_without_a_second_login(self):
        self.save_stale()
        self.assertTrue((await self.status())["signed_in"])
        reply = await self.generation()
        self.assertEqual(reply.status, 200)
        self.assertEqual((await reply.json())["result"]["data"]["json"]["meta"], {"seed": 108})
        self.assertEqual(self.generation_reads, ["Bearer old", "Bearer " + self.issued_access])
        self.assertEqual(self.verified, ["Bearer old"])
        self.assertEqual([e["refresh_token"] for e in self.exchange], ["one-use"])

    async def test_parallel_metadata_reads_share_one_rotation(self):
        self.save_stale()
        self.generation_release.clear()
        tasks = [asyncio.create_task(self.generation()) for _ in range(3)]
        try:
            for _ in range(500):
                if len(self.generation_reads) >= 3:
                    break
                await asyncio.sleep(0.01)
            self.assertEqual(len(self.generation_reads), 3)
        finally:
            self.generation_release.set()
        replies = await asyncio.gather(*tasks)
        self.assertEqual([r.status for r in replies], [200] * 3)
        self.assertEqual(len(self.exchange), 1)
        self.assertEqual(self.generation_reads, ["Bearer old"] * 3 + ["Bearer " + self.issued_access] * 3)

    async def test_metadata_cannot_move_to_a_new_account_between_attempts(self):
        self.save_stale()
        self.generation_release.clear()
        task = asyncio.create_task(self.generation())
        try:
            await asyncio.wait_for(self.generation_blocked.wait(), timeout=5)
            cp._save_tokens({"access": self.issued_access, "exp": time.time() + 3600})
        finally:
            self.generation_release.set()
        self.assertEqual((await task).status, 401)
        self.assertEqual(self.generation_reads, ["Bearer old"])
        self.assertEqual(self.exchange, [])
        self.assertEqual(self.verified, [])

    async def test_unrenewable_metadata_is_never_retried_signed_out(self):
        self.save_stale(refresh=None)
        self.assertEqual((await self.generation()).status, 401)
        self.assertFalse((await self.status())["signed_in"])
        self.assertEqual(self.generation_reads, ["Bearer old"])
        self.assertEqual(self.exchange, [])

    async def test_logout_during_metadata_request_prevents_renewal(self):
        self.save_stale()
        self.generation_release.clear()
        task = asyncio.create_task(self.generation())
        try:
            await asyncio.wait_for(self.generation_blocked.wait(), timeout=5)
            self.assertEqual((await self.ui.post(ROOT + "/logout", headers=self.headers)).status, 200)
        finally:
            self.generation_release.set()
        self.assertEqual((await task).status, 401)
        self.assertFalse((await self.status())["signed_in"])
        self.assertEqual(self.generation_reads, ["Bearer old"])
        self.assertEqual(self.verified, [])
        self.assertEqual(self.exchange, [])

    async def test_lost_refresh_response_does_not_replay_the_grant_or_read(self):
        self.save_stale()
        self.outcome = 0
        self.assertEqual((await self.generation()).status, 401)
        self.assertFalse((await self.status())["signed_in"])
        self.assertEqual(self.generation_reads, ["Bearer old"])
        self.assertEqual(len(self.exchange), 1)

    async def test_metadata_denied_even_after_renewal_stops_at_two_reads(self):
        self.save_stale()
        self.generation_status = 401
        self.assertEqual((await self.generation()).status, 401)
        self.assertEqual(self.generation_reads, ["Bearer old", "Bearer " + self.issued_access])
        self.assertEqual(len(self.exchange), 1)
        self.assertTrue((await self.status())["signed_in"])

    async def test_metadata_and_like_401_do_not_replace_an_issuer_accepted_grant(self):
        self.save_stale()
        self.verification = (200, {"sub": "test-user"})
        self.assertEqual((await self.generation()).status, 401)
        self.assertEqual((await self.like()).status, 401)
        self.assertTrue((await self.status())["signed_in"])
        self.assertEqual(self.generation_reads, ["Bearer old"])
        self.assertEqual(self.reactions, [("Bearer old", 42)])
        self.assertEqual(self.exchange, [])

    async def test_like_rejected_during_an_issuer_outage_rechecks_at_status_without_replay(self):
        self.save_stale()
        self.verification = (503, {})
        self.assertEqual((await self.like()).status, 401)
        self.assertEqual(self.reactions, [("Bearer old", 42)])
        self.assertEqual(self.exchange, [])
        self.verification = (401, {"error": "invalid_token"})
        self.assertTrue((await self.status())["signed_in"])
        self.assertEqual(len(self.exchange), 1)
        self.assertEqual(self.reactions, [("Bearer old", 42)])
        self.assertEqual((await self.like(43)).status, 200)
        self.assertEqual(self.reactions[-1], ("Bearer " + self.issued_access, 43))

    async def test_old_reaction_denial_cannot_validate_or_rotate_another_account(self):
        self.save_stale()
        self.verification = (503, {})
        self.assertEqual((await self.like()).status, 401)
        cp._save_tokens({"access": "other-account", "refresh": "new", "exp": time.time() + 3600})
        self.verification = (401, {"error": "invalid_token"})
        self.assertTrue((await self.status())["signed_in"])
        self.assertEqual(self.verified, ["Bearer old"])
        self.assertEqual(self.exchange, [])
        self.assertEqual(self.reactions, [("Bearer old", 42)])

    async def test_like_renews_a_rejected_unexpired_session_before_the_only_write(self):
        self.save_stale()
        self.chunked = True
        self.assertTrue((await self.status())["signed_in"])
        self.assertEqual(self.verified, [])
        response = await self.like()
        self.assertEqual(response.status, 200)
        self.assertNotIn("private@", await response.text())
        self.assertEqual([x["refresh_token"] for x in self.exchange], ["one-use"])
        self.assertEqual(self.reactions, [("Bearer " + self.issued_access, 42)])

    async def test_parallel_likes_renew_once_and_only_send_each_write_once(self):
        self.save_stale()
        replies = await asyncio.gather(*(self.like(i) for i in range(4)))
        self.assertEqual([r.status for r in replies], [200] * 4)
        self.assertEqual(len(self.exchange), 1)
        self.assertCountEqual(self.reactions, [("Bearer " + self.issued_access, i) for i in range(4)])

    async def test_like_without_a_renewable_session_does_not_make_an_anonymous_write(self):
        self.save_stale(refresh=None)
        self.assertEqual((await self.like()).status, 401)
        self.assertFalse((await self.status())["signed_in"])
        self.assertEqual((await self.like()).status, 401)
        self.assertEqual(self.reactions, [])
        self.assertEqual(self.exchange, [])

    async def test_no_retry_or_stale_write_after_uncertain_rotation(self):
        self.save_stale()
        self.outcome = 0
        for _ in range(2):
            self.assertEqual((await self.like()).status, 401)
            self.assertFalse((await self.status())["signed_in"])
        self.assertEqual(self.reactions, [])
        self.assertEqual(len(self.exchange), 1)

    async def test_a_reaction_denial_never_replays_or_rotates_a_valid_grant(self):
        for status in (401, 403, 503):
            with self.subTest(status=status):
                self.reactions.clear()
                self.reaction_status = status
                cp._save_tokens({"access": self.issued_access, "refresh": "one-use", "exp": time.time() + 3600})
                reply = await self.like()
                self.assertEqual(reply.status, status)
                self.assertNotIn("private@", await reply.text())
                self.assertEqual(self.reactions, [("Bearer " + self.issued_access, 42)])
                self.assertTrue((await self.status())["signed_in"])
                self.assertEqual(self.exchange, [])

    async def test_uncertain_validation_does_not_discard_or_rotate_a_session(self):
        for status in (401, 403, 503, 307):
            with self.subTest(status=status):
                self.save_stale()
                self.verification = (status, {"error": "unknown"})
                self.verified.clear()
                self.reactions.clear()
                self.assertEqual((await self.like()).status, 401)
                self.assertEqual(self.verified, ["Bearer old"])
                self.assertTrue((await self.status())["signed_in"])
                self.assertEqual(self.exchange, [])
                self.assertEqual(self.reactions, [("Bearer old", 42)])

    async def test_only_small_explicit_issuer_rejections_can_retire_a_session(self):
        self.save_stale()
        self.verification = (401, {"error": "invalid_token", "detail": "x" * 4096})
        self.assertEqual((await self.like()).status, 401)
        self.assertTrue((await self.status())["signed_in"])
        self.assertEqual(self.exchange, [])
        self.assertEqual(self.reactions, [("Bearer old", 42)])

    async def test_comfyui_shutdown_closes_pending_listener(self):
        _, params = await self.start()
        await self.ui.close()
        await self.assert_retired(params)


if __name__ == "__main__":
    unittest.main()
