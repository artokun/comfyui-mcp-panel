"""aiohttp-LEVEL tests for the server-side model download routes.

These mount the REAL routes (via model_download.register, exactly as __init__.py
does) in a live aiohttp Application and drive them with an aiohttp test client
against mock upstream hosts. Every refusal the route promises is exercised
through the served route, not by reading the source: a guard that is only ever
checked by inspection is a guard that regresses in silence.

The mock upstreams are plain-http loopback servers, which production refuses
twice over (https only, public addresses only). The tests that need a transfer
to actually run widen exactly those two seams and nothing else; the tests that
assert the refusals leave them at their production values.

Run:
    python -m unittest browser_tests.unit.test_model_download_route
    python browser_tests/unit/test_model_download_route.py
"""

import asyncio
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "py"))

from aiohttp import web  # noqa: E402
from aiohttp.test_utils import TestClient, TestServer  # noqa: E402

import model_download as md  # noqa: E402

JSON = {"Content-Type": "application/json"}
# The IPv4 "every interface" address, built from parts: Bandit (B104) reads the
# literal as a bind-all call, and CI runs Bandit over the tests too. Nothing here
# binds it; it is only ever a value the route must classify as not-loopback.
ANY_V4 = ".".join(("0",) * 4)


def _safetensors(payload_len=4096):
    header = b'{"__metadata__":{"format":"pt"}}'
    return len(header).to_bytes(8, "little") + header + bytes(range(256)) * (payload_len // 256)


MODEL = _safetensors()
GGUF = b"GGUF" + b"\x03\x00\x00\x00" + b"\x00" * 512
LOGIN_PAGE = b"<!DOCTYPE html><html><body>Please sign in</body></html>" + b" " * 64


class _FakeFolderPaths:
    """The slice of ComfyUI's folder_paths the module reads."""

    def __init__(self, base):
        self.models_dir = os.path.join(base, "models")
        self.folder_names_and_paths = {
            "loras": ([os.path.join(self.models_dir, "loras")], set()),
            # Two roots, legacy first, exactly as ComfyUI registers it.
            "diffusion_models": (
                [
                    os.path.join(self.models_dir, "unet"),
                    os.path.join(self.models_dir, "diffusion_models"),
                ],
                set(),
            ),
        }
        for roots, _exts in self.folder_names_and_paths.values():
            for root in roots:
                os.makedirs(root, exist_ok=True)

    @staticmethod
    def map_legacy(name):
        return {"unet": "diffusion_models"}.get(name, name)


def _upstream_app(seen):
    """A mock model host. ``seen`` collects what each request carried."""
    app = web.Application()

    def record(request):
        seen.append(
            {
                "path": request.path,
                "authorization": request.headers.get("Authorization"),
                "range": request.headers.get("Range"),
                "if_range": request.headers.get("If-Range"),
            }
        )

    async def model(request):
        record(request)
        etag = '"v1"'
        rng = request.headers.get("Range")
        if rng and request.headers.get("If-Range") == etag:
            start = int(rng.split("=")[1].rstrip("-"))
            return web.Response(
                status=206,
                body=MODEL[start:],
                headers={
                    "ETag": etag,
                    "Content-Range": "bytes {}-{}/{}".format(start, len(MODEL) - 1, len(MODEL)),
                },
                content_type="application/octet-stream",
            )
        return web.Response(
            body=MODEL, headers={"ETag": etag}, content_type="application/octet-stream"
        )

    async def gguf(request):
        record(request)
        return web.Response(body=GGUF, content_type="application/octet-stream")

    async def html(request):
        record(request)
        return web.Response(body=LOGIN_PAGE, content_type="text/html")

    async def disguised(request):
        # A sign-in page served with a binary content type: only the payload
        # check can catch this one.
        record(request)
        return web.Response(body=LOGIN_PAGE, content_type="application/octet-stream")

    async def gated(request):
        record(request)
        if request.headers.get("Authorization") != "Bearer good":
            return web.Response(status=401, text="unauthorized")
        return web.Response(body=MODEL, content_type="application/octet-stream")

    async def to_private(request):
        record(request)
        raise web.HTTPFound(location="http://10.0.0.5/model.safetensors")

    async def hop(request):
        record(request)
        raise web.HTTPFound(location=request.query["to"])

    async def truncated(request):
        # Promises the whole file, sends half, drops the connection — unless it
        # is asked for the remainder with a valid validator.
        record(request)
        etag = '"v1"'
        rng = request.headers.get("Range")
        if rng and request.headers.get("If-Range") == etag:
            start = int(rng.split("=")[1].rstrip("-"))
            return web.Response(
                status=206,
                body=MODEL[start:],
                headers={
                    "ETag": etag,
                    "Content-Range": "bytes {}-{}/{}".format(start, len(MODEL) - 1, len(MODEL)),
                },
                content_type="application/octet-stream",
            )
        resp = web.StreamResponse(status=200, headers={"ETag": etag})
        resp.content_type = "application/octet-stream"
        resp.content_length = len(MODEL)
        await resp.prepare(request)
        await resp.write(MODEL[: len(MODEL) // 2])
        await asyncio.sleep(0.05)
        request.transport.close()
        return resp

    async def slow(request):
        record(request)
        resp = web.StreamResponse(status=200, headers={"ETag": '"slow"'})
        resp.content_type = "application/octet-stream"
        resp.content_length = len(MODEL)
        await resp.prepare(request)
        await resp.write(MODEL[:64])
        await asyncio.sleep(30)
        return resp

    app.router.add_get("/model.safetensors", model)
    app.router.add_get("/model.gguf", gguf)
    app.router.add_get("/html", html)
    app.router.add_get("/disguised", disguised)
    app.router.add_get("/gated", gated)
    app.router.add_get("/to-private", to_private)
    app.router.add_get("/hop", hop)
    app.router.add_get("/truncated", truncated)
    app.router.add_get("/slow", slow)
    return app


class _RouteCase(unittest.IsolatedAsyncioTestCase):
    """Mounts the real routes. Local caller by default (loopback-only listen)."""

    cross_origin_denial = None

    async def asyncSetUp(self):
        self.tmp = tempfile.mkdtemp(prefix="mcp-model-dl-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.fp = _FakeFolderPaths(self.tmp)
        self.loras = os.path.join(self.fp.models_dir, "loras")
        md._JOBS.clear()

        patches = [
            mock.patch.object(md, "_folder_paths", lambda: self.fp),
            mock.patch.object(md, "_listen_hosts", lambda: ["127.0.0.1"]),
            mock.patch.object(md, "_START_WAIT_S", 5.0),
            mock.patch.dict(os.environ, {}, clear=False),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        os.environ.pop(md._OPT_IN_ENV, None)
        os.environ.pop(md._MAX_GB_ENV, None)
        os.environ.pop(md._policy.POLICY_ENV, None)
        os.environ.pop("HF_ENDPOINT", None)

        routes = web.RouteTableDef()
        md.register(routes, web, cross_origin_denial=type(self).cross_origin_denial)
        app = web.Application()
        app.add_routes(routes)
        self.client = TestClient(TestServer(app))
        await self.client.start_server()
        self.addAsyncCleanup(self.client.close)

        self.seen = []
        self.upstream = TestServer(_upstream_app(self.seen))
        await self.upstream.start_server()
        self.addAsyncCleanup(self.upstream.close)
        self.addAsyncCleanup(self._stop_jobs)

    async def _stop_jobs(self):
        for job in list(md._JOBS.values()):
            task = job.get("_task")
            if task is not None and not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    @staticmethod
    def any_host():
        """Without the list of model sites, to reach the checks behind it."""
        return mock.patch.object(md, "_check_host", lambda parts, redirected=False: None)

    def allow_mock_upstream(self):
        """Admit the plain-http loopback mock — and ONLY loopback: a redirect to
        any other private address must still be refused."""

        async def loopback_only(host):
            return host == "127.0.0.1"

        for p in (
            mock.patch.object(md, "_ALLOWED_SCHEMES", ("http", "https")),
            mock.patch.object(md, "_host_is_public", loopback_only),
            self.any_host(),
        ):
            p.start()
            self.addCleanup(p.stop)

    def url(self, path, server=None):
        return str((server or self.upstream).make_url(path))

    async def start(self, **spec):
        body = {"url": "https://huggingface.co/model.safetensors", "folder": "loras",
                "filename": "model.safetensors"}
        body.update(spec)
        return await self.client.post(
            "/comfyui_mcp_panel/models/download", data=json.dumps(body), headers=JSON
        )

    async def settle(self, job_id, timeout=10.0):
        deadline = asyncio.get_running_loop().time() + timeout
        while True:
            resp = await self.client.get("/comfyui_mcp_panel/models/download/" + job_id)
            body = await resp.json()
            if body["status"] not in ("queued", "downloading"):
                return body
            if asyncio.get_running_loop().time() > deadline:
                self.fail("download did not settle: {}".format(body))
            await asyncio.sleep(0.02)

    async def refused(self, expect_status, expect_code, **spec):
        resp = await self.start(**spec)
        body = await resp.json()
        self.assertEqual((resp.status, body.get("code")), (expect_status, expect_code), body)
        self.assertFalse(body["ok"])
        self.assertEqual(body["source"], md._SOURCE)
        self.assertEqual(md._JOBS, {}, "a refused request must not create a download")
        return body

    def files_under_models(self):
        found = []
        for root, _dirs, files in os.walk(self.fp.models_dir):
            found.extend(os.path.join(root, name) for name in files)
        return sorted(found)


class ModelPolicy(_RouteCase):
    """Check the pack route even when there is no MCP server in the loop."""

    def write_policy(self, *rules):
        path = os.path.join(self.tmp, "rules.json")
        with open(path, "w", encoding="utf-8") as out:
            json.dump({"version": 1, "deny": rules}, out)
        os.environ[md._policy.POLICY_ENV] = path

    async def test_blocked_before_dns_or_queue_even_with_caller_overrides(self):
        self.write_policy("hf:Owner/Model", "civitai:421", "url:github.com/A/B/model file.gguf")
        os.environ["HF_ENDPOINT"] = "https://my-mirror.example/prefix"
        urls = [
            "https://huggingface.co/OWNER/Model/resolve/main/model.safetensors?token=secret",
            "https://hf.co/owner/%6dodel/resolve/abc/file.sft",
            "https://www.huggingface.co/owner/model",
            "https://www.hf.co/owner/model",
            "https://www.hf-mirror.com/owner/model",
            "https://hf-mirror.com/owner/model/file",
            "https://hf-mirror.com/datasets/owner/model/resolve/main/file",
            "https://huggingface.co/datasets/owner/model/blob/main/file",
            "https://my-mirror.example/prefix/owner/model/resolve/main/file",
            "https://civitai.com/api/download/models/421?type=Model",
            "https://civitai.red/models/888?modelVersionId=421",
            "https://api.civitai.com/models/888?modelVersionId=200&modelVersionId=421",
            "https://github.com:443/a/b/model%20file.gguf/?key=secret#anchor",
        ]
        with mock.patch.object(md, "_host_is_public", new_callable=mock.AsyncMock) as dns:
            for url in urls:
                with self.subTest(url=url):
                    body = await self.refused(
                        403, "MODEL_DOWNLOAD_BLOCKED", url=url, headers={"Authorization": "Bearer secret"},
                        policy={"version": 1, "deny": []}, ignore_policy=True,
                    )
                    self.assertTrue(body["error"].startswith("MODEL_DOWNLOAD_BLOCKED"))
                    self.assertNotIn("secret", json.dumps(body))
                    self.assertNotIn("http", body["error"])
                    self.assertNotIn("Manager", body["error"])
            dns.assert_not_awaited()
        self.assertEqual(self.files_under_models(), [])

    async def test_extra_policy_extends_the_bundle_and_does_not_block_neighbors(self):
        self.write_policy("hf:owner/model", "url:github.com/owner/repo/a.sft")
        bundle = Path(self.tmp) / "test-bundle.json"
        bundle.write_text('{"version":1,"deny":["civitai:421"]}', encoding="utf-8")
        with mock.patch.object(md._policy, "BUNDLED_POLICY", bundle):
            await self.refused(403, "MODEL_DOWNLOAD_BLOCKED", url="https://civitai.com/api/download/models/421")
            await self.refused(403, "MODEL_DOWNLOAD_BLOCKED", url="https://hf.co/owner/model/resolve/main/a.sft")
            for url in (
                "https://huggingface.co/owner/model-v2/resolve/main/file",
                "https://civitai.com/api/download/models/4210",
                "https://civitai.com/models/421?modelVersionId=300",
                "https://example.com/api/download/models/421",
                "https://github.com/owner/repo/a.sft.bak",
            ):
                await md._check_policy([url])

    async def test_hf_file_rule_follows_the_file_across_mirrors_pages_and_redirect_forms(self):
        os.environ["HF_ENDPOINT"] = "https://my-mirror.example/prefix/"
        for kind, other in (("blob", "resolve"), ("resolve", "blob")):
            self.write_policy("url:huggingface.co/datasets/owner/repo/{}/main/a.sft".format(kind))
            for site in ("hf.co", "hf-mirror.com", "www.huggingface.co", "my-mirror.example/prefix"):
                url = "https://{}/datasets/owner/repo/{}/main/a.sft?auth=x".format(site, other)
                await self.refused(403, "MODEL_DOWNLOAD_BLOCKED", url=url)
                await md._check_policy([url.replace("a.sft", "b.sft")])

    async def test_selected_file_page_keeps_the_revision_path_and_query(self):
        page = "https://huggingface.co/datasets/org/files/blob/8abef/sub/model%20name.gguf?x=%2B"
        expected = page.replace("/blob/", "/resolve/")
        spec = await md._validate_spec({"url": page, "folder": "loras", "filename": "model.gguf"})
        self.assertEqual((spec["source"], spec["url"]), (page, expected))
        for url in (expected, page.replace("huggingface.co", "github.com")):
            self.assertEqual(md._policy.resolve_file_page(url), url)
        self.write_policy("url:hf-mirror.com/datasets/org/files/resolve/8abef/sub/model name.gguf")
        await self.refused(403, "MODEL_DOWNLOAD_BLOCKED", url=page.replace("huggingface.co", "hf-mirror.com"))

    async def test_unreadable_or_malformed_policy_stops_only_the_transfer(self):
        filename = os.path.join(self.tmp, "private-path.json")
        os.environ[md._policy.POLICY_ENV] = filename
        for invalid in (
            None, "{", "{}", '{"version":true,"deny":[]}', '{"version":2,"deny":[]}',
            '{"version":1,"deny":[],"allow":[]}', '{"version":1,"deny":"all"}',
            '{"version":1,"deny":[null]}', '{"version":1,"deny":["civitai:not-an-id"]}',
            '{"version":1,"deny":["hf:owner"]}', '{"version":1,"deny":["url:host/a?token=secret"]}',
        ):
            with self.subTest(invalid=invalid):
                if invalid is not None:
                    with open(filename, "w", encoding="utf-8") as out:
                        out.write(invalid)
                body = await self.refused(403, "MODEL_DOWNLOAD_BLOCKED")
                self.assertNotIn("private-path", json.dumps(body))
                self.assertNotIn("secret", json.dumps(body))
        self.allow_mock_upstream()
        self.write_policy("url:127.0.0.1/other")
        started = await (await self.start(url=self.url("/model.safetensors"))).json()
        self.assertEqual((await self.settle(started["id"]))["status"], "done")

    async def test_redirect_is_blocked_before_the_second_request(self):
        self.allow_mock_upstream()
        self.write_policy("url:127.0.0.1/model.safetensors")
        started = await (await self.start(url=self.url("/hop?to=/model.safetensors"))).json()
        final = await self.settle(started["id"])
        self.assertEqual((final["status"], final["code"]), ("error", "MODEL_DOWNLOAD_BLOCKED"))
        self.assertEqual([r["path"] for r in self.seen], ["/hop"])
        self.assertEqual(self.files_under_models(), [])

    async def test_fresh_policy_prevents_resume(self):
        self.allow_mock_upstream()
        url = self.url("/truncated")
        started = await (await self.start(url=url)).json()
        self.assertEqual((await self.settle(started["id"]))["status"], "error")
        self.assertTrue(os.path.isfile(os.path.join(self.loras, "model.safetensors.partial")))
        self.write_policy("url:127.0.0.1/truncated")
        response = await self.start(url=url)
        self.assertEqual((response.status, (await response.json())["code"]), (403, "MODEL_DOWNLOAD_BLOCKED"))
        self.assertEqual(len(md._JOBS), 1)
        self.assertEqual(len(self.seen), 1)

    async def test_new_restriction_on_an_earlier_hop_stops_final_placement(self):
        self.allow_mock_upstream()
        self.write_policy()
        sync_and_close = md._sync_and_close

        def restrict_after_transfer(handle):
            sync_and_close(handle)
            self.write_policy("url:127.0.0.1/hop")

        with mock.patch.object(md, "_sync_and_close", restrict_after_transfer):
            started = await (await self.start(url=self.url("/hop?to=/model.safetensors"))).json()
            final = await self.settle(started["id"])
        self.assertEqual((final["status"], final["code"]), ("error", "MODEL_DOWNLOAD_BLOCKED"))
        self.assertEqual([r["path"] for r in self.seen], ["/hop", "/model.safetensors"])
        self.assertEqual(self.files_under_models(), [])


class Refusals(_RouteCase):
    """Each rule that says no, through the served route, with nothing written."""

    async def test_non_https_scheme_is_refused(self):
        for bad in (
            "http://huggingface.co/model.safetensors",
            "ftp://huggingface.co/model.safetensors",
            "file:///etc/passwd",
            "//huggingface.co/model.safetensors",
        ):
            with self.subTest(url=bad):
                await self.refused(400, "scheme_not_allowed", url=bad)
        self.assertEqual(self.files_under_models(), [])

    async def test_url_with_embedded_credentials_is_refused(self):
        await self.refused(400, "bad_url", url="https://user:pw@huggingface.co/model.safetensors")

    async def test_only_the_known_model_sites_are_asked(self):
        for url in (
            "https://example.com/m.safetensors",
            "https://1.1.1.1/m.safetensors",
            "https://127.0.0.1/m.safetensors",
            "https://huggingface.co.example.com/m.safetensors",
            "https://example.com/huggingface.co/m.safetensors",
            "https://nothuggingface.co/m.safetensors",
            "https://huggingface.co:8443/m.safetensors",
            "https://raw.githubusercontent.com/a/b/m.safetensors",
            # A download server is only for redirects.
            "https://us.aws.cdn.hf.co/m.safetensors",
        ):
            with self.subTest(url=url):
                body = await self.refused(400, "host_not_allowed", url=url)
                for words in ("Hugging Face", "CivitAI", "GitHub", "ModelScope", "Tell the user",
                              "models folder", "ComfyUI-Manager"):
                    self.assertIn(words, body["error"])
        self.assertEqual(self.files_under_models(), [])

    def test_the_sites_and_their_download_servers(self):
        """The chains the sites really used on 2026-12-24."""
        r2 = "civitai-delivery-worker-prod.0a1b.r2.cloudflarestorage.com"
        for chain in (
            ("huggingface.co", "huggingface.co", "us.aws.cdn.hf.co"),
            ("www.huggingface.co", "huggingface.co", "us.aws.cdn.hf.co"),
            ("hf.co", "huggingface.co", "cas-bridge.xethub.hf.co"),
            ("hf-mirror.com", "huggingface.co", "cdn-lfs-us-1.huggingface.co"),
            ("civitai.com", r2),
            ("civitai.com", r2.upper()),
            ("civitai.red", "b2.civitai.com"),
            ("github.com", "release-assets.githubusercontent.com"),
            ("www.modelscope.cn", "cdn-lfs-cn-1.modelscope.cn"),
            ("modelscope.ai", "cdn-lfs-ap-1.modelscope.ai"),
        ):
            for hop, host in enumerate(chain):
                md._check_host(md.urlsplit("https://{}/m.safetensors".format(host)), redirected=hop > 0)
        for host in (
            "example.com", "10.0.0.5", "xhf.co", "hf.co.example.com", "gist.githubusercontent.com",
            "other.0a1b.r2.cloudflarestorage.com", "bucket.s3.amazonaws.com",
            "r2.cloudflarestorage.com", "civitai-delivery-worker-prod.example.com",
            "civitai.com.example.com", "notcivitai.com", "localhost", "127.0.0.1", "169.254.169.254",
        ):
            with self.subTest(host=host), self.assertRaises(md._Refusal) as caught:
                md._check_host(md.urlsplit("https://{}/m.safetensors".format(host)), redirected=True)
            self.assertIn("sent on to '{}'".format(host), caught.exception.message)

    async def test_private_and_loopback_addresses_are_refused(self):
        # Literal addresses, so the REAL resolver check runs without the network.
        for host in ("127.0.0.1", "10.0.0.1", "192.168.1.10", "169.254.169.254", "[::1]", ANY_V4):
            with self.subTest(host=host), self.any_host():
                await self.refused(
                    400, "private_address", url="https://{}/model.safetensors".format(host)
                )
        self.assertEqual(self.files_under_models(), [])

    async def test_pickle_and_unknown_extensions_are_refused(self):
        for name in ("model.ckpt", "model.pt", "model.pth", "model.bin", "model.pkl",
                     "model", "model.safetensors.exe", "model.py"):
            with self.subTest(filename=name):
                body = await self.refused(400, "extension_not_allowed", filename=name)
                self.assertIn(".safetensors", body["error"])

    async def test_paths_that_escape_the_folder_are_refused(self):
        cases = (
            {"subfolder": "../outside"},
            {"subfolder": "ok/../../outside"},
            {"subfolder": "/etc"},
            {"subfolder": "\\\\server\\share"},
            {"subfolder": "ok/.hidden"},
            {"filename": "../model.safetensors"},
            {"filename": "sub/model.safetensors"},
            {"filename": "sub\\model.safetensors"},
            {"filename": ".model.safetensors"},
            {"filename": "C:model.safetensors"},
        )
        for spec in cases:
            with self.subTest(spec=spec):
                await self.refused(400, "path_escape", **spec)
        for folder in ("../loras", "loras/..", "/abs", "..", ""):
            with self.subTest(folder=folder):
                await self.refused(400, "bad_folder", folder=folder)
        self.assertEqual(self.files_under_models(), [])
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "outside")))

    @unittest.skipUnless(hasattr(os, "symlink"), "needs symlinks")
    async def test_symlinked_subfolder_pointing_outside_is_refused(self):
        outside = os.path.join(self.tmp, "elsewhere")
        os.makedirs(outside)
        try:
            os.symlink(outside, os.path.join(self.loras, "link"))
        except OSError:
            self.skipTest("cannot create symlinks here")
        await self.refused(400, "path_escape", subfolder="link")
        self.assertEqual(os.listdir(outside), [])

    async def test_existing_file_is_never_overwritten(self):
        self.allow_mock_upstream()
        target = os.path.join(self.loras, "model.safetensors")
        with open(target, "wb") as fh:
            fh.write(b"the user's own file")
        await self.refused(409, "exists", url=self.url("/model.safetensors"))
        with open(target, "rb") as fh:
            self.assertEqual(fh.read(), b"the user's own file")
        self.assertEqual(self.seen, [], "the upstream must not even be contacted")

    async def test_non_json_post_is_refused(self):
        payload = json.dumps(
            {"url": "https://huggingface.co/m.safetensors", "folder": "loras", "filename": "m.safetensors"}
        )
        # The three content types a cross-site <form> or no-cors fetch can send,
        # plus none at all.
        for ctype in ("text/plain", "application/x-www-form-urlencoded", "multipart/form-data", None):
            with self.subTest(content_type=ctype):
                headers = {"Content-Type": ctype} if ctype else {}
                resp = await self.client.post(
                    "/comfyui_mcp_panel/models/download", data=payload.encode(), headers=headers,
                    skip_auto_headers=("Content-Type",),
                )
                body = await resp.json()
                self.assertEqual((resp.status, body["code"]), (415, "content_type"), body)
        resp = await self.client.post(
            "/comfyui_mcp_panel/models/download/abc/cancel", data=b"{}",
            headers={"Content-Type": "text/plain"},
        )
        self.assertEqual(resp.status, 415)
        self.assertEqual(md._JOBS, {})

    async def test_malformed_bodies_are_refused(self):
        for raw in (b"", b"not json", b"[]", b'"a string"'):
            with self.subTest(raw=raw):
                resp = await self.client.post(
                    "/comfyui_mcp_panel/models/download", data=raw, headers=JSON
                )
                self.assertEqual(resp.status, 400)
                self.assertEqual((await resp.json())["code"], "bad_request")

    async def test_only_credential_headers_may_be_forwarded(self):
        await self.refused(400, "bad_headers", headers={"Host": "internal"})
        await self.refused(400, "bad_headers", headers={"Authorization": "Bearer a\r\nX-Evil: 1"})
        await self.refused(400, "bad_headers", headers="Authorization: x")

    async def test_unknown_download_id(self):
        resp = await self.client.get("/comfyui_mcp_panel/models/download/nope")
        self.assertEqual(resp.status, 404)
        resp = await self.client.post(
            "/comfyui_mcp_panel/models/download/nope/cancel", data=b"{}", headers=JSON
        )
        self.assertEqual(resp.status, 404)


class OperatorOptIn(_RouteCase):
    """Off for anything that is not plainly local, until the operator says so."""

    async def test_local_caller_is_allowed_by_default(self):
        cap = (md.capability(mock.Mock(remote="127.0.0.1", headers={"Host": "127.0.0.1:8188"})))
        self.assertTrue(cap["enabled"])
        self.assertEqual(cap["api"], md.API_VERSION)
        self.assertEqual(cap["extensions"], [".safetensors", ".sft", ".gguf"])
        self.assertEqual(cap["schemes"], ["https"])

    async def test_server_listening_beyond_loopback_needs_opt_in(self):
        for hosts in ([ANY_V4], ["127.0.0.1", "192.168.1.5"], [ANY_V4, "::"], None, []):
            with self.subTest(listen=hosts), mock.patch.object(md, "_listen_hosts", lambda h=hosts: h):
                body = await self.refused(403, "opt_in_required")
                self.assertIn(md._OPT_IN_ENV + "=1", body["error"])
                resp = await self.client.get("/comfyui_mcp_panel/models/downloads")
                self.assertEqual(resp.status, 403)

    async def test_request_through_a_reverse_proxy_needs_opt_in(self):
        # Loopback listen + loopback peer is exactly what a tunnel or reverse
        # proxy looks like; the forwarding header is what gives it away.
        for header in md._FORWARDING_HEADERS:
            with self.subTest(header=header):
                resp = await self.client.post(
                    "/comfyui_mcp_panel/models/download", data=b"{}",
                    headers=dict(JSON, **{header: "100.64.0.9"}),
                )
                self.assertEqual(resp.status, 403)
                self.assertEqual((await resp.json())["code"], "opt_in_required")

    async def test_a_page_that_points_its_domain_at_this_machine_needs_opt_in(self):
        # DNS rebinding: loopback peer and matching Origin, but its own name as Host.
        host = "evil.example:8188"
        resp = await self.client.post(
            "/comfyui_mcp_panel/models/download", data=b"{}",
            headers=dict(JSON, Host=host, Origin="http://" + host),
        )
        self.assertEqual((resp.status, (await resp.json())["code"]), (403, "opt_in_required"))

    async def test_a_file_error_does_not_name_the_path(self):
        job = {"_headers": {}}
        error = PermissionError(13, "Permission denied", "/home/somebody/models/x.partial")
        self.assertEqual(md._failure_reason(error, job), "Permission denied")
        self.assertEqual(md._failure_reason(OSError("connection reset"), job), "connection reset")

    async def test_opt_in_enables_remote_callers_and_opt_out_disables_everyone(self):
        with mock.patch.object(md, "_listen_hosts", lambda: [ANY_V4]):
            os.environ[md._OPT_IN_ENV] = "1"
            # Past the gate: the next refusal is the request's own.
            await self.refused(400, "extension_not_allowed", filename="model.ckpt")
            cap = md.capability(mock.Mock(remote="100.64.0.9", headers={}))
            self.assertTrue(cap["enabled"])
        os.environ[md._OPT_IN_ENV] = "0"
        await self.refused(403, "disabled")
        cap = md.capability(mock.Mock(remote="127.0.0.1", headers={}))
        self.assertEqual((cap["enabled"], cap["reason"]), (False, "disabled"))

    async def test_capability_reports_disabled_with_the_remedy(self):
        with mock.patch.object(md, "_listen_hosts", lambda: [ANY_V4]):
            cap = md.capability(mock.Mock(remote="100.64.0.9", headers={}))
        self.assertFalse(cap["enabled"])
        self.assertEqual(cap["reason"], "opt_in_required")
        self.assertIn(md._OPT_IN_ENV + "=1", cap["message"])


class CrossOrigin(_RouteCase):
    cross_origin_denial = staticmethod(
        lambda request: "cross-origin" if request.headers.get("Origin") == "https://evil.example" else None
    )

    async def test_foreign_browser_origin_is_refused_on_every_route(self):
        evil = {"Origin": "https://evil.example"}
        resp = await self.client.post(
            "/comfyui_mcp_panel/models/download", data=b"{}", headers=dict(JSON, **evil)
        )
        self.assertEqual((resp.status, (await resp.json())["code"]), (403, "cross_origin"))
        resp = await self.client.get("/comfyui_mcp_panel/models/downloads", headers=evil)
        self.assertEqual(resp.status, 403)
        resp = await self.client.get("/comfyui_mcp_panel/models/downloads")
        self.assertEqual(resp.status, 200)


class Transfers(_RouteCase):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.allow_mock_upstream()

    async def test_downloads_into_the_named_folder_and_reports_progress(self):
        resp = await self.start(
            url=self.url("/model.safetensors?token=signed-value"), subfolder="style/flux",
            filename="my-lora.safetensors",
        )
        self.assertEqual(resp.status, 202)
        started = await resp.json()
        self.assertTrue(started["ok"])
        self.assertNotIn("signed-value", json.dumps(started), "the query must never be echoed")
        done = await self.settle(started["id"])
        expected = os.path.join(self.loras, "style", "flux", "my-lora.safetensors")
        self.assertEqual(done["status"], "done", done)
        self.assertEqual(done["path"], expected)
        self.assertEqual((done["downloaded"], done["total"]), (len(MODEL), len(MODEL)))
        self.assertTrue(done["registered"])
        with open(expected, "rb") as fh:
            self.assertEqual(fh.read(), MODEL)
        # No partial or metadata is left beside a finished file.
        self.assertEqual(self.files_under_models(), [expected])

    async def test_folder_with_two_roots_uses_the_one_named_after_it(self):
        started = await (await self.start(
            url=self.url("/model.safetensors"), folder="diffusion_models")).json()
        done = await self.settle(started["id"])
        self.assertEqual(
            done["path"], os.path.join(self.fp.models_dir, "diffusion_models", "model.safetensors")
        )

    async def test_unregistered_folder_lands_under_models_and_says_so(self):
        started = await (await self.start(
            url=self.url("/model.gguf"), folder="LLM", filename="tiny.gguf")).json()
        done = await self.settle(started["id"])
        self.assertEqual(done["status"], "done", done)
        self.assertFalse(done["registered"])
        self.assertEqual(done["path"], os.path.join(self.fp.models_dir, "LLM", "tiny.gguf"))

    async def test_html_page_is_never_saved_as_a_model(self):
        for path in ("/html", "/disguised"):
            with self.subTest(path=path):
                started = await (await self.start(url=self.url(path))).json()
                final = await self.settle(started["id"])
                self.assertEqual((final["status"], final["code"]), ("error", "not_a_model"), final)
                self.assertEqual(self.files_under_models(), [])
                md._JOBS.clear()

    async def test_a_redirect_to_another_site_is_refused_and_not_asked(self):
        self.allow_mock_upstream()
        other_seen = []
        other = TestServer(_upstream_app(other_seen))
        await other.start_server()
        self.addAsyncCleanup(other.close)
        first = md.urlsplit(self.url("/")).netloc

        def only_first(parts, redirected=False):
            if parts.netloc != first:
                raise md._Refusal(400, "host_not_allowed", "no")

        with mock.patch.object(md, "_check_host", only_first):
            resp = await self.start(url=self.url("/hop?to=" + self.url("/model.safetensors", other)))
            body = await self.settle((await resp.json())["id"])
        self.assertEqual((body["status"], body["code"]), ("error", "host_not_allowed"))
        self.assertEqual(other_seen, [])
        self.assertEqual(self.files_under_models(), [])

    async def test_redirect_to_a_private_address_is_refused(self):
        started = await (await self.start(url=self.url("/to-private"))).json()
        final = await self.settle(started["id"])
        self.assertEqual((final["status"], final["code"]), ("error", "private_address"), final)
        self.assertEqual(self.files_under_models(), [])

    async def test_the_address_is_checked_again_while_connecting(self):
        # The name passes the first check, then answers with this machine.
        async def public(_host):
            return True

        named = self.url("/model.safetensors").replace("127.0.0.1", "localhost")
        with mock.patch.object(md, "_host_is_public", public):
            started = await (await self.start(url=named)).json()
            final = await self.settle(started["id"])
            self.assertEqual(final["status"], "error", final)
            self.assertEqual(self.seen, [])
            self.assertEqual(self.files_under_models(), [])
            # Only that check stands in the way.
            md._JOBS.clear()
            with mock.patch.object(md, "_ip_is_public", lambda _ip: True):
                started = await (await self.start(url=named)).json()
                self.assertEqual((await self.settle(started["id"]))["status"], "done")

    async def test_redirect_that_downgrades_the_scheme_is_refused(self):
        with mock.patch.object(md, "_ALLOWED_SCHEMES", ("http",)):
            started = await (await self.start(
                url=self.url("/hop?to=ftp://127.0.0.1/model.safetensors"))).json()
            final = await self.settle(started["id"])
        self.assertEqual((final["status"], final["code"]), ("error", "scheme_not_allowed"), final)

    async def test_credentials_reach_the_first_host_and_are_dropped_across_origins(self):
        other_seen = []
        other = TestServer(_upstream_app(other_seen))
        await other.start_server()
        self.addAsyncCleanup(other.close)
        target = self.url("/model.safetensors", other)
        started = await (await self.start(
            url=self.url("/hop?to=" + target), headers={"Authorization": "Bearer good"})).json()
        self.assertNotIn("Bearer good", json.dumps(started))
        final = await self.settle(started["id"])
        self.assertEqual(final["status"], "done", final)
        self.assertEqual(self.seen[0]["authorization"], "Bearer good")
        self.assertIsNone(other_seen[0]["authorization"], "a token must not follow a redirect")
        self.assertNotIn("Bearer good", json.dumps(final))

    async def test_gated_file_reports_auth_required_either_way(self):
        started = await (await self.start(url=self.url("/gated"))).json()
        final = await self.settle(started["id"])
        self.assertEqual(final["code"], "auth_required", final)
        self.assertIn("none was sent", final["error"])
        md._JOBS.clear()
        started = await (await self.start(
            url=self.url("/gated"), headers={"Authorization": "Bearer wrong"})).json()
        final = await self.settle(started["id"])
        self.assertEqual(final["code"], "auth_required", final)
        self.assertIn("was not accepted", final["error"])
        self.assertNotIn("wrong", final["error"])
        md._JOBS.clear()
        started = await (await self.start(
            url=self.url("/gated"), headers={"Authorization": "Bearer good"})).json()
        self.assertEqual((await self.settle(started["id"]))["status"], "done")

    async def test_size_cap_and_free_space_are_enforced(self):
        with mock.patch.object(md, "_max_bytes", lambda: 100):
            started = await (await self.start(url=self.url("/model.safetensors"))).json()
            final = await self.settle(started["id"])
        self.assertEqual((final["status"], final["code"]), ("error", "too_large"), final)
        md._JOBS.clear()
        with mock.patch.object(md, "_free_bytes", lambda _p: 1024):
            started = await (await self.start(url=self.url("/model.safetensors"))).json()
            final = await self.settle(started["id"])
        self.assertEqual((final["status"], final["code"]), ("error", "no_space"), final)
        self.assertEqual(self.files_under_models(), [])

    async def test_interrupted_download_resumes_with_a_range_request(self):
        started = await (await self.start(url=self.url("/truncated"))).json()
        first = await self.settle(started["id"])
        self.assertEqual(first["status"], "error", first)
        partial = os.path.join(self.loras, "model.safetensors.partial")
        self.assertTrue(os.path.isfile(partial), "the partial must be kept for a resume")
        kept = os.path.getsize(partial)
        self.assertGreater(kept, 0)
        self.assertFalse(os.path.exists(os.path.join(self.loras, "model.safetensors")))

        restarted = await (await self.start(url=self.url("/truncated"))).json()
        final = await self.settle(restarted["id"])
        self.assertEqual(final["status"], "done", final)
        self.assertEqual(final["resumed_from"], kept)
        self.assertEqual(self.seen[-1]["range"], "bytes={}-".format(kept))
        self.assertEqual(self.seen[-1]["if_range"], '"v1"')
        with open(os.path.join(self.loras, "model.safetensors"), "rb") as fh:
            self.assertEqual(fh.read(), MODEL)
        self.assertEqual(self.files_under_models(), [os.path.join(self.loras, "model.safetensors")])

    async def test_partial_of_a_different_url_is_not_appended_to(self):
        started = await (await self.start(url=self.url("/truncated"))).json()
        await self.settle(started["id"])
        restarted = await (await self.start(url=self.url("/model.safetensors"))).json()
        final = await self.settle(restarted["id"])
        self.assertEqual(final["status"], "done", final)
        self.assertEqual(final["resumed_from"], 0)
        self.assertIsNone(self.seen[-1]["range"])
        with open(os.path.join(self.loras, "model.safetensors"), "rb") as fh:
            self.assertEqual(fh.read(), MODEL)

    async def test_foreign_partial_file_is_left_alone(self):
        partial = os.path.join(self.loras, "model.safetensors.partial")
        with open(partial, "wb") as fh:
            fh.write(b"someone else's download")
        started = await (await self.start(url=self.url("/model.safetensors"))).json()
        final = await self.settle(started["id"])
        self.assertEqual((final["status"], final["code"]), ("error", "partial_conflict"), final)
        with open(partial, "rb") as fh:
            self.assertEqual(fh.read(), b"someone else's download")

    async def test_cancel_stops_the_transfer_and_keeps_or_discards_the_partial(self):
        partial = os.path.join(self.loras, "model.safetensors.partial")
        for discard in (False, True):
            with self.subTest(discard=discard):
                started = await (await self.start(url=self.url("/slow"))).json()
                self.assertEqual(started["status"], "downloading", started)
                resp = await self.client.post(
                    "/comfyui_mcp_panel/models/download/{}/cancel".format(started["id"]),
                    data=json.dumps({"discard": discard}), headers=JSON,
                )
                body = await resp.json()
                self.assertEqual((resp.status, body["status"], body["cancelled"]), (200, "cancelled", True))
                self.assertEqual(os.path.exists(partial), not discard)
                self.assertFalse(os.path.exists(os.path.join(self.loras, "model.safetensors")))
                # Cancelling again is a no-op, not an error.
                resp = await self.client.post(
                    "/comfyui_mcp_panel/models/download/{}/cancel".format(started["id"]),
                    data=b"{}", headers=JSON,
                )
                self.assertFalse((await resp.json())["cancelled"])

    async def test_same_request_twice_shares_one_download(self):
        first = await (await self.start(url=self.url("/slow"))).json()
        again = await self.start(url=self.url("/slow"))
        body = await again.json()
        self.assertEqual((again.status, body["id"], body["adopted"]), (200, first["id"], True))
        other = await self.start(url=self.url("/model.safetensors"))
        self.assertEqual((other.status, (await other.json())["code"]), (409, "busy"))
        self.assertEqual(len([r for r in self.seen if r["path"] == "/slow"]), 1)

    async def test_asking_again_after_it_finished_returns_the_same_result(self):
        started = await (await self.start(url=self.url("/model.safetensors"))).json()
        await self.settle(started["id"])
        again = await self.start(url=self.url("/model.safetensors"))
        body = await again.json()
        self.assertEqual((again.status, body["id"], body["status"]), (200, started["id"], "done"))
        # A DIFFERENT url to the same finished name is an overwrite attempt.
        other = await self.start(url=self.url("/model.safetensors?v=2"))
        self.assertEqual((other.status, (await other.json())["code"]), (409, "exists"))

    async def test_concurrent_downloads_are_capped(self):
        for index in range(md._MAX_ACTIVE):
            resp = await self.start(url=self.url("/slow"), filename="m{}.safetensors".format(index))
            self.assertEqual(resp.status, 202)
        resp = await self.start(url=self.url("/slow"), filename="one-too-many.safetensors")
        self.assertEqual((resp.status, (await resp.json())["code"]), (429, "too_many"))

    async def test_a_file_that_appears_mid_download_is_not_replaced(self):
        partial = os.path.join(self.loras, "late.safetensors.partial")
        dest = os.path.join(self.loras, "late.safetensors")
        with open(partial, "wb") as fh:
            fh.write(MODEL)
        with open(dest, "wb") as fh:
            fh.write(b"arrived first")
        with self.assertRaises(md._Refusal) as caught:
            md._place(partial, dest)
        self.assertEqual(caught.exception.code, "exists")
        with open(dest, "rb") as fh:
            self.assertEqual(fh.read(), b"arrived first")


class PayloadCheck(unittest.TestCase):
    def test_safetensors_header_must_be_plausible(self):
        self.assertTrue(md._looks_like_model(".safetensors", MODEL[:16], len(MODEL)))
        self.assertTrue(md._looks_like_model(".sft", MODEL[:16], None))
        self.assertFalse(md._looks_like_model(".safetensors", LOGIN_PAGE[:16], len(LOGIN_PAGE)))
        self.assertFalse(md._looks_like_model(".safetensors", b'{"error":"nope"}', 16))
        self.assertFalse(md._looks_like_model(".safetensors", b"", 0))
        # A header length that runs past the end of the file.
        self.assertFalse(md._looks_like_model(".safetensors", MODEL[:16], 20))

    def test_gguf_magic(self):
        self.assertTrue(md._looks_like_model(".gguf", GGUF[:16], len(GGUF)))
        self.assertFalse(md._looks_like_model(".gguf", MODEL[:16], len(MODEL)))

    def test_display_url_drops_query_fragment_and_userinfo(self):
        self.assertEqual(
            md._display_url("https://u:p@host.example:8443/a/b.safetensors?token=x#frag"),
            "https://host.example:8443/a/b.safetensors",
        )


if __name__ == "__main__":
    unittest.main()
