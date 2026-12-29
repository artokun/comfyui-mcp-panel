// A CivitAI token saved in the API Keys card did nothing for the CivitAI browser.
//
// The browser's download route runs inside ComfyUI and authenticates with one thing
// only: the browser's OAuth sign-in, stored on the ComfyUI host. The saved token
// lives with the comfyui-mcp orchestrator, on a different machine when ComfyUI is
// remote, and never reached that route — so a gated workflow file answered "sign in
// to CivitAI" to a user who had already saved a valid token, and on a remote
// ComfyUI without --enable-cors-header that sign-in cannot complete (panel#2044).
//
// Now a 401/403 from the route is followed by a request to the orchestrator, which
// downloads the file with the saved token on its own machine and returns the bytes.
// These pin the request's contract and that the modal is actually wired to it.
//
// Every credential-shaped value here is fake. No token is ever sent by the panel in
// this flow at all — that absence is one of the things asserted.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  CIVITAI_FILE_ACK_MS,
  CIVITAI_FILE_RESULT_MS,
  CivitaiFileError,
  bytesFromCivitaiFileReply,
  requestCivitaiFile,
  routeCivitaiFileFrame,
  savedTokenOutcome,
} from "../../web/js/lib/civitai-saved-token-file.js";

const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");

/** Timers fired by hand, so no test sleeps for a real budget. */
function manualTimers() {
  const armed = new Map();
  let next = 1;
  return {
    setTimer: (fn, ms) => {
      const id = next++;
      armed.set(id, { fn, ms });
      return id;
    },
    clearTimer: (id) => {
      armed.delete(id);
    },
    /** The one live timer: its delay, and a way to fire it. */
    live() {
      assert.equal(armed.size, 1, `expected exactly one live timer, found ${armed.size}`);
      const [[id, t]] = armed;
      return { ms: t.ms, fire: () => { armed.delete(id); t.fn(); } };
    },
    count: () => armed.size,
  };
}

function start(overrides = {}) {
  const pending = new Map();
  const sent = [];
  const timers = manualTimers();
  const promise = requestCivitaiFile({
    pending,
    cid: "cf-1",
    tabId: "tab-a",
    send: (frame) => sent.push(frame),
    file: { versionId: 4242, type: "Archive", format: "Other" },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    ...overrides,
  });
  // A rejection asserted later must not surface as an unhandled rejection first.
  promise.catch(() => {});
  return { pending, sent, timers, promise };
}

const b64 = (text) => Buffer.from(text, "utf8").toString("base64");

test("the request names the file and nothing else — no credential leaves the panel", () => {
  const { sent } = start();
  assert.deepEqual(sent, [
    { type: "civitai_file", tab_id: "tab-a", cid: "cf-1", version_id: 4242, file_type: "Archive", format: "Other" },
  ]);
  const wire = JSON.stringify(sent[0]).toLowerCase();
  for (const word of ["token", "authorization", "bearer", "api_key", "secret"]) {
    assert.equal(wire.includes(word), false, `the request frame carries "${word}"`);
  }
});

test("optional file selectors are left out rather than sent empty", () => {
  const { sent } = start({ file: { versionId: "77" } });
  assert.deepEqual(sent, [{ type: "civitai_file", tab_id: "tab-a", cid: "cf-1", version_id: 77 }]);
});

test("acknowledged and answered: resolves the file's bytes and leaves nothing behind", async () => {
  const { pending, timers, promise } = start();
  assert.equal(timers.live().ms, CIVITAI_FILE_ACK_MS, "the first clock is the short receipt clock");

  assert.equal(routeCivitaiFileFrame(pending, { type: "civitai_file_ack", cid: "cf-1" }, timers.clearTimer), true);
  assert.equal(timers.live().ms, CIVITAI_FILE_RESULT_MS, "a receipt swaps in the long download clock");

  const reply = { type: "civitai_file_result", cid: "cf-1", ok: true, data_base64: b64('{"nodes":[]}'), bytes: 12 };
  assert.equal(routeCivitaiFileFrame(pending, reply, timers.clearTimer), true);

  const bytes = await promise;
  assert.ok(bytes instanceof Uint8Array);
  assert.equal(new TextDecoder().decode(bytes), '{"nodes":[]}');
  assert.equal(pending.size, 0, "the request is still registered after its reply");
  assert.equal(timers.count(), 0, "a timer outlived the request");
});

test("no receipt means an orchestrator that cannot do this: fails fast as `unsupported`", async () => {
  // An older comfyui-mcp drops the unknown frame silently. Waiting the whole download
  // timeout for it would hold the user two minutes before the sign-in advice appears.
  const { pending, timers, promise } = start();
  timers.live().fire();
  await assert.rejects(promise, (e) => e instanceof CivitaiFileError && e.code === "unsupported");
  assert.equal(pending.size, 0);
  assert.ok(CIVITAI_FILE_ACK_MS <= 10000, "the receipt clock must stay short enough to be a fast failure");
  assert.ok(CIVITAI_FILE_RESULT_MS > CIVITAI_FILE_ACK_MS, "the download clock must be the longer of the two");
});

test("acknowledged but never answered is a `timeout`, not `unsupported`", async () => {
  const { pending, timers, promise } = start();
  routeCivitaiFileFrame(pending, { type: "civitai_file_ack", cid: "cf-1" }, timers.clearTimer);
  timers.live().fire();
  await assert.rejects(promise, (e) => e instanceof CivitaiFileError && e.code === "timeout");
  assert.equal(pending.size, 0);
});

test("a duplicate receipt does not restart the download clock", () => {
  const { pending, timers } = start();
  routeCivitaiFileFrame(pending, { type: "civitai_file_ack", cid: "cf-1" }, timers.clearTimer);
  routeCivitaiFileFrame(pending, { type: "civitai_file_ack", cid: "cf-1" }, timers.clearTimer);
  assert.equal(timers.count(), 1, "a second receipt armed a second timer");
});

test("a reply without a receipt still completes the request", async () => {
  // Frame order is the orchestrator's to keep, not something to depend on.
  const { pending, timers, promise } = start();
  routeCivitaiFileFrame(
    pending,
    { type: "civitai_file_result", cid: "cf-1", ok: true, data_base64: b64("ok") },
    timers.clearTimer,
  );
  assert.equal(new TextDecoder().decode(await promise), "ok");
  assert.equal(timers.count(), 0);
});

test("a refusal carries the orchestrator's code, status and words", async () => {
  const { pending, timers, promise } = start();
  routeCivitaiFileFrame(
    pending,
    { type: "civitai_file_result", cid: "cf-1", ok: false, code: "no_token", status: 401, error: "no CivitAI token is saved" },
    timers.clearTimer,
  );
  await assert.rejects(promise, (e) => {
    assert.ok(e instanceof CivitaiFileError);
    assert.equal(e.code, "no_token");
    assert.equal(e.status, 401);
    assert.equal(e.message, "no CivitAI token is saved");
    return true;
  });
});

test("a send that throws rejects at once and registers nothing", async () => {
  const { pending, timers, promise } = start({
    send: () => {
      throw new Error("socket closed");
    },
  });
  await assert.rejects(promise, /socket closed/);
  assert.equal(pending.size, 0);
  assert.equal(timers.count(), 0);
});

test("the bridge client's own drain can fail the request (a dropped socket)", async () => {
  // The client rejects every pending entry with a plain Error on close. The entry
  // registered here must work with that drain as-is: a timer to clear, a reject to call.
  const { pending, promise } = start();
  const entry = pending.get("cf-1");
  assert.equal(typeof entry.reject, "function");
  assert.notEqual(entry.timer, null);
  entry.reject(new Error("bridge connection lost"));
  await assert.rejects(promise, /bridge connection lost/);
});

test("frames that are not ours are left for the other handlers", () => {
  const pending = new Map();
  assert.equal(routeCivitaiFileFrame(pending, { type: "tool_result", cid: "ct-1" }), false);
  assert.equal(routeCivitaiFileFrame(pending, { type: "civitai_file_result" }), false, "no cid, not routable");
  assert.equal(routeCivitaiFileFrame(pending, null), false);
  // Ours, but late (the request already timed out): consumed, and harmless.
  assert.equal(routeCivitaiFileFrame(pending, { type: "civitai_file_result", cid: "gone", ok: true }), true);
  assert.equal(routeCivitaiFileFrame(pending, { type: "civitai_file_ack", cid: "gone" }), true);
});

test("a reply that claims success without usable bytes is an error, never an empty file", () => {
  assert.throws(() => bytesFromCivitaiFileReply({ ok: true }), (e) => e.code === "http_error");
  assert.throws(() => bytesFromCivitaiFileReply({ ok: true, data_base64: "@@not base64@@" }), CivitaiFileError);
  assert.throws(() => bytesFromCivitaiFileReply(undefined), (e) => e.code === "http_error");
});

test("each failure maps to the advice that fits it", () => {
  assert.equal(savedTokenOutcome(new CivitaiFileError("unsupported", "x")), "unsupported");
  assert.equal(savedTokenOutcome(new CivitaiFileError("no_token", "x")), "no_token");
  assert.equal(savedTokenOutcome(new CivitaiFileError("token_withheld", "x")), "token_withheld");
  assert.equal(savedTokenOutcome(new CivitaiFileError("signin_refused", "x")), "signin_refused");
  assert.equal(savedTokenOutcome(new CivitaiFileError("auth_required", "x")), "refused");
  for (const code of ["too_large", "http_error", "unreachable", "disabled", "bad_request", "timeout"]) {
    assert.equal(savedTokenOutcome(new CivitaiFileError(code, "x")), "failed", code);
  }
  // A dropped bridge mid-request (plain Error) is a failure to report, not a reason
  // to claim the orchestrator is too old.
  assert.equal(savedTokenOutcome(new Error("bridge connection lost")), "failed");
  assert.equal(savedTokenOutcome(undefined), "failed");
});

// ── wiring, pinned on the shipped sources ─────────────────────────────────────
// The module above is only worth anything if the modal calls it and the bridge
// client routes its frames. Both live in files that need a DOM to import, so the
// join is asserted on their text.

test("the modal asks comfyui-mcp before telling the user what is missing", () => {
  const ui = read("web/js/cmcp-civitai-ui.js");
  const at = ui.indexOf("async function loadVersionWorkflow(");
  assert.ok(at > -1, "loadVersionWorkflow moved or was renamed — re-point this test");
  const body = ui.slice(at, at + 1800);
  const fallback = body.indexOf("downloadThroughBridge(version, file, setStatus)");
  assert.ok(fallback > -1, "a 401/403 no longer falls back to comfyui-mcp");
  assert.ok(
    body.indexOf("e.status !== 401 && e.status !== 403 && e.code !== \"redirected\"") < fallback,
    "the fallback must be reserved for a file that this browser may not read",
  );
  assert.ok(ui.includes("ctx.civitaiFile(version.id, file)"), "the modal no longer asks the bridge");
  // Advice that names where the token goes must name the API Keys card by its own
  // translated label, never a Settings entry.
  const report = ui.slice(ui.indexOf("function reportBridgeDownload("), at);
  assert.ok(report.includes('tr("panel.api_keys", "API Keys")'));
  assert.equal(/Set CivitAI token|panel\.set_civitai_token/.test(ui), false, "the modal names the removed Settings button");
});

test("the bridge client sends the request and routes both of its frames", () => {
  const panel = read("web/js/comfyui-mcp-panel.js");
  assert.ok(panel.includes("if (routeCivitaiFileFrame(pendingCalls, msg)) return;"), "inbound frames are not routed");
  assert.ok(panel.includes("civitaiFile(versionId, file) {"), "the client method is gone");
  assert.ok(
    panel.includes("civitaiFile: (versionId, file) =>"),
    "the side-panel context no longer exposes the request to the CivitAI tab",
  );
  // With no bridge at all the modal must get `unsupported`, so it gives the
  // advice instead of a download error.
  const ctxAt = panel.indexOf("civitaiFile: (versionId, file) =>");
  assert.ok(panel.slice(ctxAt, ctxAt + 300).includes('new CivitaiFileError("unsupported"'));
});
