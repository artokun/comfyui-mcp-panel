"""Read the INSTALLED pack's own version from its pyproject.toml.

Backs ``GET /comfyui_mcp_panel/version`` (#584/#611): the panel JS compares its
running ``PANEL_VERSION`` against this on-disk value to detect that the browser
is still running a CACHED older bundle after a pack update (ComfyUI serves the
extension web dir with plain aiohttp static semantics, so heuristic freshness
lets a stale module graph survive restarts and plain reloads). The comparison
only works if this value is read from disk at request time — never cached at
import — so an updated pack reports its NEW version without waiting for a
Python-level reload of this module.

Read-only: this module never writes pyproject.toml (a version change publishes
to the Comfy Registry), and any unreadable/malformed file yields None rather
than raising — the route then reports ``{"version": None}`` and the panel
treats the probe as UNKNOWN (no self-heal reload), never as "mismatch".
"""

import os
import re
import stat

_VERSION_LINE_RE = re.compile(r'^version\s*=\s*"([^"]+)"\s*(?:#.*)?$')


def _version_from_project_section(text):
    """The ``version`` string from the ``[project]`` table only, or None.

    Used on Pythons WITHOUT tomllib. Section-aware (codex gate round 5): a
    bare top-level ``version`` line, a ``version`` under any OTHER table, or a
    schema-invalid ``project = "..."`` assignment all yield None rather than a
    scraped guess — a malformed probe must be UNKNOWN, never a false stale
    verdict.
    """
    in_project = False
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("["):
            in_project = stripped == "[project]"
            continue
        if in_project:
            match = _VERSION_LINE_RE.match(stripped)
            if match:
                return match.group(1)
    return None


def read_pack_version(pyproject_path):
    """Return the ``[project] version`` string from pyproject_path, or None.

    Uses tomllib when available (Python 3.11+); falls back to a line regex ONLY
    when tomllib is absent (older Python), so a MALFORMED pyproject on a modern
    Python yields None — a corrupt file must report "unknown" (the panel then
    never reloads), never a version scraped out of unparseable content (codex
    gate round 2). None on any failure — a missing/unparseable version must
    never break the route.
    """
    try:
        with open(pyproject_path, "rb") as fh:
            raw = fh.read()
    except OSError:
        return None
    try:
        # Strict on purpose (codex gate round 3): a corrupt byte decoded with
        # "replace" could let tomllib parse a damaged file and report a version
        # from it — a malformed file must be UNKNOWN (no reload), never a guess.
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        return None
    try:
        import tomllib  # Python 3.11+
    except ImportError:
        tomllib = None
    if tomllib is not None:
        try:
            data = tomllib.loads(text)
        except Exception:
            return None  # present but unparseable — unknown, never guess
        project = data.get("project")
        if not isinstance(project, dict):
            return None  # schema-invalid (e.g. project = "x") — unknown, never raise
        version = project.get("version")
        return version if isinstance(version, str) and version else None
    match = _version_from_project_section(text)
    return match


def installed_pack_version():
    """Version of the pack this module ships in (pyproject.toml at pack root)."""
    pack_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    return read_pack_version(os.path.join(pack_root, "pyproject.toml"))


# A Windows junction, in ``os.lstat(...).st_reparse_tag``. The general reparse point flag
# is not enough: a OneDrive folder has it too and is no link.
_JUNCTION_TAG = 0xA0000003


def _is_link(path):
    """Whether this entry itself is a symbolic link or a Windows junction."""
    entry = os.lstat(path)
    return stat.S_ISLNK(entry.st_mode) or getattr(entry, "st_reparse_tag", 0) == _JUNCTION_TAG


def _same_entry(one, two):
    """Whether two ``stat`` results are the same file, or an error if the disk can't tell."""
    if not (one.st_ino and two.st_ino):
        raise OSError("this file system has no file numbers")
    return os.path.samestat(one, two)


def _same_folder(path, own):
    try:
        found = os.stat(path)
    except FileNotFoundError:
        return False  # a dead link
    mine = os.stat(own)
    if found.st_ino and mine.st_ino:
        return os.path.samestat(found, mine)
    if not (_is_link(path) or _is_link(own)):
        return False
    return os.path.normcase(os.path.realpath(path)) == os.path.normcase(os.path.realpath(own))


def _leads_through(link, other):
    """Whether ``link`` reaches its folder by way of the entry ``other``."""
    behind = os.lstat(other)
    for _ in range(40):
        target = os.path.join(os.path.dirname(link), os.readlink(link)).rstrip("\\/")
        if os.path.basename(target) in ("", ".", ".."):
            raise OSError("not the name of an entry")
        if _same_entry(os.lstat(target), behind):
            return True
        if not _is_link(target):
            return False
        link = target
    raise OSError("too many links")


def linked_copies(pack_root=None):
    """The entries beside this pack that are the same folder as this pack, names only:
    ``{link: folder behind it}``, or ``{entry: None}`` where it isn't certain which one is
    the link. Empty when there is nothing of the kind.

    ComfyUI loads such a pack twice. The panel then asks for the link to be renamed,
    because renaming the folder behind it would leave a dead link and no panel. Never raises.
    """
    own = pack_root or os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    parent, own_name = os.path.split(own)
    unknown = {own_name: None}
    try:
        copies = {}
        for name in os.listdir(parent):
            path = os.path.join(parent, name)
            try:
                if name == own_name or _same_folder(path, own):
                    copies[name] = path
            except (OSError, ValueError):
                unknown[name] = None
        unsure = {name: None for name in unknown if name != own_name}
        if len(copies) < 2:
            return unsure
        unknown.update(dict.fromkeys(copies))
        folders = [name for name, path in copies.items() if not _is_link(path)]
        if len(folders) == 1:
            return {**unsure, **{name: folders[0] for name in copies if name != folders[0]}}
        if folders:
            return unknown
        # All are links to a folder elsewhere. One matters only if another leads through it.
        found = {}
        for name, path in copies.items():
            for other, other_path in copies.items():
                if other != name and _leads_through(path, other_path):
                    found[name] = other
                    break
        return {**unsure, **found}
    except Exception:
        return unknown
