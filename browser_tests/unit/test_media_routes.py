"""aiohttp-LEVEL tests for the Media Manager routes (py/media_routes.py).

These mount the REAL routes (via media_routes.register, exactly as __init__.py
does) in a live aiohttp Application over temporary output/input/temp folders,
and drive them through the served routes. The routes' whole value is what they
REFUSE — a path that climbs out, an absolute path, a symlink that leads out, a
foreign browser origin, an oversized batch — and a refusal nothing runs
regresses in silence.

Run:
    python -m unittest browser_tests.unit.test_media_routes
    python browser_tests/unit/test_media_routes.py
"""

import json
import os
import shutil
import sys
import tempfile
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "py"))

from aiohttp import web  # noqa: E402
from aiohttp.test_utils import TestClient, TestServer  # noqa: E402

import media_routes as mr  # noqa: E402

JSON = {"Content-Type": "application/json"}
SAME_ORIGIN = {"Origin": "http://comfy.local:8188"}
EVIL = {"Origin": "https://evil.example"}


class _FakeFolderPaths:
    def __init__(self, base):
        self.out = os.path.join(base, "output")
        self.inp = os.path.join(base, "input")
        self.tmp = os.path.join(base, "temp")
        for d in (self.out, self.inp, self.tmp):
            os.makedirs(d, exist_ok=True)

    def get_output_directory(self):
        return self.out

    def get_input_directory(self):
        return self.inp

    def get_temp_directory(self):
        return self.tmp


def _write(path, data=b"x", mtime=None):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as fh:
        fh.write(data)
    if mtime is not None:
        os.utime(path, (mtime, mtime))


def _evil_denial(request):
    return "cross_origin_denied" if request.headers.get("Origin") == EVIL["Origin"] else None


class _RouteCase(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.base = os.path.realpath(tempfile.mkdtemp(prefix="mcp-media-"))
        self.addCleanup(shutil.rmtree, self.base, True)
        self.fp = _FakeFolderPaths(os.path.join(self.base, "comfy"))
        self.outside = os.path.join(self.base, "outside")
        os.makedirs(self.outside)
        self.secret = os.path.join(self.outside, "secret.png")
        _write(self.secret, b"do not touch")

        patch = mock.patch.object(mr, "_folder_paths", lambda: self.fp)
        patch.start()
        self.addCleanup(patch.stop)

        routes = web.RouteTableDef()
        self.local = True  # whether the caller runs on ComfyUI's computer
        os.environ.pop(mr._OPT_IN_ENV, None)
        mr.register(
            routes,
            web,
            cross_origin_denial=_evil_denial,
            private_denial=lambda request: None if self.local or request.headers.get("Origin") else "elsewhere",
            same_machine=lambda _request: self.local,
        )
        app = web.Application()
        app.add_routes(routes)
        self.client = TestClient(TestServer(app))
        await self.client.start_server()
        self.addAsyncCleanup(self.client.close)

    async def post(self, route, body, headers=None):
        resp = await self.client.post(
            "/comfyui_mcp_panel/media/" + route,
            data=json.dumps(body),
            headers=dict(JSON, **(headers or {})),
        )
        return resp, await resp.json()

    async def listing(self, **query):
        resp = await self.client.get("/comfyui_mcp_panel/media/list", params=query)
        self.assertEqual(resp.status, 200)
        return await resp.json()

    def assert_secret_intact(self):
        with open(self.secret, "rb") as fh:
            self.assertEqual(fh.read(), b"do not touch")
        self.assertEqual(os.listdir(self.outside), ["secret.png"])


class StagingUsage(_RouteCase):
    query = {"dir": "input", "subfolder": "_panel_staged", "stage_usage": "1", "limit": "1"}

    async def _refusal(self, code, **overrides):
        resp = await self.client.get("/comfyui_mcp_panel/media/list", params={**self.query, **overrides})
        self.assertIn(resp.status, (400, 409))
        body = await resp.json()
        self.assertEqual(body["code"], code)
        self.assertNotIn("total_bytes", body)

    async def test_usage_counts_only_staged_files_without_a_library_scan(self):
        _write(os.path.join(self.fp.inp, "library", "unrelated.mp4"), b"video")
        folder = os.path.join(self.fp.inp, "_panel_staged")
        with mock.patch.object(mr, "list_live", side_effect=AssertionError("unrelated library scan")):
            self.assertEqual((await self.listing(**self.query))["total_bytes"], 0)
            self.assertFalse(os.path.exists(folder))
            _write(os.path.join(folder, "clip.mp4"), b"abcdef")
            _write(os.path.join(folder, "extra", "file.png"), b"abc")
            _write(os.path.join(folder, ".hidden"), b"12")
            self.assertEqual(
                await self.listing(**self.query),
                {"ok": True, "api": mr.API_VERSION, "dir": "input", "total_bytes": 11},
            )

    async def test_usage_never_measures_arbitrary_directories(self):
        await self._refusal("bad_request", subfolder="../other")
        await self._refusal("bad_request", dir="output")
        _write(os.path.join(self.fp.inp, "_panel_staged"))
        await self._refusal("unsafe_staging")

    async def test_incomplete_scans_are_not_free_space(self):
        folder = os.path.join(self.fp.inp, "_panel_staged")
        _write(os.path.join(folder, "first.png"))
        _write(os.path.join(folder, "second.png"))
        with mock.patch.object(mr, "_MAX_SCAN", 1):
            await self._refusal("staging_limit")
        with mock.patch.object(mr, "_staged_input_bytes", side_effect=PermissionError()):
            await self._refusal("staging_unreadable")

    async def test_usage_refuses_linked_folders_and_entries(self):
        folder = os.path.join(self.fp.inp, "_panel_staged")
        os.symlink(self.outside, folder, target_is_directory=True)
        await self._refusal("unsafe_staging")
        os.unlink(folder)
        os.mkdir(folder)
        os.symlink(self.secret, os.path.join(folder, "link"))
        await self._refusal("unsafe_staging")
        self.assert_secret_intact()


class Listing(_RouteCase):
    async def test_lists_newest_first_with_subfolders_and_skips_trash_and_hidden(self):
        now = time.time()
        _write(os.path.join(self.fp.out, "old.png"), mtime=now - 3600)
        _write(os.path.join(self.fp.out, "video", "clip.mp4"), mtime=now - 60)
        _write(os.path.join(self.fp.out, "new.png"), mtime=now)
        _write(os.path.join(self.fp.out, ".hidden.png"))
        _write(os.path.join(self.fp.out, mr.TRASH_DIR, "20260101-000000-abcdef", "gone.png"))
        _write(os.path.join(self.fp.tmp, "preview.png"))
        _write(os.path.join(self.fp.tmp, "unsaved.mp4"), mtime=now - 10)
        body = await self.listing(dir="output")
        self.assertEqual(
            [(i["root"], i["path"]) for i in body["items"]],
            [("output", "new.png"), ("temp", "unsaved.mp4"), ("output", "video/clip.mp4"), ("output", "old.png")],
        )
        self.assertEqual(body["items"][2]["kind"], "video")
        self.assertEqual(body["items"][2]["subfolder"], "video")
        self.assertIn("video", body["subfolders"])

    async def test_filters(self):
        now = time.time()
        _write(os.path.join(self.fp.out, "a_cat.png"), mtime=now)
        _write(os.path.join(self.fp.out, "sub", "b_cat.mp4"), mtime=now)
        _write(os.path.join(self.fp.out, "c_dog.png"), mtime=now - 7200)
        body = await self.listing(dir="output", q="cat", include_temp="0")
        self.assertEqual({i["path"] for i in body["items"]}, {"a_cat.png", "sub/b_cat.mp4"})
        body = await self.listing(dir="output", kind="video")
        self.assertEqual([i["path"] for i in body["items"]], ["sub/b_cat.mp4"])
        body = await self.listing(dir="output", since=str(now - 3600))
        self.assertEqual({i["path"] for i in body["items"]}, {"a_cat.png", "sub/b_cat.mp4"})
        body = await self.listing(dir="output", subfolder="sub")
        self.assertEqual([i["path"] for i in body["items"]], ["sub/b_cat.mp4"])
        body = await self.listing(dir="output", limit="1", offset="1")
        self.assertEqual((body["total"], len(body["items"])), (3, 1))

    async def test_symlinks_are_not_listed(self):
        os.symlink(self.secret, os.path.join(self.fp.out, "link.png"))
        os.symlink(self.outside, os.path.join(self.fp.out, "linkdir"))
        body = await self.listing(dir="output")
        self.assertEqual(body["items"], [])


class TrashAndRestore(_RouteCase):
    async def test_round_trip(self):
        src = os.path.join(self.fp.out, "sub", "bad.png")
        _write(src, b"render")
        resp, body = await self.post("trash", {"items": [{"root": "output", "path": "sub/bad.png"}]})
        self.assertEqual(resp.status, 200, body)
        result = body["results"][0]
        self.assertEqual(result["status"], "moved", result)
        self.assertFalse(os.path.exists(src))
        trashed = os.path.join(self.fp.out, mr.TRASH_DIR, result["stamp"], "sub", "bad.png")
        with open(trashed, "rb") as fh:
            self.assertEqual(fh.read(), b"render")

        listing = await self.listing(dir="trash")
        self.assertEqual([i["id"] for i in listing["items"]], [result["trash_id"]])
        self.assertEqual(listing["items"][0]["view_subfolder"], "{}/{}/sub".format(mr.TRASH_DIR, result["stamp"]))
        self.assertEqual((await self.listing(dir="output"))["items"], [])

        resp, body = await self.post("restore", {"items": [result["trash_id"]]})
        self.assertEqual(body["results"][0]["status"], "restored", body)
        with open(src, "rb") as fh:
            self.assertEqual(fh.read(), b"render")
        # The emptied batch directory is pruned.
        self.assertEqual(os.listdir(os.path.join(self.fp.out, mr.TRASH_DIR)), [])

    async def test_input_root_and_plain_string_paths(self):
        _write(os.path.join(self.fp.inp, "ref.png"))
        _, body = await self.post("trash", {"items": [{"root": "input", "path": "ref.png"}]})
        self.assertEqual(body["results"][0]["status"], "moved")
        self.assertTrue(os.path.isdir(os.path.join(self.fp.inp, mr.TRASH_DIR)))
        _write(os.path.join(self.fp.out, "plain.png"))
        _, body = await self.post("trash", {"paths": ["plain.png"]})
        self.assertEqual((body["results"][0]["root"], body["results"][0]["status"]), ("output", "moved"))

    async def test_dry_run_moves_nothing(self):
        src = os.path.join(self.fp.out, "keep.png")
        _write(src)
        _, body = await self.post("trash", {"items": ["keep.png", "nope.png"], "dry_run": True})
        self.assertEqual([r["status"] for r in body["results"]], ["would_move", "missing"])
        self.assertTrue(os.path.exists(src))
        self.assertFalse(os.path.exists(os.path.join(self.fp.out, mr.TRASH_DIR)))
        self.assertIsNone(body["stamp"])

    async def test_restore_never_overwrites(self):
        src = os.path.join(self.fp.out, "dup.png")
        _write(src, b"first")
        _, body = await self.post("trash", {"items": ["dup.png"]})
        trash_id = body["results"][0]["trash_id"]
        _write(src, b"second")
        _, body = await self.post("restore", {"items": [trash_id]})
        self.assertEqual((body["results"][0]["status"], body["results"][0]["code"]), ("refused", "exists"))
        with open(src, "rb") as fh:
            self.assertEqual(fh.read(), b"second")

    async def test_per_file_results(self):
        _write(os.path.join(self.fp.out, "ok.png"))
        _, body = await self.post("trash", {"items": ["ok.png", "missing.png", "../outside/secret.png"]})
        self.assertEqual([r["status"] for r in body["results"]], ["moved", "missing", "refused"])
        self.assertEqual(body["counts"], {"moved": 1, "missing": 1, "refused": 1})


class Containment(_RouteCase):
    async def refused(self, path, code, root="output"):
        _, body = await self.post("trash", {"items": [{"root": root, "path": path}]})
        result = body["results"][0]
        self.assertEqual((result["status"], result["code"]), ("refused", code), result)
        self.assert_secret_intact()

    async def test_traversal(self):
        await self.refused("../outside/secret.png", "traversal")
        await self.refused("sub/../../outside/secret.png", "traversal")
        await self.refused("./a.png", "traversal")
        await self.refused("a//b.png", "traversal")

    async def test_absolute_and_drive_paths(self):
        await self.refused(self.secret, "absolute_path")
        await self.refused("C:/Windows/x.png", "absolute_path")
        await self.refused("sub\\..\\..\\outside\\secret.png", "bad_path")
        await self.refused("a\x00.png", "bad_path")

    async def test_unknown_root(self):
        await self.refused("x.png", "bad_root", root="models")

    async def test_symlinked_file_is_refused(self):
        os.symlink(self.secret, os.path.join(self.fp.out, "link.png"))
        await self.refused("link.png", "symlink")
        self.assertTrue(os.path.islink(os.path.join(self.fp.out, "link.png")))

    async def test_symlinked_parent_escape_is_refused(self):
        os.symlink(self.outside, os.path.join(self.fp.out, "linkdir"))
        await self.refused("linkdir/secret.png", "outside_root")

    async def test_symlinked_trash_dir_is_refused(self):
        _write(os.path.join(self.fp.out, "a.png"))
        os.symlink(self.outside, os.path.join(self.fp.out, mr.TRASH_DIR))
        await self.refused("a.png", "trash_unsafe")
        self.assertTrue(os.path.exists(os.path.join(self.fp.out, "a.png")))

    async def test_cannot_trash_the_trash(self):
        _write(os.path.join(self.fp.out, mr.TRASH_DIR, "20260101-000000-abcdef", "x.png"))
        await self.refused(mr.TRASH_DIR + "/20260101-000000-abcdef/x.png", "in_trash")

    async def test_restore_through_a_symlinked_parent_is_refused(self):
        _write(os.path.join(self.fp.out, "sub", "r.png"))
        _, body = await self.post("trash", {"items": ["sub/r.png"]})
        trash_id = body["results"][0]["trash_id"]
        # The original folder is now a symlink that leads out.
        os.rmdir(os.path.join(self.fp.out, "sub"))
        os.symlink(self.outside, os.path.join(self.fp.out, "sub"))
        _, body = await self.post("restore", {"items": [trash_id]})
        self.assertEqual((body["results"][0]["status"], body["results"][0]["code"]), ("refused", "outside_root"))
        self.assert_secret_intact()

    async def test_restore_rejects_forged_stamps_and_paths(self):
        for bad in (
            "output:../../outside/secret.png",
            "output:20260101-000000-abcdef/../../../outside/secret.png",
            {"root": "output", "stamp": "..", "path": "secret.png"},
        ):
            _, body = await self.post("restore", {"items": [bad]})
            self.assertEqual(body["results"][0]["status"], "refused", body)
        self.assert_secret_intact()


class Gates(_RouteCase):
    async def test_cross_origin_is_refused_on_every_route(self):
        resp = await self.client.get("/comfyui_mcp_panel/media/list", headers=EVIL)
        self.assertEqual(resp.status, 403)
        for route in ("trash", "restore", "empty-trash"):
            resp, body = await self.post(route, {"items": ["a.png"]}, headers=EVIL)
            self.assertEqual((resp.status, body["code"]), (403, "cross_origin"), route)

    async def test_json_content_type_is_required(self):
        _write(os.path.join(self.fp.out, "a.png"))
        resp = await self.client.post(
            "/comfyui_mcp_panel/media/trash", data=json.dumps({"items": ["a.png"]}),
            headers={"Content-Type": "text/plain"},
        )
        self.assertEqual(resp.status, 415)
        self.assertTrue(os.path.exists(os.path.join(self.fp.out, "a.png")))

    async def test_batch_cap(self):
        resp, body = await self.post("trash", {"items": ["a.png"] * (mr._MAX_BATCH + 1)})
        self.assertEqual((resp.status, body["code"]), (413, "too_many"))
        resp, body = await self.post("trash", {"items": []})
        self.assertEqual(resp.status, 400)

    async def test_empty_trash_is_browser_only_and_the_only_delete(self):
        _write(os.path.join(self.fp.out, "a.png"))
        _write(os.path.join(self.fp.out, "b.png"))
        _, body = await self.post("trash", {"items": ["a.png", "b.png"]})
        ids = [r["trash_id"] for r in body["results"]]
        # No Origin: the agent's HTTP client. Refused, nothing deleted.
        resp, body = await self.post("empty-trash", {})
        self.assertEqual((resp.status, body["code"]), (403, "ui_only"))
        self.assertEqual(len((await self.listing(dir="trash"))["items"]), 2)
        # The page itself: delete one, then everything.
        resp, body = await self.post("empty-trash", {"items": [ids[0]]}, headers=SAME_ORIGIN)
        self.assertEqual(body["counts"], {"deleted": 1})
        resp, body = await self.post("empty-trash", {}, headers=SAME_ORIGIN)
        self.assertEqual(body["counts"], {"deleted": 1})
        self.assertEqual((await self.listing(dir="trash"))["items"], [])
        self.assertEqual(os.listdir(os.path.join(self.fp.out, mr.TRASH_DIR)), [])

    def assert_names_the_setting(self, resp, body):
        self.assertEqual((resp.status, body["ok"], body["code"]), (403, False, "opt_in_required"))
        for words in (mr._OPT_IN_ENV + "=1", "restart ComfyUI", "pod's environment variables", "Docker"):
            self.assertIn(words, body["error"])

    async def test_an_agent_on_another_computer_needs_the_owners_setting(self):
        path = os.path.join(self.fp.out, "a.png")
        _write(path)
        self.local = False
        for value in (None, "0", "no"):
            with mock.patch.dict(os.environ, {} if value is None else {mr._OPT_IN_ENV: value}):
                for body in ({"items": ["a.png"]}, {"items": ["a.png"], "dry_run": True}):
                    resp, reply = await self.post("trash", body)
                    self.assert_names_the_setting(resp, reply)
                    self.assertIn("Tell the user", reply["error"])
        self.assertTrue(os.path.exists(path))
        # The page works from there, both ways.
        _, body = await self.post("trash", {"items": ["a.png"]}, headers=SAME_ORIGIN)
        trashed = [body["results"][0]["trash_id"]]
        self.assert_names_the_setting(*await self.post("restore", {"items": trashed}))
        _, body = await self.post("restore", {"items": trashed}, headers=SAME_ORIGIN)
        self.assertEqual(body["counts"], {"restored": 1})
        with mock.patch.dict(os.environ, {mr._OPT_IN_ENV: "1"}):
            _, body = await self.post("trash", {"items": ["a.png"]})
            self.assertEqual(body["counts"], {"moved": 1})
            _, body = await self.post("restore", {"items": [body["results"][0]["trash_id"]]})
            self.assertEqual(body["counts"], {"restored": 1})

    async def test_emptying_from_another_computer_needs_the_owners_setting(self):
        _write(os.path.join(self.fp.out, "a.png"))
        await self.post("trash", {"items": ["a.png"]})
        self.local = False
        resp, body = await self.post("empty-trash", {}, headers=SAME_ORIGIN)
        self.assert_names_the_setting(resp, body)
        self.assertNotIn("Tell the user", body["error"])
        self.assertEqual(len((await self.listing(dir="trash"))["items"]), 1)
        with mock.patch.dict(os.environ, {mr._OPT_IN_ENV: "1"}):
            # The setting never opens it to a program.
            resp, body = await self.post("empty-trash", {})
            self.assertEqual((resp.status, body["code"]), (403, "ui_only"))
            _, body = await self.post("empty-trash", {}, headers=SAME_ORIGIN)
            self.assertEqual(body["counts"], {"deleted": 1})


class AssetsCleanup(unittest.TestCase):
    def test_disabled_without_the_assets_flag(self):
        with mock.patch.object(mr, "_assets_enabled", lambda: False):
            self.assertEqual(mr._forget_assets(["/x/a.png"]), {"status": "disabled"})

    def test_unavailable_when_the_internals_are_missing(self):
        with mock.patch.object(mr, "_assets_enabled", lambda: True):
            self.assertEqual(mr._forget_assets(["/x/a.png"]), {"status": "unavailable"})


if __name__ == "__main__":
    unittest.main()
