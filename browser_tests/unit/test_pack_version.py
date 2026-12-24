"""Unit tests for py/pack_version.py (#584/#611).

The /comfyui_mcp_panel/version route answers with the INSTALLED pack's version,
read from pyproject.toml at request time, so a browser tab running a cached
stale bundle can prove it and self-heal. An unreadable/malformed file must
yield None (the panel treats the probe as UNKNOWN and never reloads on it).

Dev-only. Run from the repo root:

    python -m unittest browser_tests.unit.test_pack_version
"""

import os
import stat
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "py"))

import pack_version as pv  # noqa: E402


class ReadPackVersion(unittest.TestCase):
    def _write(self, text):
        fd, path = tempfile.mkstemp(suffix=".toml")
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
        self.addCleanup(os.unlink, path)
        return path

    def test_reads_project_version(self):
        path = self._write('[project]\nname = "comfyui-mcp-panel"\nversion = "0.11.39"\n')
        self.assertEqual(pv.read_pack_version(path), "0.11.39")

    def test_missing_file_is_none_not_raise(self):
        self.assertIsNone(pv.read_pack_version(os.path.join(tempfile.gettempdir(), "no-such-pyproject.toml")))

    def test_malformed_or_versionless_is_none(self):
        self.assertIsNone(pv.read_pack_version(self._write("not toml at all = = =\n")))
        self.assertIsNone(pv.read_pack_version(self._write('[project]\nname = "x"\n')))
        self.assertIsNone(pv.read_pack_version(self._write("")))

    def test_malformed_toml_with_a_version_line_is_none_not_scraped(self):
        # codex gate round 2: a CORRUPT pyproject that happens to contain a
        # version-looking line must report UNKNOWN (no reload), not a version
        # scraped out of unparseable content — the regex fallback exists only
        # for Pythons WITHOUT tomllib.
        try:
            import tomllib  # noqa: F401
        except ImportError:
            self.skipTest("on Python < 3.11 the line-regex fallback is the intended behavior")
        path = self._write('[project\nversion = "9.9.9"\n')
        self.assertIsNone(pv.read_pack_version(path))

    def test_invalid_utf8_is_none(self):
        # codex gate round 3: non-UTF-8 bytes must not be "repaired" into a
        # parseable file — a corrupt pyproject is UNKNOWN.
        fd, path = tempfile.mkstemp(suffix=".toml")
        with os.fdopen(fd, "wb") as fh:
            fh.write(b'[project]\nversion = "1.2.3"\n# comment \xff\xfe\n')
        self.addCleanup(os.unlink, path)
        self.assertIsNone(pv.read_pack_version(path))

    def test_schema_invalid_project_field_is_none_not_raise(self):
        # codex gate round 4: valid TOML whose [project] is not a table must
        # yield None per the function contract, never AttributeError.
        self.assertIsNone(pv.read_pack_version(self._write('project = "not-a-table"\n')))

    def test_regex_fallback_when_tomllib_unavailable(self):
        # Older Pythons have no tomllib; the section-aware line fallback must
        # still resolve the [project] version this repo ships.
        path = self._write('[project]\nversion = "1.2.3"\n')
        saved = sys.modules.get("tomllib")
        sys.modules["tomllib"] = None  # importing a None entry raises ImportError
        try:
            self.assertEqual(pv.read_pack_version(path), "1.2.3")
            # …but must NOT scrape a version from outside [project] or from a
            # schema-invalid project field (codex gate round 5).
            self.assertIsNone(pv.read_pack_version(self._write('version = "9.9.9"\n')))
            self.assertIsNone(
                pv.read_pack_version(self._write('[tool.x]\nversion = "9.9.9"\n'))
            )
            self.assertIsNone(
                pv.read_pack_version(self._write('project = "not-a-table"\nversion = "9.9.9"\n'))
            )
        finally:
            if saved is None:
                sys.modules.pop("tomllib", None)
            else:
                sys.modules["tomllib"] = saved

    def test_installed_pack_version_matches_repo_pyproject(self):
        # The pack root's own pyproject.toml resolves, and to a non-empty string.
        version = pv.installed_pack_version()
        self.assertIsInstance(version, str)
        self.assertTrue(version.strip())


@unittest.skipIf(os.name == "nt", "making symbolic links needs a privilege on Windows")
class PanelLinks(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.nodes = os.path.join(folder.name, "custom_nodes")
        for path in ("custom_nodes/real", "custom_nodes/other-pack", "outside"):
            os.makedirs(os.path.join(folder.name, path))

    def link(self, name, target):
        os.symlink(target, os.path.join(self.nodes, name))

    def links(self, own):
        return pv.linked_copies(os.path.join(self.nodes, own))

    def test_no_link(self):
        self.assertEqual(self.links("real"), {})

    def test_a_link_to_the_folder_beside_it_from_either_side(self):
        self.link("absolute", os.path.join(self.nodes, "real"))
        self.link("relative", "real/")
        for own in ("real", "absolute", "relative"):
            self.assertEqual(self.links(own), {"absolute": "real", "relative": "real"})

    def test_links_to_other_packs_or_to_a_checkout_elsewhere_are_not_named(self):
        self.link("to-other", "other-pack")
        self.link("checkout", os.path.join("..", "outside"))
        self.link("dead", "gone")
        self.assertEqual(self.links("real"), {})
        self.assertEqual(self.links("checkout"), {})

    def test_a_link_to_a_link(self):
        self.link("first", os.path.join("..", "outside"))
        self.link("second", "first/")
        self.link("third", os.path.join("..", "outside"))
        for own in ("first", "second", "third"):
            self.assertEqual(self.links(own), {"second": "first"})

    def test_a_link_to_a_link_to_the_folder_beside_it(self):
        self.link("first", "real")
        self.link("second", "first")
        self.assertEqual(self.links("real"), {"first": "real", "second": "real"})

    def test_a_junction_is_known_by_its_tag_and_its_target_is_never_read(self):
        """What Python sees on Windows: no symbolic link, but a folder with this tag."""
        self.link("junction", "real")
        lstat = os.lstat

        def as_on_windows(path, *args, **options):
            entry = lstat(path, *args, **options)
            if not stat.S_ISLNK(entry.st_mode):
                return entry
            return types.SimpleNamespace(st_mode=stat.S_IFDIR, st_reparse_tag=0xA0000003,
                                         st_ino=entry.st_ino, st_dev=entry.st_dev)

        with patch("os.lstat", as_on_windows), patch("os.readlink", side_effect=AssertionError):
            for own in ("real", "junction"):
                self.assertEqual(self.links(own), {"junction": "real"})

    def test_unknown_when_neither_is_seen_as_a_link(self):
        self.link("alias", "real")
        with patch.object(pv, "_is_link", return_value=False):
            self.assertEqual(self.links("real"), {"real": None, "alias": None})

    def test_a_disk_without_file_numbers(self):
        self.link("alias", "real")
        real_stat = os.stat

        def no_numbers(path, *args, **options):
            entry = real_stat(path, *args, **options)
            return types.SimpleNamespace(st_mode=entry.st_mode, st_ino=0, st_dev=entry.st_dev)

        with patch("os.stat", no_numbers):
            self.assertEqual(self.links("real"), {"alias": "real"})

    def test_every_error_is_caught_and_never_names_a_folder_to_rename(self):
        self.link("alias", "real")
        for call in ("os.stat", "os.lstat", "os.listdir"):
            for error in (PermissionError(13, "no"), OSError(1920, "no"), ValueError("no"), RuntimeError("no")):
                with self.subTest(call=call, error=error), patch(call, side_effect=error):
                    self.assertEqual(set(self.links("real").values()), {None})
        self.link("first", os.path.join("..", "outside"))
        self.link("second", "first")
        with patch("os.readlink", side_effect=OSError(1, "no")):
            self.assertEqual(self.links("second"), {"first": None, "second": None})

    def test_custom_nodes_is_a_link_itself(self):
        self.link("alias", os.path.join(self.nodes, "real"))
        linked = self.nodes + "-link"
        os.symlink(self.nodes, linked)
        self.assertEqual(pv.linked_copies(os.path.join(linked, "alias")), {"alias": "real"})



@unittest.skipUnless(os.name == "nt", "junctions exist on Windows only")
class Junctions(unittest.TestCase):
    """Real ones, which need no privilege."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.nodes = os.path.join(folder.name, "custom_nodes")
        self.outside = os.path.join(folder.name, "outside")
        self.real = os.path.join(self.nodes, "real")
        for path in (self.real, os.path.join(self.nodes, "other-pack"), self.outside):
            os.makedirs(path)

    def junction(self, name, target):
        path = os.path.join(self.nodes, name)
        import _winapi

        _winapi.CreateJunction(target, path)
        self.addCleanup(os.rmdir, path)  # removes the junction only, before the folders go

    def links(self, own):
        return pv.linked_copies(os.path.join(self.nodes, own))

    def test_a_junction_to_the_folder_beside_it_from_either_side(self):
        self.junction("junction", self.real)
        for own in ("real", "junction"):
            self.assertEqual(self.links(own), {"junction": "real"})

    def test_junctions_to_other_places_are_not_named(self):
        self.junction("to-other", os.path.join(self.nodes, "other-pack"))
        self.junction("checkout", self.outside)
        self.junction("checkout-too", self.outside)
        self.assertEqual(self.links("real"), {})
        self.assertEqual(self.links("checkout"), {})

    def test_a_junction_to_a_junction(self):
        self.junction("first", self.outside)
        self.junction("second", os.path.join(self.nodes, "first"))
        for own in ("first", "second"):
            self.assertEqual(self.links(own), {"second": "first"})


if __name__ == "__main__":
    unittest.main()
