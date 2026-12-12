// comfyui-mcp#2913 — the storyboard's metadata load fails fast on `error` and
// retries once with a cache-bust, instead of waiting out 15 s and blaming the codec.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  awaitMetadataOrError,
  cacheBustedUrl,
  describeMediaError,
  loadVideoMetadataWithRetry,
} from "../../web/js/lib/video-metadata-load.js";

/** A minimal <video> double: each src assignment is answered by `script[n]`. */
function fakeVideo(script) {
  const listeners = new Map();
  const srcs = [];
  const el = {
    error: null,
    srcs,
    addEventListener(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
    },
    removeEventListener(name, fn) {
      listeners.get(name)?.delete(fn);
    },
    listenerCount() {
      let n = 0;
      for (const set of listeners.values()) n += set.size;
      return n;
    },
    fire(name) {
      for (const fn of [...(listeners.get(name) ?? [])]) fn();
    },
    set src(v) {
      srcs.push(v);
      const outcome = script[srcs.length - 1];
      queueMicrotask(() => {
        if (outcome === "meta") el.fire("loadedmetadata");
        else if (typeof outcome === "number") {
          el.error = { code: outcome };
          el.fire("error");
        }
        // "hang": never answers
      });
    },
  };
  return el;
}

const instantTimers = { setTimer: (fn) => setTimeout(fn, 0), clearTimer: (t) => clearTimeout(t) };
const noSleep = async () => {};

test("a load that errors answers at once, without waiting for the timeout", async () => {
  const video = fakeVideo([2]);
  const started = Date.now();
  await assert.rejects(
    awaitMetadataOrError((video.src = "x", video), 60_000),
    (err) => err.kind === "error" && err.mediaError === "MediaError 2 (MEDIA_ERR_NETWORK)",
  );
  assert.ok(Date.now() - started < 1000, "an error must not wait out the metadata timeout");
  assert.equal(video.listenerCount(), 0, "both listeners are removed");
});

test("a transient failure is retried once with a cache-busted URL and succeeds", async () => {
  const video = fakeVideo([2, "meta"]);
  const out = await loadVideoMetadataWithRetry(video, "/api/view?filename=a.mp4&type=output", {
    sleep: noSleep,
  });
  assert.deepEqual(out, { ok: true, attempts: 2 });
  assert.deepEqual(video.srcs, [
    "/api/view?filename=a.mp4&type=output",
    "/api/view?filename=a.mp4&type=output&cmcp_retry=1",
  ]);
});

test("a hang then success also retries (timeout path)", async () => {
  const video = fakeVideo(["hang", "meta"]);
  const out = await loadVideoMetadataWithRetry(video, "/v.mp4", { sleep: noSleep, timers: instantTimers });
  assert.equal(out.ok, true);
  assert.equal(out.attempts, 2);
});

test("two failures report what each attempt saw, and never retry more than once", async () => {
  const video = fakeVideo([3, 4, "meta"]);
  const out = await loadVideoMetadataWithRetry(video, "/v.mp4", { sleep: noSleep });
  assert.equal(out.ok, false);
  assert.equal(video.srcs.length, 2);
  assert.match(out.reason, /MEDIA_ERR_DECODE/);
  assert.match(out.reason, /MEDIA_ERR_SRC_NOT_SUPPORTED/);
  assert.match(out.reason, /2 attempts/);
});

test("first-try success sets src exactly once and keeps the URL unchanged", async () => {
  const video = fakeVideo(["meta"]);
  const out = await loadVideoMetadataWithRetry(video, "/v.mp4#t=1", { sleep: noSleep });
  assert.deepEqual(out, { ok: true, attempts: 1 });
  assert.deepEqual(video.srcs, ["/v.mp4#t=1"]);
});

test("cacheBustedUrl keeps query and hash intact", () => {
  assert.equal(cacheBustedUrl("/v.mp4", 1), "/v.mp4?cmcp_retry=1");
  assert.equal(cacheBustedUrl("/view?a=1#t=2", 1), "/view?a=1&cmcp_retry=1#t=2");
});

test("describeMediaError tolerates missing or junk errors", () => {
  assert.equal(describeMediaError({ error: null }), null);
  assert.equal(describeMediaError({ error: { code: "x" } }), null);
  assert.equal(describeMediaError({ error: { code: 9 } }), "MediaError 9");
  assert.equal(describeMediaError(null), null);
});

test("buildVideoStoryboard loads metadata through the retrying loader", () => {
  const src = readFileSync(new URL("../../web/js/comfyui-mcp-panel.js", import.meta.url), "utf8");
  const start = src.indexOf("async function buildVideoStoryboard(url)");
  assert.ok(start > 0);
  const body = src.slice(start, src.indexOf("\n}\n", start));
  assert.match(body, /loadVideoMetadataWithRetry\(video, url/);
  assert.doesNotMatch(body, /awaitMediaEvent\(video, "loadedmetadata"/);
  assert.doesNotMatch(body, /video\.src = url;/);
});
