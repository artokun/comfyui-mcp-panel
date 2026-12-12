// #2268 — a network failure on a request the scoped-run guard only passes
// through must not name the panel. The guard stays chained into api.fetchApi
// after a scoped run (it retires, never unhooks), so the frontend's "This may
// be caused by" heuristic picked run-scope-guard.js out of the TypeError's
// stack when ComfyUI itself had stopped.
import test from "node:test";
import assert from "node:assert/strict";

import {
  createScopedRunGuard,
  PANEL_FRAME_MARKER,
  withoutPanelFrames,
} from "../../web/js/lib/run-scope-guard.js";

const MARK = "cmcp-mark-2268";

function networkError() {
  const err = new TypeError("Failed to fetch");
  err.stack = [
    "TypeError: Failed to fetch",
    "    at ComfyApi.fetchApi (http://h/assets/index-abc.js:10:5)",
    `    at guard (${PANEL_FRAME_MARKER}js/lib/run-scope-guard.js:1883:12)`,
    `    at passThroughFetch (${PANEL_FRAME_MARKER}js/lib/run-scope-guard.js:90:11)`,
    "    at loadModels (http://h/assets/index-abc.js:99:1)",
  ].join("\n");
  return err;
}

function makeGuard(origFetchApi) {
  return createScopedRunGuard({
    origFetchApi,
    execIds: ["9"],
    contentHash: "h",
    queueMark: MARK,
  });
}

async function rejectionOf(p) {
  try {
    await p;
  } catch (err) {
    return err;
  }
  assert.fail("expected a rejection");
}

test("#2268 the module knows which frames are its own", () => {
  assert.equal(typeof PANEL_FRAME_MARKER, "string");
  assert.ok(PANEL_FRAME_MARKER.length > 0);
});

test("#2268 a non-prompt fetch failure is rethrown as the same error minus panel frames", async () => {
  const original = networkError();
  const guard = makeGuard(() => Promise.reject(original));
  const err = await rejectionOf(guard("/object_info", {}));
  assert.equal(err, original, "same error object");
  assert.equal(err.message, "Failed to fetch");
  assert.ok(err instanceof TypeError);
  assert.ok(!err.stack.includes(PANEL_FRAME_MARKER), err.stack);
  assert.match(err.stack, /index-abc\.js:10:5/);
  assert.match(err.stack, /loadModels/);
});

test("#2268 a foreign /prompt post and a retired guard pass through the same way", async () => {
  const foreign = networkError();
  const guardA = makeGuard(() => Promise.reject(foreign));
  const body = JSON.stringify({ prompt: {}, extra_data: { cmcp_queue_mark: "someone-else" } });
  const errA = await rejectionOf(guardA("/prompt", { method: "POST", body }));
  assert.equal(errA, foreign);
  assert.ok(!errA.stack.includes(PANEL_FRAME_MARKER));

  const retired = networkError();
  const guardB = makeGuard(() => Promise.reject(retired));
  guardB.retire();
  const errB = await rejectionOf(guardB("/queue", {}));
  assert.equal(errB, retired);
  assert.ok(!errB.stack.includes(PANEL_FRAME_MARKER));
});

test("#2268 a synchronous throw beneath the guard is scrubbed too", async () => {
  const original = networkError();
  const guard = makeGuard(() => {
    throw original;
  });
  const err = await rejectionOf(guard("/system_stats", {}));
  assert.equal(err, original);
  assert.ok(!err.stack.includes(PANEL_FRAME_MARKER));
});

test("#2268 successful pass-through responses are untouched", async () => {
  const res = { ok: true, status: 200 };
  const guard = makeGuard(() => Promise.resolve(res));
  assert.equal(await guard("/object_info", {}), res);
});

test("#2268 withoutPanelFrames leaves odd values alone", () => {
  assert.equal(withoutPanelFrames(null), null);
  assert.equal(withoutPanelFrames("x"), "x");
  const frozen = Object.freeze(networkError());
  assert.equal(withoutPanelFrames(frozen), frozen);
  const plain = new Error("no panel frames");
  const before = plain.stack;
  withoutPanelFrames(plain, "/extensions/nope/");
  assert.equal(plain.stack, before);
});
