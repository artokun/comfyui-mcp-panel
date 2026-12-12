/**
 * comfyui-mcp#2913 — load a video's metadata for the storyboard, failing fast and
 * retrying once.
 *
 * `buildVideoStoryboard` set `src` once and waited up to 15 s for
 * `loadedmetadata`. It never listened for `error`, so a fetch that failed at once
 * (the file not fully flushed at completion time, a brief 404 or a truncated
 * read) still cost the full 15 s, and then the sheet was abandoned with "its
 * codec may not be decodable here". The reporter saw this on one of six renders
 * of the same graph — a transient load, not a codec.
 *
 * Here `loadedmetadata` races `error`, so a failed load answers immediately with
 * the browser's own MediaError code. One retry follows after a short pause, with
 * a cache-busting query parameter so the browser cannot replay the failed
 * response. A second failure is returned with what each attempt saw.
 *
 * Pure and dependency-injected (the element, the clock and the sleep are passed
 * in), so it is unit-testable without a browser.
 */

const MEDIA_ERROR_NAMES = {
  1: "MEDIA_ERR_ABORTED",
  2: "MEDIA_ERR_NETWORK",
  3: "MEDIA_ERR_DECODE",
  4: "MEDIA_ERR_SRC_NOT_SUPPORTED",
};

/** "MediaError 2 (MEDIA_ERR_NETWORK)", or null when the element carries none. */
export function describeMediaError(el) {
  try {
    const code = Number(el?.error?.code);
    if (!Number.isInteger(code) || code <= 0) return null;
    const name = MEDIA_ERROR_NAMES[code];
    return name ? `MediaError ${code} (${name})` : `MediaError ${code}`;
  } catch {
    return null;
  }
}

/** `url` plus a cache-busting parameter for retry `attempt` (1-based). */
export function cacheBustedUrl(url, attempt) {
  const s = String(url ?? "");
  const hashAt = s.indexOf("#");
  const base = hashAt >= 0 ? s.slice(0, hashAt) : s;
  const hash = hashAt >= 0 ? s.slice(hashAt) : "";
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}cmcp_retry=${attempt}${hash}`;
}

/**
 * Resolve on `loadedmetadata`; reject at once on `error`, or after `timeoutMs`.
 * The rejection carries `.kind` ("error" | "timeout") and `.mediaError`.
 */
export function awaitMetadataOrError(el, timeoutMs, timers = {}) {
  const setTimer = typeof timers.setTimer === "function" ? timers.setTimer : (fn, ms) => setTimeout(fn, ms);
  const clearTimer = typeof timers.clearTimer === "function" ? timers.clearTimer : (t) => clearTimeout(t);
  return new Promise((resolve, reject) => {
    let done = false;
    let timer = null;
    const finish = (err) => {
      if (done) return;
      done = true;
      el.removeEventListener("loadedmetadata", onMeta);
      el.removeEventListener("error", onError);
      if (timer != null) clearTimer(timer);
      if (err) reject(err);
      else resolve();
    };
    const fail = (kind) => {
      const mediaError = kind === "error" ? describeMediaError(el) : null;
      const err = new Error(
        kind === "error"
          ? `the browser failed to load it${mediaError ? ` (${mediaError})` : ""}`
          : `the browser never delivered its metadata within ${Math.round(timeoutMs / 1000)}s`,
      );
      err.kind = kind;
      err.mediaError = mediaError;
      finish(err);
    };
    const onMeta = () => finish(null);
    const onError = () => fail("error");
    el.addEventListener("loadedmetadata", onMeta);
    el.addEventListener("error", onError);
    timer = setTimer(() => fail("timeout"), timeoutMs);
  });
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Point `video` at `url` and wait for its metadata, retrying once.
 *
 * @returns {Promise<{ok: true, attempts: number} | {ok: false, attempts: number, reason: string}>}
 *   never rejects.
 */
export async function loadVideoMetadataWithRetry(
  video,
  url,
  { timeoutMs = 15000, retryTimeoutMs = 8000, retries = 1, retryDelayMs = 750, sleep = defaultSleep, timers } = {},
) {
  const seen = [];
  const total = 1 + Math.max(0, Math.floor(Number(retries)) || 0);
  for (let attempt = 0; attempt < total; attempt += 1) {
    if (attempt > 0) {
      try {
        await sleep(retryDelayMs);
      } catch {
        /* a sleep failure must not block the retry */
      }
    }
    try {
      video.src = attempt === 0 ? url : cacheBustedUrl(url, attempt);
    } catch (err) {
      seen.push(`setting its source threw (${err?.message ?? err})`);
      continue;
    }
    try {
      await awaitMetadataOrError(video, attempt === 0 ? timeoutMs : retryTimeoutMs, timers);
      return { ok: true, attempts: attempt + 1 };
    } catch (err) {
      seen.push(String(err?.message ?? err));
    }
  }
  return {
    ok: false,
    attempts: total,
    reason:
      total > 1
        ? `${seen.join("; then on a retry, ")} (${total} attempts)`
        : seen[0] || "the browser could not load it",
  };
}
