// The CivitAI tab's sign-in and private calls over the bridge.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  cannotAsk, CIVITAI_ACK_MS, CivitaiBridgeError, requestCivitai, routeCivitaiRequestFrame,
} from "../../web/js/lib/civitai-bridge.js";

function harness() {
  const pending = new Map();
  const sent = [];
  const timers = new Map();
  let last = 0;
  const clearTimer = (id) => timers.delete(id);
  const ask = (op, fields, over = {}) => {
    const work = requestCivitai({
      pending, cid: `cq-${sent.length}`, tabId: "tab", send: (frame) => sent.push(frame), op, fields,
      setTimer: (fn, ms) => { timers.set(++last, { fn, ms }); return last; }, clearTimer, ...over,
    });
    work.catch(() => {});
    return work;
  };
  const route = (msg) => routeCivitaiRequestFrame(pending, msg, clearTimer);
  const clock = () => [...timers.values()].map((t) => t.ms);
  const expire = () => { for (const { fn } of [...timers.values()]) fn(); };
  return { pending, sent, ask, route, clock, expire };
}

test("the frame names the operation, and its fields can't replace the envelope", async () => {
  const { sent, ask, route, pending, clock } = harness();
  const work = ask("api", { call: "image.getInfinite", input: { json: { a: 1 } }, type: "other", cid: "other", op: "signout" });
  assert.deepEqual(sent, [{ type: "civitai_request", tab_id: "tab", cid: "cq-0", op: "api", call: "image.getInfinite", input: { json: { a: 1 } } }]);
  assert.deepEqual(clock(), [CIVITAI_ACK_MS]);
  assert.equal(route({ type: "civitai_request_ack", cid: "cq-0" }), true);
  assert.equal(route({ type: "civitai_request_result", cid: "cq-0", ok: true, status: 404, body: "x" }), true);
  assert.equal((await work).status, 404, "CivitAI's own refusal is a result");
  assert.equal(pending.size, 0);
  assert.deepEqual(clock(), []);
});

test("no receipt: an older comfyui-mcp or a busy one, and the sentence claims neither", async () => {
  const { ask, expire, pending } = harness();
  const work = ask("status");
  expire();
  await assert.rejects(work, { code: "unsupported", retryable: false, message: /did not answer.*may be busy, or older/ });
  assert.equal(pending.size, 0);
});

test("after the receipt each operation has its own time, which a second receipt does not extend", async () => {
  for (const [op, ms] of [["api", 15000], ["status", 60000], ["signin_start", 20000], ["signin_complete", 45000], ["signin_cancel", 20000], ["signout", 20000]]) {
    const { ask, route, clock, expire } = harness();
    const work = ask(op);
    route({ type: "civitai_request_ack", cid: "cq-0" });
    route({ type: "civitai_request_ack", cid: "cq-0" });
    assert.deepEqual(clock(), [ms], op);
    expire();
    await assert.rejects(work, { code: "timeout", retryable: true });
  }
});

test("a change that was sent and never answered may have been made, also without a receipt", async () => {
  for (const call of ["reaction.toggle", "collection.saveItem", "collection.upsert"]) {
    for (const [receipt, end] of [[true, "expire"], [true, "drop"], [false, "expire"], [false, "drop"]]) {
      const { ask, route, expire, pending } = harness();
      const work = ask("api", { call, input: {} });
      if (receipt) route({ type: "civitai_request_ack", cid: "cq-0" });
      if (end === "expire") expire(); else pending.get("cq-0").reject(new Error("bridge connection lost"));
      await assert.rejects(work, { code: "not_confirmed", retryable: false });
    }
  }
  const { ask } = harness();
  const work = ask("api", { call: "reaction.toggle", input: {} }, { send() { throw new Error("closed"); } });
  await assert.rejects(work, { code: "not_connected" }, "never sent, so never made");
});

test("a lost connection and a failing socket are not_connected", async () => {
  const lost = harness();
  const work = lost.ask("status");
  lost.pending.get("cq-0").reject(new Error("bridge connection lost"));
  await assert.rejects(work, { code: "not_connected", retryable: true });
  const { ask, pending } = harness();
  await assert.rejects(ask("status", {}, { send() { throw new Error("closed"); } }), { code: "not_connected" });
  assert.equal(pending.size, 0);
});

test("every code has its own English sentence, and an unknown one still has one", async () => {
  const codes = ["bad_request", "disabled", "not_signed_in", "not_confirmed", "unreachable", "redirected", "too_large",
    "wrong_address", "signin_failed", "no_callback", "replaced", "other_comfyui", "storage", "unsupported", "not_connected", "timeout"];
  const sentences = codes.map((code) => new CivitaiBridgeError(code).message);
  assert.equal(new Set(sentences).size, codes.length);
  for (const text of sentences) assert.match(text, /^[^{}]{15,}\.$/, text);
  assert.match(new CivitaiBridgeError("unsupported").message, /update comfyui-mcp/);
  assert.match(new CivitaiBridgeError("not_connected").message,
    /Search in pictures, favorites, likes, generation data and sign-in need a connection to comfyui-mcp\. Browsing works without/);
  assert.ok(new CivitaiBridgeError("something new").message);

  const { ask, route } = harness();
  const work = ask("signin_complete");
  route({ type: "civitai_request_result", cid: "cq-0", ok: false, code: "wrong_address", retryable: true });
  await assert.rejects(work, { code: "wrong_address", retryable: true });
});

test("the sheet offers no sign-in only when comfyui-mcp can't be asked at all", () => {
  for (const code of ["not_connected", "unsupported", "disabled", "other_comfyui"]) assert.equal(cannotAsk(new CivitaiBridgeError(code)), true, code);
  for (const code of ["timeout", "unreachable", "storage"]) assert.equal(cannotAsk(new CivitaiBridgeError(code)), false, code);
  assert.equal(cannotAsk(null), false);
});

test("other frames are left alone, and a late answer is taken and dropped", () => {
  const { route } = harness();
  for (const msg of [null, {}, { type: "civitai_request_result" }, { type: "civitai_file_ack", cid: "a" }]) assert.equal(route(msg), false);
  for (const type of ["civitai_request_ack", "civitai_request_result"]) assert.equal(route({ type, cid: "gone" }), true);
});

test("WIRING: the panel remembers an older comfyui-mcp per socket and tells the tab about a new connection", () => {
  const panel = readFileSync(new URL("../../web/js/comfyui-mcp-panel.js", import.meta.url), "utf8");
  const at = panel.indexOf("async civitaiRequest(op, fields) {");
  const body = panel.slice(at, panel.indexOf("civitaiFile(versionId, file) {", at));
  assert.match(body, /if \(asked === civitaiTooOld\) throw new CivitaiBridgeError\("unsupported"\);/);
  assert.match(body, /if \(e\.code === "unsupported"\) civitaiTooOld = asked;/);
  assert.match(body, /send: sendRequestFrame,/);
  assert.match(panel, /if \(routeCivitaiRequestFrame\(pendingCalls, msg\)\) \{\s*civitaiTooOld = null;/);
  assert.match(panel, /if \(state === "connected"\) for \(const told of bridgeConnected\) told\(\);/);
  const ui = readFileSync(new URL("../../web/js/cmcp-civitai-ui.js", import.meta.url), "utf8");
  assert.match(ui, /ctx\.onBridgeConnected\?\.\(onBridgeConnected\)/);
});
