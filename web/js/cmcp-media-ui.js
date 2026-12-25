// Media Manager — a side-panel tab for browsing ComfyUI's output/ and input/
// folders and clearing out bad renders in bulk.
//
// ComfyUI core has no route that removes an output file, so this talks to the
// pack's own /comfyui_mcp_panel/media/* routes (py/media_routes.py). "Delete"
// never deletes: it MOVES the files to <folder>/.cmcp-trash/<stamp>/, from
// where the Trash tab restores them. "Empty trash" is the only real delete and
// is browser-only on the server side.
//
// The grid is virtualized: only the rows in (and just around) the viewport
// exist in the DOM, so thousands of files scroll as fast as a dozen. The pure
// rules (filters, date presets, selection, sizes) live in lib/media-select.js.
//
// Video tiles show a real frame, and scrub through the clip as the pointer moves
// left to right over them. Both are made in the browser on demand from the file
// ComfyUI already serves — nothing is generated or stored on the server. The
// rules for that (which frame, capture ordering, seek coalescing) live in
// lib/media-video-thumb.js.

import { tr } from "./lib/i18n.js";
import { confirmModal, toast } from "./cmcp-modal.js";
import {
  KINDS,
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
} from "./lib/media-select.js";
import {
  POSTER_CACHE_MAX,
  POSTER_CONCURRENCY,
  POSTER_EDGE,
  SCRUB_INTENT_MS,
  createLru,
  createSeekCoalescer,
  createTaskQueue,
  formatClock,
  posterSize,
  posterTime,
  scrubFraction,
  scrubTime,
  videoDuration,
} from "./lib/media-video-thumb.js";

const ROUTE = "/comfyui_mcp_panel/media";
const MAX_BATCH = 1000;
const PAGE = 5000;
const MAX_ITEMS = 100000;
const TILE = 148;
const GAP = 8;
const CAPTION = 22;
const ROW_H = TILE + CAPTION + GAP;
const OVERSCAN_ROWS = 3;
// A capture that has not produced a frame by now is a file the browser cannot decode
// (or a stalled download): give its slot to the next tile.
const POSTER_TIMEOUT_MS = 15000;

let _cssInjected = false;
function injectCss() {
  if (_cssInjected) return;
  _cssInjected = true;
  const css = `
  .cmcp-cv-overlay:not(.cmcp-docked) .cmcp-modal.cmcp-sidepanel.cmcp-media-modal { width: 96vw; height: 92vh; max-height: 92vh; }
  .cmcp-md-root { display: flex; flex-direction: column; height: 100%; min-height: 0; gap: .45rem; }
  .cmcp-md-bar { display: flex; flex-wrap: wrap; align-items: center; gap: .4rem; }
  .cmcp-md-bar .cmcp-md-grow { flex: 1 1 auto; }
  .cmcp-md-stat { font-size: calc(var(--cmcp-fs, 0.8125rem) * .95); color: var(--p-text-muted-color, #a1a1aa); }
  .cmcp-md-stat b { color: var(--p-text-color, #fafafa); font-weight: 600; }
  .cmcp-md-detail { font-size: calc(var(--cmcp-fs, 0.8125rem) * .92); color: var(--p-text-muted-color, #a1a1aa);
    min-height: 1.2em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .cmcp-md-sel { background: transparent; color: var(--p-text-color, #fafafa); border: 1px solid var(--p-content-border-color, #3f3f46);
    border-radius: 8px; padding: .3rem .4rem; font: inherit; font-size: var(--cmcp-fs, 0.8125rem); min-width: 0; }
  .cmcp-docked .cmcp-md-sel { flex: 1 1 5rem; }
  .cmcp-md-date { background: var(--p-surface-950, #111); color: var(--p-text-color, #fafafa);
    border: 1px solid var(--p-content-border-color, #3f3f46); border-radius: 8px; padding: .25rem .35rem; font: inherit; }
  .cmcp-md-btn { padding: .32rem .6rem; border-radius: 8px; cursor: pointer; font: inherit;
    border: 1px solid var(--p-content-border-color, #3f3f46); background: transparent; color: var(--p-text-color, #fafafa); }
  .cmcp-md-btn:disabled { opacity: .45; cursor: default; }
  .cmcp-md-btn.danger { background: var(--p-red-500, #dc2626); border-color: transparent; color: #fff; }
  .cmcp-md-btn.primary { background: var(--p-primary-color, #3a7bd5); border-color: transparent; color: var(--p-primary-contrast-color, #fff); }
  .cmcp-md-scroll { position: relative; flex: 1 1 auto; min-height: 0; overflow-y: auto; outline: none;
    border: 1px solid var(--p-content-border-color, #3f3f46); border-radius: 8px; }
  .cmcp-md-spacer { position: relative; width: 100%; }
  .cmcp-md-empty { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
    color: var(--p-text-muted-color, #a1a1aa); text-align: center; padding: 1rem; }
  .cmcp-md-tile { position: absolute; width: ${TILE}px; height: ${TILE + CAPTION}px; cursor: pointer; user-select: none;
    border-radius: 8px; overflow: hidden; background: var(--p-surface-900, #18181b);
    border: 2px solid transparent; box-sizing: border-box; }
  .cmcp-md-tile:hover { border-color: var(--p-content-border-color, #52525b); }
  .cmcp-md-tile.selected { border-color: var(--p-primary-color, #3a7bd5);
    box-shadow: 0 0 0 1px var(--p-primary-color, #3a7bd5) inset; }
  .cmcp-md-thumb { position: relative; width: 100%; height: ${TILE - 4}px; display: flex; align-items: center; justify-content: center;
    background: var(--p-surface-950, #0b0b0c); color: var(--p-text-muted-color, #a1a1aa); }
  .cmcp-md-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .cmcp-md-thumb .pi { font-size: 2rem; }
  .cmcp-md-dur, .cmcp-md-scrub-clock { position: absolute; bottom: 5px; font-size: .68rem; line-height: 1.5; padding: 0 .3rem;
    border-radius: 4px; background: rgba(0,0,0,.7); color: #fff; pointer-events: none; font-variant-numeric: tabular-nums; }
  .cmcp-md-dur { right: 4px; }
  .cmcp-md-scrub-clock { left: 4px; }
  .cmcp-md-tile.scrubbing .cmcp-md-dur { display: none; }
  /* The scrub layer never takes pointer events: the tile underneath keeps click,
     double-click and selection exactly as they were. */
  .cmcp-md-scrub { position: absolute; inset: 0; pointer-events: none; }
  .cmcp-md-scrub video { width: 100%; height: 100%; object-fit: cover; display: block; opacity: 0; }
  .cmcp-md-scrub.ready video { opacity: 1; }
  .cmcp-md-scrub-bar { position: absolute; left: 0; right: 0; bottom: 0; height: 3px; background: rgba(255,255,255,.28); }
  .cmcp-md-scrub-fill { height: 100%; width: 0; background: var(--p-primary-color, #3a7bd5); }
  .cmcp-md-cap { font-size: calc(var(--cmcp-fs, 0.8125rem) * .85); padding: 0 .3rem; line-height: ${CAPTION - 2}px;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--p-text-color, #fafafa); }
  .cmcp-md-check { position: absolute; top: 4px; right: 4px; color: #fff; display: none;
    background: var(--p-primary-color, #3a7bd5); border-radius: 50%; padding: 2px; font-size: .9rem; }
  .cmcp-md-tile.selected .cmcp-md-check { display: block; }
  .cmcp-md-badge { position: absolute; top: 4px; left: 4px; font-size: .7rem; padding: 0 .3rem; border-radius: 4px;
    background: rgba(0,0,0,.65); color: #fff; }
  .cmcp-md-pv { position: fixed; inset: 0; z-index: 10002; background: rgba(0,0,0,.9); display: flex;
    flex-direction: column; align-items: stretch; color: #fafafa; }
  .cmcp-md-pv-head, .cmcp-md-pv-foot { display: flex; align-items: center; gap: .6rem; padding: .55rem .8rem; }
  .cmcp-md-pv-head .cmcp-md-grow, .cmcp-md-pv-foot .cmcp-md-grow { flex: 1 1 auto; min-width: 0; }
  .cmcp-md-pv-title { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .cmcp-md-pv-stage { flex: 1 1 auto; min-height: 0; display: flex; align-items: center; justify-content: center;
    position: relative; padding: 0 3.5rem; }
  .cmcp-md-pv-stage img, .cmcp-md-pv-stage video { max-width: 100%; max-height: 100%; object-fit: contain; }
  .cmcp-md-pv-nav { position: absolute; top: 50%; transform: translateY(-50%); font-size: 1.6rem;
    background: rgba(255,255,255,.08); border: none; color: #fff; border-radius: 50%; width: 2.6rem; height: 2.6rem; cursor: pointer; }
  .cmcp-md-pv-nav:disabled { opacity: .25; cursor: default; }
  .cmcp-md-pv-hint { font-size: .8rem; opacity: .7; }
  `;
  const style = document.createElement("style");
  style.textContent = css;
  document.head.appendChild(style);
}

const el = (tag, cls, txt) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (txt != null) n.textContent = txt;
  return n;
};

const btn = (label, cls = "") => {
  const b = el("button", `cmcp-md-btn ${cls}`.trim(), label);
  b.type = "button";
  return b;
};

function fmtDate(sec) {
  if (!sec) return "";
  try {
    return new Date(sec * 1000).toLocaleString();
  } catch {
    return "";
  }
}

/** A line describing one item, for the tooltip and the detail row. */
function describe(item) {
  const where = item.subfolder ? `${item.root}/${item.subfolder}` : item.root;
  return [item.name, where, formatBytes(item.size), fmtDate(item.trashed_at || item.mtime)]
    .filter(Boolean)
    .join(" · ");
}

export function createMediaContent(ctx, shell, opts = {}) {
  injectCss();
  const api = ctx.api;

  const state = {
    dir: ["output", "input", "trash"].includes(opts.dir) ? opts.dir : "output",
    all: [],
    shown: [],
    byId: new Map(),
    q: "",
    kind: "all",
    subfolder: "*",
    date: "all",
    customFrom: "",
    customTo: "",
    loading: false,
    error: "",
    focus: null,
    lastTrashed: [],
  };
  const sel = createSelection();
  let closed = false;
  let modalOpen = false;
  let preview = null;
  let loadSeq = 0;

  // ── network ────────────────────────────────────────────────────────────────
  const url = (path) => (typeof api?.apiURL === "function" ? api.apiURL(path) : `/api${path}`);

  async function readJson(res) {
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (res.status === 404 && !(body && body.source)) {
      throw new Error(
        tr(
          "media_ui.routes_missing",
          "This ComfyUI's comfyui-mcp-panel has no Media Manager routes. Restart ComfyUI after updating the panel.",
        ),
      );
    }
    if (!res.ok || !body || body.ok === false) {
      const error = new Error((body && body.error) || `HTTP ${res.status}`);
      error.code = body?.code;
      throw error;
    }
    return body;
  }

  async function getJson(path) {
    return readJson(await api.fetchApi(path, { cache: "no-store" }));
  }

  async function postJson(path, payload) {
    return readJson(
      await api.fetchApi(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }),
    );
  }

  function thumbUrl(item, full = false) {
    const p = viewParams(item);
    const q = new URLSearchParams({ filename: p.filename, subfolder: p.subfolder, type: p.type });
    if (!full && item.kind === "image") q.set("preview", "webp;70");
    q.set("t", String(Math.round(item.mtime || 0)));
    return url(`/view?${q.toString()}`);
  }

  // ── DOM ──────────────────────────────────────────────────────────────────
  const root = el("div", "cmcp-md-root");

  // Subnav: folder tabs + filters.
  const dirChips = {};
  const dirLabels = {
    output: () => tr("media_ui.outputs", "Outputs"),
    input: () => tr("media_ui.inputs", "Inputs"),
    trash: () => tr("media_ui.trash", "Trash"),
  };
  const dirRow = el("div", "cmcp-cv-frow");
  for (const d of ["output", "input", "trash"]) {
    const c = el("button", "cmcp-cv-chip", dirLabels[d]());
    c.type = "button";
    c.dataset.dir = d;
    c.addEventListener("click", () => switchDir(d));
    dirChips[d] = c;
    dirRow.append(c);
  }

  const kindSel = el("select", "cmcp-md-sel");
  kindSel.title = tr("media_ui.kind", "Kind");
  const kindLabels = {
    all: () => tr("media_ui.all_kinds", "All kinds"),
    image: () => tr("media_ui.images", "Images"),
    video: () => tr("media_ui.videos", "Videos"),
    other: () => tr("media_ui.other_files", "Other files"),
  };
  for (const k of KINDS) kindSel.append(new Option(kindLabels[k](), k));
  kindSel.addEventListener("change", () => { state.kind = kindSel.value; refilter(); });

  const dateSel = el("select", "cmcp-md-sel");
  dateSel.title = tr("media_ui.date", "Date");
  dateSel.append(
    new Option(tr("media_ui.any_time", "Any time"), "all"),
    new Option(tr("media_ui.last_hour", "Last hour"), "hour"),
    new Option(tr("media_ui.today", "Today"), "today"),
    new Option(tr("media_ui.custom_range", "Custom range…"), "custom"),
  );
  const fromIn = el("input", "cmcp-md-date");
  fromIn.type = "date";
  fromIn.title = tr("media_ui.from", "From");
  const toIn = el("input", "cmcp-md-date");
  toIn.type = "date";
  toIn.title = tr("media_ui.to", "To");
  const syncDateInputs = () => {
    const on = state.date === "custom";
    fromIn.style.display = on ? "" : "none";
    toIn.style.display = on ? "" : "none";
  };
  dateSel.addEventListener("change", () => { state.date = dateSel.value; syncDateInputs(); refilter(); });
  fromIn.addEventListener("change", () => { state.customFrom = fromIn.value; refilter(); });
  toIn.addEventListener("change", () => { state.customTo = toIn.value; refilter(); });
  syncDateInputs();

  const subSel = el("select", "cmcp-md-sel");
  subSel.title = tr("media_ui.subfolder", "Subfolder");
  subSel.addEventListener("change", () => { state.subfolder = subSel.value; refilter(); });

  // Body: action bar, status, grid.
  const actions = el("div", "cmcp-md-bar");
  const selAllBtn = btn(tr("media_ui.select_all_shown", "Select all shown"));
  const clearBtn = btn(tr("media_ui.clear_selection", "Clear selection"));
  const trashBtn = btn(tr("media_ui.move_to_trash", "Move to trash"), "danger");
  const restoreBtn = btn(tr("media_ui.restore", "Restore"), "primary");
  const emptyBtn = btn(tr("media_ui.empty_trash", "Empty trash"), "danger");
  const refreshBtn = btn(tr("media_ui.refresh", "Refresh"));
  const grow = el("span", "cmcp-md-grow");
  const selStat = el("span", "cmcp-md-stat");
  actions.append(selAllBtn, clearBtn, trashBtn, restoreBtn, emptyBtn, grow, selStat, refreshBtn);

  const listStat = el("div", "cmcp-md-stat");
  const detail = el("div", "cmcp-md-detail");
  const scroller = el("div", "cmcp-md-scroll");
  scroller.tabIndex = 0;
  const spacer = el("div", "cmcp-md-spacer");
  const empty = el("div", "cmcp-md-empty");
  scroller.append(spacer, empty);
  root.append(actions, listStat, detail, scroller);

  selAllBtn.addEventListener("click", () => { selectAll(sel, state.shown.map((i) => i.id)); paint(); });
  clearBtn.addEventListener("click", () => { clearSelection(sel); paint(); });
  trashBtn.addEventListener("click", () => { void trashItems(selectedItems(sel, state.shown), { confirm: true }); });
  restoreBtn.addEventListener("click", () => { void restoreItems(selectedItems(sel, state.shown)); });
  emptyBtn.addEventListener("click", () => { void emptyTrash(); });
  refreshBtn.addEventListener("click", () => { void reload(); });

  // ── grid (virtualized) ───────────────────────────────────────────────────
  const mounted = new Map(); // id -> tile element
  let cols = 1;
  let rafPending = false;

  // ── video thumbnails ─────────────────────────────────────────────────────
  // One frame per video, captured in the browser: an off-screen <video> loads the
  // file's metadata over range requests, seeks to posterTime, the frame is drawn to
  // a canvas and kept as a small JPEG, and the <video> is released at once (browsers
  // cap live media players per page, and a grid can mount a hundred tiles).
  const posterKey = (item) => `${item.id}|${Math.round(item.mtime || 0)}`;
  // key -> { url, duration } or { failed: true } (so an undecodable file is tried once).
  const posters = createLru(POSTER_CACHE_MAX, (p) => {
    if (p?.url) URL.revokeObjectURL(p.url);
  });
  const posterQueue = createTaskQueue(POSTER_CONCURRENCY);
  const posterJobs = new Map(); // item id -> queue handle, while queued or running

  function releaseVideo(v) {
    try {
      v.pause();
      v.removeAttribute("src");
      v.load();
    } catch {
      /* already gone */
    }
  }

  /** Resolves { url, duration }, null (cannot decode), or undefined (cancelled). */
  function capturePoster(item, job) {
    return new Promise((resolve) => {
      const v = document.createElement("video");
      v.muted = true;
      v.playsInline = true;
      v.preload = "metadata";
      let done = false;
      const finish = (result) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        releaseVideo(v);
        resolve(result);
      };
      const timer = setTimeout(() => finish(null), POSTER_TIMEOUT_MS);
      v.addEventListener("error", () => finish(null));
      v.addEventListener("loadedmetadata", () => {
        if (job.cancelled()) return finish(undefined);
        try {
          // Never exactly 0: a fresh element is already there, so no `seeked` would fire.
          v.currentTime = Math.max(0.001, posterTime(videoDuration(v)));
        } catch {
          finish(null);
        }
      });
      v.addEventListener("seeked", () => {
        if (job.cancelled()) return finish(undefined);
        const size = posterSize(v.videoWidth, v.videoHeight, POSTER_EDGE, globalThis.devicePixelRatio);
        if (!size) return finish(null); // audio-only container
        const duration = videoDuration(v);
        try {
          const c = document.createElement("canvas");
          c.width = size.width;
          c.height = size.height;
          c.getContext("2d").drawImage(v, 0, 0, size.width, size.height);
          c.toBlob((blob) => finish(blob ? { url: URL.createObjectURL(blob), duration } : null), "image/jpeg", 0.8);
        } catch {
          finish(null);
        }
      });
      v.src = thumbUrl(item, true);
    });
  }

  function showPoster(thumb, item, p) {
    if (!thumb || !p?.url) return;
    thumb.querySelector(".pi")?.remove();
    thumb.querySelector("img")?.remove();
    thumb.querySelector(".cmcp-md-dur")?.remove();
    const img = el("img");
    img.alt = item.name;
    img.draggable = false;
    img.decoding = "async";
    img.src = p.url;
    thumb.prepend(img);
    if (p.duration) thumb.append(el("span", "cmcp-md-dur", formatClock(p.duration)));
  }

  // Captures closest to the middle of the viewport go first (the grid also mounts
  // rows above and below it).
  function posterRank(id) {
    const t = mounted.get(id);
    if (!t) return Infinity;
    const y = parseFloat(t.style.top) || 0;
    return Math.abs(y + ROW_H / 2 - (scroller.scrollTop + (scroller.clientHeight || 600) / 2));
  }

  function attachPoster(item, thumb) {
    const key = posterKey(item);
    const hit = posters.get(key);
    if (hit) {
      showPoster(thumb, item, hit);
      return;
    }
    if (posterJobs.has(item.id)) return; // already on its way; it paints the live tile
    const handle = posterQueue.add(
      async (job) => {
        const p = await capturePoster(item, job);
        if (posterJobs.get(item.id) === handle) posterJobs.delete(item.id);
        if (p === undefined || closed) {
          if (p?.url) URL.revokeObjectURL(p.url);
          return; // cancelled: not cached, so the next mount tries again
        }
        posters.set(key, p || { failed: true });
        const live = mounted.get(item.id);
        if (p && live) showPoster(live.querySelector(".cmcp-md-thumb"), item, p);
      },
      { rank: () => posterRank(item.id) },
    );
    posterJobs.set(item.id, handle);
  }

  // ── hover scrub ──────────────────────────────────────────────────────────
  // Moving the pointer left to right over a video tile scrubs through the clip. One
  // <video> at a time, created after the pointer has rested on the tile for a
  // moment and released as soon as it leaves; nothing is kept.
  let scrub = null;

  function endScrub() {
    const s = scrub;
    if (!s) return;
    scrub = null;
    clearTimeout(s.timer);
    if (s.video) releaseVideo(s.video);
    s.layer?.remove();
    s.tile.classList.remove("scrubbing");
  }

  function applyScrub(s) {
    const rect = s.tile.getBoundingClientRect();
    const fraction = scrubFraction(s.x, rect.left, rect.width);
    if (s.fill) s.fill.style.width = `${(fraction * 100).toFixed(2)}%`;
    if (!s.video || !s.duration) return;
    const t = scrubTime(fraction, s.duration);
    s.clock.textContent = `${formatClock(t)} / ${formatClock(s.duration)}`;
    seekScrub(s, s.seek.request(t));
  }

  function seekScrub(s, t) {
    if (t == null) return;
    try {
      s.video.currentTime = t;
    } catch {
      s.seek.reset();
    }
  }

  function startScrubPlayer(s, item) {
    if (scrub !== s || closed) return;
    const thumb = s.tile.querySelector(".cmcp-md-thumb");
    if (!thumb) return;
    const layer = el("div", "cmcp-md-scrub");
    const v = el("video");
    v.muted = true;
    v.playsInline = true;
    v.preload = "auto";
    v.disablePictureInPicture = true;
    const bar = el("div", "cmcp-md-scrub-bar");
    const fill = el("div", "cmcp-md-scrub-fill");
    bar.append(fill);
    const clock = el("span", "cmcp-md-scrub-clock");
    layer.append(v, bar, clock);
    thumb.append(layer);
    s.tile.classList.add("scrubbing");
    Object.assign(s, { video: v, layer, fill, clock });
    v.addEventListener("loadedmetadata", () => {
      if (scrub !== s) return;
      s.duration = videoDuration(v);
      applyScrub(s);
    });
    v.addEventListener("seeked", () => {
      if (scrub !== s) return;
      layer.classList.add("ready"); // the poster stays visible until the first frame is in
      seekScrub(s, s.seek.settled());
    });
    v.addEventListener("error", () => {
      if (scrub === s) endScrub();
    });
    v.src = thumbUrl(item, true);
    applyScrub(s);
  }

  function trackScrub(e) {
    if (e.pointerType === "touch" || preview || modalOpen) return endScrub();
    const t = tileOf(e);
    const item = t ? state.byId.get(t.dataset.id) : null;
    if (!item || item.kind !== "video" || posters.get(posterKey(item))?.failed) return endScrub();
    if (!scrub || scrub.tile !== t) {
      endScrub();
      const s = { tile: t, x: e.clientX, seek: createSeekCoalescer(), duration: null };
      s.timer = setTimeout(() => startScrubPlayer(s, item), SCRUB_INTENT_MS);
      scrub = s;
      return;
    }
    scrub.x = e.clientX;
    applyScrub(scrub);
  }

  /** Every path that takes a tile out of the grid goes through here. */
  function unmountTile(id, t) {
    if (scrub?.tile === t) endScrub();
    posterJobs.get(id)?.cancel();
    posterJobs.delete(id);
    t.remove();
    mounted.delete(id);
  }

  function makeTile(item) {
    const t = el("div", "cmcp-md-tile");
    t.dataset.id = item.id;
    t.title = describe(item);
    const thumb = el("div", "cmcp-md-thumb");
    if (item.kind === "image") {
      const img = el("img");
      img.loading = "lazy";
      img.decoding = "async";
      img.alt = item.name;
      img.draggable = false;
      img.addEventListener("error", () => {
        img.remove();
        thumb.append(el("i", "pi pi-image"));
      });
      img.src = thumbUrl(item);
      thumb.append(img);
    } else if (item.kind === "video") {
      // The icon stays until a frame arrives, and for good if the browser cannot
      // decode the file.
      thumb.append(el("i", "pi pi-video"));
      attachPoster(item, thumb);
    } else {
      thumb.append(el("i", "pi pi-file"));
    }
    const cap = el("div", "cmcp-md-cap", item.name);
    const check = el("i", "pi pi-check cmcp-md-check");
    t.append(thumb, cap, check);
    if (item.root === "temp") t.append(el("span", "cmcp-md-badge", "temp"));
    return t;
  }

  function renderGrid() {
    rafPending = false;
    if (closed) return;
    const width = scroller.clientWidth || 800;
    cols = Math.max(1, Math.floor((width - GAP) / (TILE + GAP)));
    const n = state.shown.length;
    const rows = Math.ceil(n / cols);
    spacer.style.height = `${rows * ROW_H + GAP}px`;
    const top = scroller.scrollTop;
    const h = scroller.clientHeight || 600;
    const firstRow = Math.max(0, Math.floor(top / ROW_H) - OVERSCAN_ROWS);
    const lastRow = Math.min(rows - 1, Math.ceil((top + h) / ROW_H) + OVERSCAN_ROWS);
    const want = new Set();
    for (let r = firstRow; r <= lastRow; r++) {
      for (let c = 0; c < cols; c++) {
        const i = r * cols + c;
        if (i >= n) break;
        const item = state.shown[i];
        want.add(item.id);
        let t = mounted.get(item.id);
        if (!t) {
          t = makeTile(item);
          mounted.set(item.id, t);
          spacer.append(t);
        }
        t.style.left = `${GAP + c * (TILE + GAP)}px`;
        t.style.top = `${GAP + r * ROW_H}px`;
        t.classList.toggle("selected", sel.keys.has(item.id));
      }
    }
    for (const [id, t] of mounted) {
      if (!want.has(id)) unmountTile(id, t);
    }
  }

  function scheduleGrid() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(renderGrid);
  }
  scroller.addEventListener("scroll", scheduleGrid, { passive: true });
  let resizeObs = null;
  if (typeof ResizeObserver === "function") {
    resizeObs = new ResizeObserver(scheduleGrid);
    resizeObs.observe(scroller);
  }

  const tileOf = (e) => e.target?.closest?.(".cmcp-md-tile");
  spacer.addEventListener("pointermove", trackScrub, { passive: true });
  spacer.addEventListener("pointerleave", endScrub);
  // Scrolling moves a different tile under a pointer that has not moved.
  scroller.addEventListener("scroll", endScrub, { passive: true });
  spacer.addEventListener("click", (e) => {
    const t = tileOf(e);
    if (!t) return;
    const id = t.dataset.id;
    clickSelect(sel, state.shown.map((i) => i.id), id, {
      shift: e.shiftKey,
      toggle: e.metaKey || e.ctrlKey,
    });
    state.focus = id;
    paint();
  });
  spacer.addEventListener("dblclick", (e) => {
    const t = tileOf(e);
    if (!t) return;
    const idx = state.shown.findIndex((i) => i.id === t.dataset.id);
    if (idx >= 0) openPreview(idx);
  });
  // Keyboard on the focused grid: Ctrl/Cmd+A selects everything shown, Delete
  // moves the selection to the trash (with the same confirm as the button).
  scroller.addEventListener("keydown", (e) => {
    if (preview || modalOpen) return;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a") {
      e.preventDefault();
      selectAll(sel, state.shown.map((i) => i.id));
      paint();
    } else if ((e.key === "Delete" || e.key === "Backspace") && state.dir !== "trash" && sel.keys.size) {
      e.preventDefault();
      void trashItems(selectedItems(sel, state.shown), { confirm: true });
    } else if (e.key === "Enter" && state.focus) {
      const idx = state.shown.findIndex((i) => i.id === state.focus);
      if (idx >= 0) openPreview(idx);
    }
  });

  // ── state → view ─────────────────────────────────────────────────────────
  function paint() {
    if (closed) return;
    for (const [d, c] of Object.entries(dirChips)) c.classList.toggle("on", d === state.dir);
    const inTrash = state.dir === "trash";
    trashBtn.style.display = inTrash ? "none" : "";
    restoreBtn.style.display = inTrash ? "" : "none";
    emptyBtn.style.display = inTrash ? "" : "none";
    const s = summarizeSelection(sel, state.byId);
    trashBtn.disabled = s.n === 0 || state.loading;
    restoreBtn.disabled = s.n === 0 || state.loading;
    emptyBtn.disabled = state.all.length === 0 || state.loading;
    clearBtn.disabled = s.n === 0;
    selAllBtn.disabled = state.shown.length === 0;
    selStat.textContent = tr("media_ui.selected_summary", "Selected: {n} · {size}", {
      n: s.n,
      size: formatBytes(s.bytes),
    });
    const shownBytes = state.shown.reduce((a, i) => a + (Number(i.size) || 0), 0);
    listStat.textContent = state.loading
      ? tr("media_ui.loading", "Loading…")
      : tr("media_ui.shown_summary", "Showing {shown} of {total} files · {size}", {
          shown: state.shown.length,
          total: state.all.length,
          size: formatBytes(shownBytes),
        }) + (inTrash ? " — " + tr("media_ui.temp_trash_note", "trashed temp/ files are cleared when ComfyUI restarts") : "");
    const f = state.focus && state.byId.get(state.focus);
    detail.textContent = f ? describe(f) : tr("media_ui.hint", "Click to select · Shift-click for a range · Ctrl/Cmd-click to toggle · double-click to preview");
    if (state.error) {
      empty.textContent = state.error;
      empty.style.display = "";
    } else if (!state.loading && state.shown.length === 0) {
      empty.textContent = state.all.length
        ? tr("media_ui.no_matches", "No files match these filters.")
        : inTrash
          ? tr("media_ui.trash_is_empty", "The trash is empty.")
          : tr("media_ui.folder_is_empty", "No files here yet.");
      empty.style.display = "";
    } else {
      empty.style.display = "none";
    }
    scheduleGrid();
  }

  function rebuildSubfolders() {
    const subs = subfoldersOf(state.all);
    const keep = state.subfolder;
    subSel.textContent = "";
    subSel.append(new Option(tr("media_ui.all_folders", "All folders"), "*"));
    for (const s of subs) subSel.append(new Option(s === "" ? tr("media_ui.top_level", "(top level)") : s, s));
    state.subfolder = keep === "*" || subs.includes(keep) ? keep : "*";
    subSel.value = state.subfolder;
  }

  function refilter() {
    const range = dateRange(state.date, Date.now(), { from: state.customFrom, to: state.customTo });
    state.shown = filterItems(state.all, {
      q: state.q,
      subfolder: state.subfolder,
      kind: state.kind,
      since: range.since,
      until: range.until,
    });
    // Mounted tiles are keyed by id and positioned on render; a new order only
    // needs a reposition, but a vanished item's tile must go.
    const ids = new Set(state.shown.map((i) => i.id));
    for (const [id, t] of mounted) {
      if (!ids.has(id)) unmountTile(id, t);
    }
    paint();
  }

  function setAll(items) {
    state.all = items;
    state.byId = new Map(items.map((i) => [i.id, i]));
    pruneSelection(sel, new Set(state.byId.keys()));
    if (state.focus && !state.byId.has(state.focus)) state.focus = null;
    for (const [id, t] of [...mounted]) unmountTile(id, t);
    rebuildSubfolders();
    refilter();
  }

  async function reload() {
    const seq = ++loadSeq;
    state.loading = true;
    state.error = "";
    paint();
    try {
      const out = [];
      let offset = 0;
      let total = Infinity;
      while (offset < total && offset < MAX_ITEMS) {
        const q = new URLSearchParams({ dir: state.dir, offset: String(offset), limit: String(PAGE) });
        const page = await getJson(`${ROUTE}/list?${q.toString()}`);
        if (seq !== loadSeq || closed) return;
        total = Number(page.total) || 0;
        const items = Array.isArray(page.items) ? page.items : [];
        out.push(...items);
        offset += items.length;
        if (!items.length) break;
      }
      state.loading = false;
      setAll(out);
    } catch (e) {
      if (seq !== loadSeq || closed) return;
      state.loading = false;
      state.error = tr("media_ui.load_failed", "Could not list the files: {reason}", { reason: e?.message || String(e) });
      setAll([]);
    }
  }

  function switchDir(d) {
    if (state.dir === d) return;
    state.dir = d;
    clearSelection(sel);
    state.focus = null;
    scroller.scrollTop = 0;
    void reload();
  }

  /** Drop items from the local list without a round trip (after a move). */
  function forget(ids) {
    const gone = new Set(ids);
    if (!gone.size) return;
    setAll(state.all.filter((i) => !gone.has(i.id)));
  }

  async function withModal(fn) {
    modalOpen = true;
    try {
      return await fn();
    } finally {
      modalOpen = false;
    }
  }

  function reportProblems(results) {
    const bad = results.filter((r) => r.status !== "moved" && r.status !== "restored" && r.status !== "deleted");
    if (!bad.length) return;
    const first = bad[0];
    toast(
      tr("media_ui.some_failed", "Not changed: {n} — first: {path}: {reason}", {
        n: bad.length,
        path: first.path || "",
        reason: first.reason || first.status,
      }),
      { ms: 6000 },
    );
  }

  // ── actions ──────────────────────────────────────────────────────────────
  async function trashItems(items, { confirm = true } = {}) {
    if (!items.length || state.dir === "trash") return [];
    if (confirm) {
      const bytes = items.reduce((a, i) => a + (Number(i.size) || 0), 0);
      const ok = await withModal(() =>
        confirmModal({
          title: tr("media_ui.move_to_trash_title", "Move to trash?"),
          message: tr(
            "media_ui.move_to_trash_message",
            "Files: {n} · {size}\n\nThey are moved to the folder's .cmcp-trash and can be restored from the Trash tab until it is emptied.",
            { n: items.length, size: formatBytes(bytes) },
          ),
          confirmLabel: tr("media_ui.move_to_trash", "Move to trash"),
          danger: true,
        }),
      );
      if (!ok) return [];
    }
    const results = [];
    try {
      for (const batch of chunk(items.map((i) => ({ root: i.root, path: i.path })), MAX_BATCH)) {
        const r = await postJson(`${ROUTE}/trash`, { items: batch });
        results.push(...(r.results || []));
      }
    } catch (e) {
      toast(tr("media_ui.action_failed", "That did not work: {reason}", { reason: e?.message || String(e) }), { ms: 6000 });
    }
    const moved = results.filter((r) => r.status === "moved");
    forget(moved.map((r) => `${r.root}:${r.path}`));
    if (moved.length) {
      toast(tr("media_ui.moved_to_trash", "Moved to trash: {n}", { n: moved.length }));
    }
    reportProblems(results);
    return moved.map((r) => r.trash_id).filter(Boolean);
  }

  async function restoreIds(ids) {
    const results = [];
    try {
      for (const batch of chunk(ids, MAX_BATCH)) {
        const r = await postJson(`${ROUTE}/restore`, { items: batch });
        results.push(...(r.results || []));
      }
    } catch (e) {
      toast(tr("media_ui.action_failed", "That did not work: {reason}", { reason: e?.message || String(e) }), { ms: 6000 });
    }
    return results;
  }

  async function restoreItems(items) {
    if (!items.length || state.dir !== "trash") return;
    const results = await restoreIds(items.map((i) => i.id));
    const done = results.filter((r) => r.status === "restored");
    forget(done.map((r) => `${r.root}:${r.stamp}/${r.path}`));
    if (done.length) toast(tr("media_ui.restored", "Restored: {n}", { n: done.length }));
    reportProblems(results);
  }

  async function emptyTrash() {
    if (state.dir !== "trash" || !state.all.length) return;
    const bytes = state.all.reduce((a, i) => a + (Number(i.size) || 0), 0);
    const ok = await withModal(() =>
      confirmModal({
        title: tr("media_ui.empty_trash_title", "Empty the trash?"),
        message: tr(
          "media_ui.empty_trash_message",
          "Files: {n} · {size}\n\nThis permanently deletes every file in the trash. It cannot be undone.",
          { n: state.all.length, size: formatBytes(bytes) },
        ),
        confirmLabel: tr("media_ui.delete_permanently", "Delete permanently"),
        danger: true,
      }),
    );
    if (!ok) return;
    try {
      const r = await postJson(`${ROUTE}/empty-trash`, {});
      const deleted = (r.results || []).filter((x) => x.status === "deleted").length;
      toast(tr("media_ui.deleted", "Deleted permanently: {n}", { n: deleted }));
      reportProblems(r.results || []);
    } catch (e) {
      // The owner's setting takes a few sentences to explain.
      toast(tr("media_ui.action_failed", "That did not work: {reason}", { reason: e?.message || String(e) }), {
        ms: e?.code === "opt_in_required" ? 30000 : 6000,
      });
    }
    await reload();
  }

  // ── preview ──────────────────────────────────────────────────────────────
  function openPreview(index) {
    closePreview();
    endScrub();
    const ov = el("div", "cmcp-md-pv");
    const head = el("div", "cmcp-md-pv-head");
    const title = el("div", "cmcp-md-pv-title cmcp-md-grow");
    const x = btn(tr("media_ui.close", "Close"));
    head.append(title, x);
    const stage = el("div", "cmcp-md-pv-stage");
    const prev = el("button", "cmcp-md-pv-nav");
    prev.type = "button";
    prev.style.left = ".6rem";
    prev.append(el("i", "pi pi-chevron-left"));
    prev.title = tr("media_ui.previous", "Previous");
    const next = el("button", "cmcp-md-pv-nav");
    next.type = "button";
    next.style.right = ".6rem";
    next.append(el("i", "pi pi-chevron-right"));
    next.title = tr("media_ui.next", "Next");
    const media = el("div");
    media.style.cssText = "display:flex;align-items:center;justify-content:center;width:100%;height:100%";
    stage.append(prev, media, next);
    const foot = el("div", "cmcp-md-pv-foot");
    const hint = el("div", "cmcp-md-pv-hint cmcp-md-grow");
    const undo = btn(tr("media_ui.undo", "Undo"), "primary");
    undo.style.display = "none";
    const del = btn(tr("media_ui.move_to_trash", "Move to trash"), "danger");
    foot.append(hint, undo, del);
    ov.append(head, stage, foot);
    document.body.append(ov);

    const pv = { ov, index, undoIds: [] };
    preview = pv;

    const show = () => {
      const n = state.shown.length;
      if (!n) {
        closePreview();
        return;
      }
      pv.index = Math.max(0, Math.min(n - 1, pv.index));
      const item = state.shown[pv.index];
      state.focus = item.id;
      title.textContent = `${pv.index + 1}/${n} — ${describe(item)}`;
      media.textContent = "";
      if (item.kind === "video") {
        const v = el("video");
        v.controls = true;
        v.preload = "metadata";
        v.src = thumbUrl(item, true);
        media.append(v);
      } else if (item.kind === "image") {
        const img = el("img");
        img.alt = item.name;
        img.src = thumbUrl(item, true);
        media.append(img);
      } else {
        media.append(el("i", "pi pi-file"));
      }
      prev.disabled = pv.index <= 0;
      next.disabled = pv.index >= n - 1;
      del.style.display = state.dir === "trash" ? "none" : "";
      hint.textContent = state.dir === "trash"
        ? tr("media_ui.preview_hint_trash", "← → to browse · Esc to close")
        : tr("media_ui.preview_hint", "← → to browse · Delete moves to trash (Undo restores it) · Esc to close");
      paint();
    };
    pv.show = show;

    const step = (d) => {
      const i = stepIndex(state.shown.length, pv.index, d);
      if (i >= 0 && i !== pv.index) {
        pv.index = i;
        show();
      }
    };
    // In the preview, Delete skips the confirm because it is one file and an
    // Undo for it is right there; the grid's bulk delete always confirms.
    const trashCurrent = async () => {
      if (state.dir === "trash") return;
      const item = state.shown[pv.index];
      if (!item) return;
      const ids = await trashItems([item], { confirm: false });
      if (!ids.length || preview !== pv) return;
      pv.undoIds = ids;
      undo.style.display = "";
      show();
    };
    undo.addEventListener("click", async () => {
      const ids = pv.undoIds;
      pv.undoIds = [];
      undo.style.display = "none";
      if (!ids.length) return;
      const results = await restoreIds(ids);
      reportProblems(results);
      await reload();
      if (preview === pv) show();
    });
    prev.addEventListener("click", () => step(-1));
    next.addEventListener("click", () => step(1));
    del.addEventListener("click", () => { void trashCurrent(); });
    x.addEventListener("click", closePreview);
    pv.onKey = (e) => {
      if (modalOpen) return;
      if (e.key === "Escape") {
        e.preventDefault();
        closePreview();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        step(-1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        step(1);
      } else if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        void trashCurrent();
      }
    };
    document.addEventListener("keydown", pv.onKey);
    show();
  }

  function closePreview() {
    if (!preview) return;
    document.removeEventListener("keydown", preview.onKey);
    preview.ov.remove();
    preview = null;
    try { scroller.focus({ preventScroll: true }); } catch { /* detached */ }
  }

  // ── content-provider contract (see cmcp-sidepanel-ui.js) ─────────────────
  let loadedOnce = false;
  return {
    key: "media",
    label: tr("sidepanel_ui.media", "Media"),
    icon: "pi-images",
    driveKind: null,
    drive: null,
    hasSearch: true,
    searchPlaceholder: tr("media_ui.filter_by_filename", "Filter by filename…"),
    subnavExtras: () => [dirRow, kindSel, dateSel, fromIn, toIn, subSel],
    mount(bodyEl) {
      bodyEl.appendChild(root);
      paint();
    },
    onSearch(v) {
      state.q = v || "";
      refilter();
    },
    onActivate() {
      if (!loadedOnce) {
        loadedOnce = true;
        void reload();
      } else {
        scheduleGrid();
      }
      try { scroller.focus({ preventScroll: true }); } catch { /* detached */ }
    },
    onDeactivate() {
      closePreview();
      endScrub();
    },
    reseed(o = {}) {
      if (o && ["output", "input", "trash"].includes(o.dir)) switchDir(o.dir);
    },
    update() {},
    escapeBlocked: () => modalOpen || !!preview,
    teardown() {
      closed = true;
      closePreview();
      endScrub();
      for (const h of posterJobs.values()) h.cancel();
      posterJobs.clear();
      posters.clear(); // revokes every blob: URL
      if (resizeObs) resizeObs.disconnect();
    },
    // Test seam: the pure state, not the DOM.
    _state: state,
    _selection: sel,
  };
}
