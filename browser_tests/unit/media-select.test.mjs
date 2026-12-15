// Media Manager — selection and filter rules (web/js/lib/media-select.js).
//
// The grid's click semantics are the whole UX of a bulk delete: a shift-click
// that selects the wrong range, or a "select all" that ignores the filters,
// sends files nobody meant to the trash. These pin each rule directly.
import test from "node:test";
import assert from "node:assert/strict";

import {
  chunk,
  clearSelection,
  clickSelect,
  createSelection,
  dateRange,
  filterItems,
  formatBytes,
  pruneSelection,
  selectAll,
  selectedItems,
  stepIndex,
  subfoldersOf,
  summarizeSelection,
  viewParams,
} from "../../web/js/lib/media-select.js";

const NOW = Date.UTC(2026, 11, 14, 18, 0, 0); // ms
const S = NOW / 1000;

function item(path, { mtime = S, size = 100, root = "output", kind } = {}) {
  const sub = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  const name = path.slice(path.lastIndexOf("/") + 1);
  return {
    id: `${root}:${path}`,
    root,
    path,
    name,
    subfolder: sub,
    size,
    mtime,
    kind: kind || (name.endsWith(".mp4") ? "video" : name.endsWith(".png") ? "image" : "other"),
  };
}

const ITEMS = [
  item("a.png", { mtime: S - 10, size: 1000 }),
  item("video/clip.mp4", { mtime: S - 5, size: 5000 }),
  item("video/deep/b.png", { mtime: S - 7200, size: 10 }),
  item("notes.txt", { mtime: S - 86400 * 3, size: 1 }),
  item("videos2/c.png", { mtime: S - 30, size: 2 }),
];

test("filterItems sorts newest first and filters by substring, kind, subfolder", () => {
  assert.deepEqual(filterItems(ITEMS).map((i) => i.path), [
    "video/clip.mp4", "a.png", "videos2/c.png", "video/deep/b.png", "notes.txt",
  ]);
  assert.deepEqual(filterItems(ITEMS, { q: "CLIP" }).map((i) => i.path), ["video/clip.mp4"]);
  assert.deepEqual(filterItems(ITEMS, { kind: "image" }).map((i) => i.path), ["a.png", "videos2/c.png", "video/deep/b.png"]);
  assert.deepEqual(filterItems(ITEMS, { kind: "other" }).map((i) => i.path), ["notes.txt"]);
  // A folder includes its descendants but NOT a sibling that merely shares the prefix.
  assert.deepEqual(filterItems(ITEMS, { subfolder: "video" }).map((i) => i.path), ["video/clip.mp4", "video/deep/b.png"]);
  assert.deepEqual(filterItems(ITEMS, { subfolder: "" }).map((i) => i.path), ["a.png", "notes.txt"]);
  assert.equal(filterItems(ITEMS, { subfolder: "*" }).length, ITEMS.length);
});

test("trash items sort and filter by when they were trashed", () => {
  const t = [
    { ...item("x.png", { mtime: S - 999 }), trashed_at: S - 1 },
    { ...item("y.png", { mtime: S - 1 }), trashed_at: S - 500 },
  ];
  assert.deepEqual(filterItems(t).map((i) => i.path), ["x.png", "y.png"]);
  assert.deepEqual(filterItems(t, { since: S - 100 }).map((i) => i.path), ["x.png"]);
});

test("date presets", () => {
  assert.deepEqual(dateRange("all", NOW), {});
  assert.equal(dateRange("hour", NOW).since, S - 3600);
  const today = dateRange("today", NOW).since;
  const midnight = new Date(NOW);
  midnight.setHours(0, 0, 0, 0);
  assert.equal(today, midnight.getTime() / 1000);
  assert.deepEqual(
    filterItems(ITEMS, dateRange("hour", NOW)).map((i) => i.path),
    ["video/clip.mp4", "a.png", "videos2/c.png"],
  );
  const custom = dateRange("custom", NOW, { from: "2026-12-10", to: "2026-12-11" });
  assert.equal(custom.since, new Date(2026, 11, 10).getTime() / 1000);
  // `to` covers its whole (local) day.
  assert.ok(custom.until > new Date(2026, 11, 11, 23, 59, 59).getTime() / 1000);
  assert.ok(custom.until < new Date(2026, 11, 12).getTime() / 1000);
  assert.deepEqual(dateRange("custom", NOW, { from: "garbage" }), {});
});

test("plain click selects one item and sets the anchor", () => {
  const order = ["a", "b", "c", "d", "e"];
  const sel = createSelection();
  clickSelect(sel, order, "b");
  clickSelect(sel, order, "d");
  assert.deepEqual([...sel.keys], ["d"]);
  assert.equal(sel.anchor, "d");
});

test("ctrl/cmd click toggles without touching the rest", () => {
  const order = ["a", "b", "c"];
  const sel = createSelection();
  clickSelect(sel, order, "a");
  clickSelect(sel, order, "c", { toggle: true });
  assert.deepEqual([...sel.keys].sort(), ["a", "c"]);
  clickSelect(sel, order, "a", { toggle: true });
  assert.deepEqual([...sel.keys], ["c"]);
  assert.equal(sel.anchor, "a");
});

test("shift click selects the SHOWN range from the anchor, in either direction", () => {
  const order = ["a", "b", "c", "d", "e"];
  const sel = createSelection();
  clickSelect(sel, order, "b");
  clickSelect(sel, order, "d", { shift: true });
  assert.deepEqual([...sel.keys].sort(), ["b", "c", "d"]);
  // The anchor stays put: a second shift-click re-ranges from it.
  clickSelect(sel, order, "a", { shift: true });
  assert.deepEqual([...sel.keys].sort(), ["a", "b"]);
  // ctrl+shift adds a range to what is already selected.
  clickSelect(sel, order, "e", { toggle: true });
  clickSelect(sel, order, "c", { shift: true, toggle: true });
  assert.deepEqual([...sel.keys].sort(), ["a", "b", "c", "d", "e"]);
});

test("shift click with no anchor behaves like a plain click", () => {
  const sel = createSelection();
  clickSelect(sel, ["a", "b"], "b", { shift: true });
  assert.deepEqual([...sel.keys], ["b"]);
  assert.equal(sel.anchor, "b");
});

test("a range follows the filtered order, not the full list", () => {
  const shown = filterItems(ITEMS, { kind: "image" }).map((i) => i.id);
  const sel = createSelection();
  clickSelect(sel, shown, shown[0]);
  clickSelect(sel, shown, shown[2], { shift: true });
  assert.ok(!sel.keys.has("output:video/clip.mp4"), "a filtered-out video must not join the range");
  assert.equal(sel.keys.size, 3);
});

test("select all shown respects the filters; clear empties; prune drops vanished ids", () => {
  const sel = createSelection();
  const shown = filterItems(ITEMS, { q: "png" });
  selectAll(sel, shown.map((i) => i.id));
  assert.equal(sel.keys.size, 3);
  const byId = new Map(ITEMS.map((i) => [i.id, i]));
  assert.deepEqual(summarizeSelection(sel, byId), { n: 3, bytes: 1012 });
  assert.deepEqual(selectedItems(sel, filterItems(ITEMS)).map((i) => i.path), ["a.png", "videos2/c.png", "video/deep/b.png"]);
  sel.anchor = "output:a.png";
  pruneSelection(sel, ["output:videos2/c.png"]);
  assert.deepEqual([...sel.keys], ["output:videos2/c.png"]);
  assert.equal(sel.anchor, null);
  clearSelection(sel);
  assert.equal(sel.keys.size, 0);
});

test("helpers", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(5 * 1024 * 1024 * 1024), "5.0 GB");
  assert.deepEqual(subfoldersOf(ITEMS), ["", "video", "video/deep", "videos2"]);
  assert.deepEqual(viewParams(ITEMS[1]), { filename: "clip.mp4", subfolder: "video", type: "output" });
  assert.deepEqual(
    viewParams({ ...ITEMS[0], view_subfolder: ".cmcp-trash/20261214-180000-abcdef" }),
    { filename: "a.png", subfolder: ".cmcp-trash/20261214-180000-abcdef", type: "output" },
  );
  assert.equal(stepIndex(3, 0, -1), 0);
  assert.equal(stepIndex(3, 2, 1), 2);
  assert.equal(stepIndex(3, 1, 1), 2);
  assert.equal(stepIndex(0, 0, 1), -1);
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
});
