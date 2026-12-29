import test from "node:test";
import assert from "node:assert/strict";
import { RecoverSaveError, requestRecoverSave, routeRecoverSaveFrame } from "../../web/js/lib/workflow-recover-save.js";
import { writeWithSameOriginRetry } from "../../web/js/lib/save-route-retry.js";

function setup({ send, comfyUser = "" } = {}) {
  const sent = [];
  const timers = [];
  const pending = new Map();
  const done = requestRecoverSave({
    pending, cid: "c", tabId: "t",
    send: send ?? ((frame) => sent.push(frame)),
    save: { path: "workflows/a.json", baselineSha256: "h", graphJson: "{}", comfyUser },
    setTimer: (run, ms) => { const timer = { run, ms }; timers.push(timer); return timer; },
    clearTimer: (timer) => { if (timer) timer.off = true; },
  });
  const route = (type, more) => routeRecoverSaveFrame(pending, { type, cid: "c", ...more }, (timer) => { timer.off = true; });
  return { sent, timers, pending, done, route };
}
const code = (wanted) => (err) => err instanceof RecoverSaveError && err.code === wanted;

test("a confirmed save resolves and leaves nothing waiting", async () => {
  const s = setup({ comfyUser: "u" });
  assert.deepEqual(s.sent, [{
    type: "workflow_recover_save", tab_id: "t", cid: "c", path: "workflows/a.json",
    baseline_sha256: "h", graph_json: "{}", comfy_user: "u",
  }]);
  assert.equal(s.route("workflow_recover_save_ack"), true);
  assert.equal(s.route("workflow_recover_save_result", { ok: true }), true);
  await s.done;
  assert.equal(s.pending.size, 0);
  assert.ok(s.timers.every((timer) => timer.off));
});

test("without a user the request names none", () => {
  assert.equal("comfy_user" in setup().sent[0], false);
});

test("no receipt: an older comfyui-mcp, and the message says to update it", async () => {
  const s = setup();
  s.timers[0].run();
  await assert.rejects(s.done, (err) => code("unsupported")(err) && /update comfyui-mcp/.test(err.message) && /Export/.test(err.message));
  assert.equal(s.pending.size, 0);
  assert.equal(s.route("workflow_recover_save_result", { ok: true }), true); // late: ignored
});

test("a receipt without a result is slow, not old", async () => {
  const s = setup();
  s.route("workflow_recover_save_ack");
  assert.equal(s.timers[0].off, true);
  s.timers[1].run();
  await assert.rejects(s.done, code("timeout"));
});

test("a refusal, a lost connection and a failed send each say so", async () => {
  const refused = setup();
  refused.route("workflow_recover_save_result", { ok: false, code: "changed" });
  await assert.rejects(refused.done, code("changed"));
  const unknown = setup();
  unknown.route("workflow_recover_save_result", { ok: false, code: "new-code" });
  await assert.rejects(unknown.done, /but couldn't\./);
  const dropped = setup();
  dropped.pending.get("c").reject(new Error("closed"));
  await assert.rejects(dropped.done, code("not_connected"));
  await assert.rejects(setup({ send() { throw new Error("closed"); } }).done, code("not_connected"));
});

test("every reason has its own sentence", () => {
  const general = new RecoverSaveError("new-code").message;
  const codes = [
    "unsupported", "not_connected", "timeout", // the panel's own
    "bad_request", "too_large", "other_comfyui", "not_found", "changed", "refused", "unreachable", "not_confirmed",
  ];
  const said = codes.map((name) => new RecoverSaveError(name).message);
  assert.equal(new Set([general, ...said]).size, codes.length + 1);
  // It may never have been connected, so this must not say that a connection was lost.
  assert.match(new RecoverSaveError("not_connected").message, /needs a working connection to comfyui-mcp, and there wasn't one/);
});

test("says to reload the page after exporting, only when comfyui-mcp is on another ComfyUI", () => {
  assert.match(new RecoverSaveError("other_comfyui").message, /File > Export\. Then reload the ComfyUI page/);
  for (const name of ["changed", "refused", "timeout", "not_connected"]) {
    assert.doesNotMatch(new RecoverSaveError(name).message, /reload/);
  }
});

test("other frames are left to the next reader", () => {
  assert.equal(routeRecoverSaveFrame(new Map(), { type: "tool_result", cid: "c" }), false);
  assert.equal(routeRecoverSaveFrame(new Map(), { type: "workflow_recover_save_ack" }), false);
});

for (const [state, says] of [["missed", true], ["unknown", false]]) {
  test(`the save's error carries the reason, and claims the old file only when it was read: ${state}`, async () => {
    let probes = 0;
    const failure = await writeWithSameOriginRetry(async () => { throw new TypeError("Failed to fetch"); }, {
      afterRestartConfirmTimeout: false,
      probe: async () => (++probes <= 3 ? "missed" : state),
      canRetry: () => true,
      recoverMissed: async () => { throw new RecoverSaveError("unsupported"); },
    }).then(() => null, (err) => err);
    assert.match(failure.recovery, /update comfyui-mcp/);
    assert.equal(/still holds the version from before/.test(failure.recovery), says);
  });
}
