// Media Manager — the pure half: filtering, date presets, selection, sizes.
//
// No DOM here, so browser_tests/unit/media-select.test.mjs can drive every rule
// directly. The server applies the SAME filter semantics in py/media_routes.py
// (`filter_items`) for the agent's listing; keep the two in step.
//
// An item is what GET /comfyui_mcp_panel/media/list returns:
//   { id, root, path, name, subfolder, size, mtime, kind,
//     stamp?, trashed_at?, view_subfolder? }      (the last three: trash only)

export const KINDS = Object.freeze(["all", "image", "video", "other"]);
export const DATE_PRESETS = Object.freeze(["all", "hour", "today", "custom"]);

/** The time an item sorts and filters by: when it was trashed, else modified. */
export function itemTime(item) {
  return Number(item?.trashed_at || item?.mtime || 0);
}

/** Midnight (local time) of the day `ms` falls in, in epoch seconds. */
function localDayStart(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime() / 1000;
}

/** Parse a `YYYY-MM-DD` date input value as a LOCAL day, in epoch ms, or null. */
function parseDay(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ""));
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(d.getTime()) ? null : d.getTime();
}

/**
 * `{ since, until }` in epoch seconds for a date preset. Absent bounds are
 * omitted. `custom.from` / `custom.to` are `YYYY-MM-DD` values; `to` is
 * inclusive of its whole day.
 */
export function dateRange(preset, now = Date.now(), custom = {}) {
  if (preset === "hour") return { since: now / 1000 - 3600 };
  if (preset === "today") return { since: localDayStart(now) };
  if (preset === "custom") {
    const out = {};
    const from = parseDay(custom.from);
    const to = parseDay(custom.to);
    if (from != null) out.since = from / 1000;
    if (to != null) out.until = to / 1000 + 86400 - 0.001;
    return out;
  }
  return {};
}

/**
 * The shown items, newest first. `subfolder`: `"*"`/null = every folder, `""` =
 * the top level only, else that folder and everything below it.
 */
export function filterItems(items, { q = "", subfolder = "*", kind = "all", since, until } = {}) {
  const needle = String(q || "").trim().toLowerCase();
  const out = [];
  for (const it of items || []) {
    if (needle && !String(it.path).toLowerCase().includes(needle)) continue;
    if (subfolder != null && subfolder !== "*") {
      const sub = it.subfolder || "";
      if (sub !== subfolder && !sub.startsWith(subfolder + "/")) continue;
    }
    if (kind && kind !== "all" && it.kind !== kind) continue;
    const when = itemTime(it);
    if (since != null && when < since) continue;
    if (until != null && when > until) continue;
    out.push(it);
  }
  out.sort((a, b) => itemTime(b) - itemTime(a));
  return out;
}

/** Sorted distinct subfolders, top level (`""`) first. */
export function subfoldersOf(items) {
  return [...new Set((items || []).map((i) => i.subfolder || ""))].sort();
}

// ── selection ────────────────────────────────────────────────────────────────
// `{ keys: Set<id>, anchor: id|null }`. The anchor is where a shift-click range
// starts: the last plain or ctrl/cmd click, as in every file manager.

export function createSelection() {
  return { keys: new Set(), anchor: null };
}

/**
 * Apply one click to `sel` (mutated and returned). `order` is the list of ids
 * as SHOWN, so a range follows what the user sees, not the server's order.
 *   plain click      → only this item
 *   ctrl/cmd click   → toggle this item
 *   shift click      → the range anchor..item replaces the selection
 *   ctrl+shift click → the range is ADDED to the selection
 */
export function clickSelect(sel, order, key, { shift = false, toggle = false } = {}) {
  const at = order.indexOf(key);
  if (at < 0) return sel;
  const from = sel.anchor == null ? -1 : order.indexOf(sel.anchor);
  if (shift && from >= 0) {
    const [lo, hi] = from <= at ? [from, at] : [at, from];
    if (!toggle) sel.keys.clear();
    for (let i = lo; i <= hi; i++) sel.keys.add(order[i]);
    return sel;
  }
  if (toggle) {
    if (sel.keys.has(key)) sel.keys.delete(key);
    else sel.keys.add(key);
  } else {
    sel.keys.clear();
    sel.keys.add(key);
  }
  sel.anchor = key;
  return sel;
}

/** Add every SHOWN item (filters respected) to the selection. */
export function selectAll(sel, order) {
  for (const k of order) sel.keys.add(k);
  return sel;
}

export function clearSelection(sel) {
  sel.keys.clear();
  sel.anchor = null;
  return sel;
}

/** Drop selected ids that no longer exist (after a move or a reload). */
export function pruneSelection(sel, liveIds) {
  const live = liveIds instanceof Set ? liveIds : new Set(liveIds);
  for (const k of [...sel.keys]) if (!live.has(k)) sel.keys.delete(k);
  if (sel.anchor != null && !live.has(sel.anchor)) sel.anchor = null;
  return sel;
}

/** `{ n, bytes }` for the selection. */
export function summarizeSelection(sel, byId) {
  let bytes = 0;
  let n = 0;
  for (const k of sel.keys) {
    const it = byId.get(k);
    if (!it) continue;
    n += 1;
    bytes += Number(it.size) || 0;
  }
  return { n, bytes };
}

/** The selected items in SHOWN order (what a delete or restore sends). */
export function selectedItems(sel, shown) {
  return shown.filter((it) => sel.keys.has(it.id));
}

export function formatBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let x = v / 1024;
  let u = 0;
  while (x >= 1024 && u < units.length - 1) {
    x /= 1024;
    u += 1;
  }
  return `${x >= 100 ? x.toFixed(0) : x.toFixed(1)} ${units[u]}`;
}

/** `/view` query parameters for an item (trash items live under .cmcp-trash). */
export function viewParams(item) {
  return {
    filename: item.name,
    subfolder: item.view_subfolder != null ? item.view_subfolder : item.subfolder || "",
    type: item.root || "output",
  };
}

/** Clamp a preview step to the list: no wrap-around past either end. */
export function stepIndex(length, index, delta) {
  if (!length) return -1;
  return Math.max(0, Math.min(length - 1, index + delta));
}

/** Split `list` into arrays of at most `size` (the server caps a batch). */
export function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}
