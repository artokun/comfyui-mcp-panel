// Video thumbnails and hover-scrubbing for the Media Manager grid.
//
// A video tile used to be a camera icon: with two thousand renders in a folder the only
// way to tell them apart was to open each one. Nothing here asks the server for anything
// new. The browser already knows how to pull one frame out of an MP4/WebM over HTTP range
// requests, so a thumbnail is: load the file's metadata in an off-screen <video>, seek,
// draw that frame to a canvas, keep the small JPEG, and let the <video> go. Hover-scrubbing
// is the same element kept alive for as long as the pointer is over the tile.
//
// This file is the part of that with no DOM in it, so `node --test` can drive it:
// which frame to show, where a pointer position lands in time, how many captures may run
// at once and in what order, and how many finished thumbnails are kept.

import { sourceMediaDuration, SOURCE_END_EPSILON_S } from "./media-duration.js";

/** Captures running at once. Over HTTP/1.1 the browser allows ~6 connections per host,
 *  and the image thumbnails and the scrub player need some; a capture also holds a decoder. */
export const POSTER_CONCURRENCY = 4;
/** Finished thumbnails kept (≈10 KB each). The grid is virtualized, so scrolling back
 *  re-mounts tiles constantly; without this every pass would re-download and re-decode. */
export const POSTER_CACHE_MAX = 1500;
/** Longest edge of a stored thumbnail, in CSS px before the device pixel ratio. */
export const POSTER_EDGE = 160;
/** Pointer must rest on a tile this long before a scrub player is created, so sweeping
 *  the mouse across the grid does not start a download per tile it crosses. */
export const SCRUB_INTENT_MS = 90;

function finitePositive(n) {
  const v = Number(n);
  return Number.isFinite(v) && v > 0 ? v : null;
}

/** Usable duration of a loaded element, or null (still loading / a live stream). */
export function videoDuration(media) {
  return finitePositive(sourceMediaDuration(media));
}

/**
 * Which moment represents the video in the grid. Not frame 0: renders often open on a
 * fade or a black frame, and a wall of black tiles is the icon wall again. A tenth of the
 * way in, capped at one second so a long clip's thumbnail still decodes from its first
 * keyframe.
 */
export function posterTime(duration) {
  const d = finitePositive(duration);
  if (!d) return 0;
  return Math.min(1, d * 0.1);
}

/** Pointer position within the tile, as a 0..1 fraction. */
export function scrubFraction(clientX, left, width) {
  const w = Number(width);
  if (!(w > 0)) return 0;
  const f = (Number(clientX) - Number(left)) / w;
  if (!Number.isFinite(f)) return 0;
  return Math.max(0, Math.min(1, f));
}

/**
 * Where that fraction lands in the video. The right edge stops just short of the end:
 * seeking to the exact duration often shows nothing.
 */
export function scrubTime(fraction, duration) {
  const d = finitePositive(duration);
  if (!d) return 0;
  const f = Math.max(0, Math.min(1, Number(fraction) || 0));
  return Math.max(0, Math.min(d - SOURCE_END_EPSILON_S, f * d));
}

/** `m:ss` (or `h:mm:ss`) for the duration badge and the scrub readout. */
export function formatClock(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** Thumbnail pixel size: fits `edge` on the long side, never upscales, never 0. */
export function posterSize(videoWidth, videoHeight, edge = POSTER_EDGE, dpr = 1) {
  const w = finitePositive(videoWidth);
  const h = finitePositive(videoHeight);
  if (!w || !h) return null;
  const target = edge * Math.max(1, Math.min(2, Number(dpr) || 1));
  const scale = Math.min(1, target / Math.max(w, h));
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}

/**
 * Least-recently-used map. `dispose(value, key)` runs for every entry that leaves —
 * evicted, replaced, deleted or cleared — which is where a blob: URL gets revoked.
 */
export function createLru(max, dispose = () => {}) {
  const map = new Map();
  const drop = (key) => {
    if (!map.has(key)) return;
    const v = map.get(key);
    map.delete(key);
    dispose(v, key);
  };
  return {
    get size() {
      return map.size;
    },
    has: (key) => map.has(key),
    get(key) {
      if (!map.has(key)) return undefined;
      const v = map.get(key);
      map.delete(key);
      map.set(key, v);
      return v;
    },
    set(key, value) {
      if (map.has(key) && map.get(key) !== value) drop(key);
      map.delete(key);
      map.set(key, value);
      while (map.size > max) drop(map.keys().next().value);
    },
    delete: drop,
    clear() {
      for (const key of [...map.keys()]) drop(key);
    },
  };
}

/**
 * Runs at most `concurrency` async jobs at once.
 *
 * `add(run, { rank })` returns a handle with `cancel()`. A job cancelled while it waits
 * never starts — that is what keeps a fast scroll from queueing a capture for every tile
 * that flashed past. `rank()` is read when a slot frees, not when the job was added: the
 * lowest rank goes next, so the tiles on screen now beat the ones mounted earlier that
 * have since scrolled to the edge. `run` receives `{ cancelled() }` so a job already under
 * way can stop early.
 */
export function createTaskQueue(concurrency = POSTER_CONCURRENCY) {
  const waiting = [];
  let active = 0;
  const pump = () => {
    while (active < concurrency && waiting.length) {
      let best = 0;
      let bestRank = Infinity;
      for (let i = 0; i < waiting.length; i++) {
        let r = 0;
        try {
          r = Number(waiting[i].rank?.()) || 0;
        } catch {
          r = 0;
        }
        if (r < bestRank) {
          bestRank = r;
          best = i;
        }
      }
      const job = waiting.splice(best, 1)[0];
      active++;
      Promise.resolve()
        .then(() => job.run({ cancelled: () => job.cancelled }))
        .catch(() => {})
        .finally(() => {
          active--;
          pump();
        });
    }
  };
  return {
    get active() {
      return active;
    },
    get waiting() {
      return waiting.length;
    },
    add(run, { rank } = {}) {
      const job = { run, rank, cancelled: false };
      waiting.push(job);
      // Start on a microtask so a batch added in one pass is ranked together.
      Promise.resolve().then(pump);
      return {
        cancel() {
          job.cancelled = true;
          const i = waiting.indexOf(job);
          if (i !== -1) waiting.splice(i, 1);
        },
      };
    },
  };
}

/**
 * Seek coalescing for the scrub player. A pointer moves far faster than a decoder seeks;
 * assigning `currentTime` on every move queues seeks the user has already moved past.
 * Instead: seek only when idle, remember the newest target while one is in flight, and
 * issue that when `seeked` fires. Returns the time to seek to now, or null.
 */
export function createSeekCoalescer({ tolerance = 1 / 60 } = {}) {
  let inFlight = null;
  let pending = null;
  return {
    /** The pointer moved: returns a time to seek to now, or null (one is in flight). */
    request(time) {
      if (inFlight != null) {
        pending = time;
        return null;
      }
      inFlight = time;
      return time;
    },
    /** `seeked` fired: returns the next time to seek to, or null when caught up. */
    settled() {
      const last = inFlight;
      inFlight = null;
      if (pending == null) return null;
      const next = pending;
      pending = null;
      if (last != null && Math.abs(next - last) < tolerance) return null;
      inFlight = next;
      return next;
    },
    reset() {
      inFlight = null;
      pending = null;
    },
  };
}
