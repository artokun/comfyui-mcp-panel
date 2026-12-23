import assert from "node:assert/strict";
import test from "node:test";
import { requestLocalReturn, routeLocalReturnFrame } from "../../web/js/lib/civitai-local-return.js";

function ask({ send } = {}) {
  const pending = new Map();
  const sent = [];
  const addresses = [];
  const timers = [];
  const result = requestLocalReturn({
    pending, cid: "cr-1", tabId: "tab-a",
    send: send ?? ((frame) => sent.push(frame)),
    onAddress: (address) => addresses.push(address),
    setTimer: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
    clearTimer: (t) => { if (t) t.cleared = true; },
  });
  return { pending, sent, addresses, timers, result };
}
const ready = { type: "civitai_return_ready", cid: "cr-1", ok: true, port: 45678 };

test("a ready receiver gives its port, forwards the address, and closes once", async () => {
  const { pending, sent, addresses, timers, result } = ask();
  assert.deepEqual(sent, [{ type: "civitai_return", tab_id: "tab-a", cid: "cr-1" }]);
  assert.equal(routeLocalReturnFrame(pending, ready), true);
  const catcher = await result;
  assert.equal(catcher.port, 45678);
  assert.equal(timers[0].cleared, true);
  routeLocalReturnFrame(pending, { type: "civitai_return_address", cid: "cr-1", address: "http://127.0.0.1:45678/x" });
  assert.deepEqual(addresses, ["http://127.0.0.1:45678/x"]);
  catcher.stop();
  assert.equal(pending.size, 0);
  assert.deepEqual(sent.at(-1), { type: "civitai_return_stop", tab_id: "tab-a", cid: "cr-1" });
  routeLocalReturnFrame(pending, { type: "civitai_return_address", cid: "cr-1", address: "late" });
  assert.equal(addresses.length, 1);
});

test("an old comfyui-mcp, a refusal, a dropped socket and a failed send all mean paste", async () => {
  const silent = ask();
  silent.timers[0].fn();
  assert.equal(await silent.result, null);
  const refused = ask();
  routeLocalReturnFrame(refused.pending, { ...ready, ok: false });
  assert.equal(await refused.result, null);
  const dropped = ask();
  dropped.pending.get("cr-1").reject(new Error("bridge closed"));
  assert.equal(await dropped.result, null);
  const unsent = ask({ send() { throw new Error("closed"); } });
  assert.equal(await unsent.result, null);
  for (const { pending } of [silent, refused, dropped, unsent]) assert.equal(pending.size, 0);
});

test("other frames are left for the rest of the panel", () => {
  assert.equal(routeLocalReturnFrame(new Map(), { type: "say", cid: "cr-1" }), false);
  assert.equal(routeLocalReturnFrame(new Map(), { type: "civitai_return_ready" }), false);
  assert.equal(routeLocalReturnFrame(new Map(), ready), true, "a stale reply is still ours");
});
