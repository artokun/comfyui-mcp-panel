import { test } from "node:test";
import assert from "node:assert/strict";
import { guardTerminalProgress } from "../../web/js/lib/terminal-progress.js";

function fixture() {
  const frames = [];
  const api = {
    dispatchCustomEvent(...args) {
      assert.equal(this, api);
      frames.push(args);
      return false;
    },
  };
  guardTerminalProgress(api);
  return { api, frames };
}

const job = { prompt_id: "p" };
const late = { ...job, nodes: { "1": { ...job, state: "running", value: 36 } } };

for (const end of ["execution_interrupted", "execution_success", "execution_error"]) {
  test("#2179 stale progress after " + end + " cannot replace a new job", () => {
    const { api, frames } = fixture();
    const send = api.dispatchCustomEvent.bind(api);
    assert.equal(send(end, job), false);
    send("reconnecting");
    send("reconnected");
    send("execution_start", { prompt_id: "q" });
    assert.equal(send("progress", { ...job, value: 36 }), true);
    assert.equal(send("progress_state", late), true);
    assert.equal(frames.length, 4);
    assert.equal(send("progress", { prompt_id: "q", value: 15 }), false);
    // A new authoritative start supersedes even a terminal id.
    send("execution_start", job);
    assert.equal(send("progress_state", late), false);
    assert.equal(frames.length, 7);
  });
}

test("#2179 incomplete, mixed, cleanup and unrelated events still reach native listeners", () => {
  const { api, frames } = fixture();
  api.dispatchCustomEvent("execution_interrupted", job);
  for (const args of [
    ["progress", { value: 17 }],
    ["progress", { prompt_id: "p2" }, "extra"],
    ["progress_state", { ...job, nodes: {} }],
    ["progress_state", { ...job, nodes: { ...late.nodes, other: { prompt_id: "q" } } }],
    ["progress_state", { ...job, nodes: { 1: { value: 81 } } }],
    ["progress_state", { ...job, nodes: null }],
    ["progress_state", { nodes: late.nodes }],
    ["execution_error", job],
    ["executed", job],
    ["status", null],
  ]) {
    assert.equal(api.dispatchCustomEvent(...args), false);
    assert.deepEqual(frames.at(-1), args);
  }
});

test("#2179 filtering is installed once per API, bounded and independent across connections", () => {
  const { api } = fixture();
  const previous = api.dispatchCustomEvent;
  guardTerminalProgress(api);
  assert.equal(api.dispatchCustomEvent, previous);
  assert.doesNotThrow(() => guardTerminalProgress({}));
  api.dispatchCustomEvent("execution_interrupted", job);
  assert.equal(fixture().api.dispatchCustomEvent("progress", job), false);
  for (let id = 0; id < 256; id++) api.dispatchCustomEvent("execution_success", { prompt_id: String(id) });
  assert.equal(api.dispatchCustomEvent("progress", job), false);
  assert.equal(api.dispatchCustomEvent("progress", { prompt_id: "255" }), true);
});
