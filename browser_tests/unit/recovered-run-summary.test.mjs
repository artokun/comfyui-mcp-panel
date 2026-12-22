import { test } from "node:test";
import assert from "node:assert/strict";
import { createRunCompletionTracker } from "../../web/js/lib/run-completion.js";
import { createRunCompletionFlushHandler } from "../../web/js/lib/run-completion-delivery.js";

const now = Date.now();
const old = now - 5 * 3600 * 1000;
const outcomes = ["success", "error", "interrupted"];
const eventNames = { success: "execution_success", error: "execution_error", interrupted: "execution_interrupted" };
const history = (outcome, timestamp = old) => ({
  status: {
    completed: outcome === "success",
    status_str: outcome === "success" ? "success" : "error",
    messages: [[eventNames[outcome], { timestamp }]],
  },
  outputs: outcome === "success"
    ? { 1: { images: [{ filename: "stale.png", type: "output" }] } } : {},
});

function fixture({ accepts = () => true, muted = false } = {}) {
  const frames = [];
  const media = [];
  const normal = [];
  const warnings = [];
  const tracker = createRunCompletionTracker({
    now: () => now,
    setTimer: () => 1,
    clearTimer: () => {},
    onReconcileError: row => normal.push(row),
    onReconcileInterrupted: row => normal.push(row),
    onFlush: createRunCompletionFlushHandler({
      sendFrame: frame => {
        if (!accepts(frame) || muted) return false;
        frames.push(frame);
        return true;
      },
      markDelivered: (...args) => tracker.markDelivered(...args),
      markUndelivered: (...args) => tracker.markUndelivered(...args),
      pruneRebootMarker: () => {},
      coerceMessageText: String,
      formatDuration: String,
      formatClock: () => "12:00:00",
      imageViewUrl: image => image.filename,
      fetchImageBytes: async image => { media.push(image); return 8192; },
      fetchImageDimensions: async () => ({ w: 128, h: 128 }),
      humanizeBytes: String,
      buildVideoStoryboard: async () => { media.push("video"); return null; },
      paintImage: () => media.push("paint"),
      isAgentMuted: () => muted,
      warn: (...args) => warnings.push(args),
    }),
  });
  const add = id => tracker.onQueued(id, { routeId: "wf:a", sessionId: "test" });
  const sweep = async (fetchHistory, recoveryCurrent = () => true) => {
    const rows = await tracker.reconcile({ fetchHistory, recoveryCurrent, isVideo: () => false });
    await new Promise(resolve => setImmediate(resolve));
    return rows;
  };
  return { tracker, frames, media, normal, warnings, add, sweep };
}

test("#2272 one contiguous delivery pass preserves every receipt across mixed history outcomes", async () => {
  const { frames, normal, warnings, tracker, media, add, sweep } = fixture();
  const keys = Array.from({ length: 95 }, (_, i) => add("p" + i));
  let leaked = false;
  const rows = await sweep(async id => {
    await new Promise(resolve => setImmediate(resolve));
    if (frames.length) leaked = true;
    return history(outcomes[Number(id.slice(1)) % 3]);
  });
  assert.equal(rows.length, 95);
  assert.equal(leaked, false);
  assert.equal(frames.length, 95);
  assert.deepEqual(normal, [], "never use an interrupting error path for a backlog");
  assert.deepEqual(media, [], "no repeated media probes or playback");
  assert.deepEqual(warnings, []);
  assert.ok(tracker.hasPending(), "socket writes are not acknowledgements");
  for (const [i, frame] of frames.entries()) {
    assert.equal(frame.kind, "executed");
    assert.equal(frame.prompt_id, "p" + i);
    assert.equal(frame.completion_key, keys[i]);
    assert.equal(frame.reconciled, true);
    assert.equal(frame.recoveryOutcome, outcomes[i % 3]);
    assert.equal(frame.finishedAt, new Date(old).toISOString());
    assert.ok(frame.recoveredAgeMs >= 15_000_000);
    assert.equal(frame.images, undefined);
    assert.match(frame.note, /RECOVERED FROM HISTORY/);
    assert.equal(tracker.acknowledgeDelivery(frame.prompt_id, "wrong-key"), false);
    assert.ok(tracker.acknowledgeDelivery(frame.prompt_id, frame.completion_key));
    assert.equal(tracker.isSettled(frame.prompt_id), true);
  }
  assert.equal(tracker.hasPending(), false);
  assert.deepEqual(await sweep(() => history("success")), []);
});

test("#2272 live delivery wins during a sweep and a changed route cannot receive an old batch", async () => {
  const { tracker, frames, add, sweep } = fixture();
  const a = add("a");
  add("b");
  add("c");
  await sweep(async id => {
    if (id === "c") tracker.markDelivered("a", a);
    return history("success");
  }, () => false);
  assert.deepEqual(frames, []);
  assert.equal(tracker.isSettled("a"), true);
  assert.equal(tracker.isSettled("b"), false);
  await sweep(async id => {
    if (id === "c") tracker.markDelivered("b");
    return history("success");
  });
  assert.deepEqual(frames.map(f => f.prompt_id), ["c"]);
});

test("#2272 a refused send remains owed, and an unrelated pending job stays live", async () => {
  let online = false;
  const { tracker, frames, add, sweep } = fixture({ accepts: () => online });
  const key = add("bad");
  add("active");
  const read = id => id === "bad" ? history("error", old / 1000) : { status: {} };
  await sweep(read);
  assert.equal(tracker.isSettled("bad"), false);
  assert.deepEqual(frames, []);
  online = true;
  await sweep(read);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].recoveryOutcome, "error");
  assert.equal(frames[0].finishedAt, new Date(old).toISOString());
  assert.ok(tracker.acknowledgeDelivery("bad", key));
  assert.equal(tracker.isSettled("active"), false);
});

test("#2272 a muted backlog is retired without resurfacing later", async () => {
  const { tracker, frames, add, sweep } = fixture({ muted: true });
  add("a");
  add("b");
  await sweep(id => history(id === "a" ? "error" : "interrupted"));
  assert.equal(tracker.hasPending(), false);
  assert.deepEqual(frames, []);
});

test("#2272 preserve fresh media and keep unknown ages explicit", async () => {
  const { frames, media, add, sweep } = fixture();
  add("recent");
  add("undated");
  await sweep(id => history("success", id === "recent" ? now - 250 : null));
  const fresh = frames.find(f => f.prompt_id === "recent");
  assert.equal(fresh.recoveryOutcome, undefined);
  assert.equal(fresh.images[0].filename, "stale.png");
  assert.ok(media.length > 0);
  const late = frames.find(f => f.prompt_id === "undated");
  assert.equal(late.recoveryOutcome, "success");
  assert.equal(late.recoveredAgeMs, null);
  assert.equal(late.finishedAt, null);
});

test("#2272 a remaining cancellation keeps its exact key when the first send is refused", async () => {
  let online = false;
  const { frames, tracker, add, sweep } = fixture({ accepts: () => online });
  const key = add("cancelled");
  await sweep(() => history("interrupted"));
  assert.equal(tracker.isSettled("cancelled"), false);
  online = true;
  await sweep(() => history("interrupted"));
  assert.equal(frames.length, 1);
  assert.equal(frames[0].completion_key, key);
  assert.equal(frames[0].recoveryOutcome, "interrupted");
  assert.ok(tracker.acknowledgeDelivery("cancelled", key));
  assert.equal(tracker.hasPending(), false);
});
