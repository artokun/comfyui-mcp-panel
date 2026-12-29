// #2044. The return and its redemption are comfyui-mcp's part. Exercise the browser half
// here without opening a window or waiting ten minutes.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { CivitaiBridgeError } from "../../web/js/lib/civitai-bridge.js";
import { signInToCivitai } from "../../web/js/lib/civitai-login.js";

const ui = readFileSync(new URL("../../web/js/cmcp-civitai-ui.js", import.meta.url), "utf8");
const en = JSON.parse(readFileSync(new URL("../../locales/en/main.json", import.meta.url), "utf8"));
const authorize = "https://auth.civitai.com/api/auth/oauth/authorize?state=fixture";

function fixture({ start, status, complete } = {}) {
  let time = 0;
  const calls = [];
  const controller = new AbortController();
  const popup = {
    opener: {}, closed: false,
    location: { replace(url) { popup.url = url; } },
    close() { this.closed = true; },
  };
  const request = async (op, fields) => {
    calls.push([op, fields]);
    if (op === "signin_start") return start ? start() : { attempt: "attempt-id", authorize_url: authorize };
    if (op === "status") return status ? status() : { signed_in: false, pending: true };
    if (op === "signin_complete" && complete) return complete();
    return {};
  };
  const run = (overrides = {}) => signInToCivitai(request, popup, {
    signal: controller.signal, now: () => time, wait: async (ms) => { time += ms; }, ...overrides,
  });
  return { request, popup, calls, controller, run };
}
const cancelled = (attempt) => ["signin_cancel", { attempt }];

test("the signed-in answer completes the matching attempt without passing tokens to the window", async () => {
  const { popup, calls, run } = fixture({ status: () => ({ signed_in: true, refreshable: true }) });
  assert.deepEqual(await run({ staySignedIn: true }), { status: "signed_in", refreshable: true });
  assert.equal(popup.opener, null);
  assert.equal(popup.url, authorize);
  assert.equal(popup.closed, true);
  assert.deepEqual(calls, [["signin_start", { stay_signed_in: true }], ["status", { attempt: "attempt-id" }]]);
});

test("session-only is the default, and a pending request can survive a failed poll", async () => {
  let reads = 0;
  const { calls, run } = fixture({ status: async () => {
    if (++reads === 1) throw new CivitaiBridgeError("not_connected");
    return { signed_in: true, refreshable: false };
  } });
  assert.deepEqual(await run(), { status: "signed_in", refreshable: false });
  assert.deepEqual(calls[0][1], { stay_signed_in: false });
  assert.equal(reads, 2);
});

test("the ten-minute deadline is reachable even when every status read rejects", async () => {
  for (const status of [undefined, () => { throw new CivitaiBridgeError("timeout"); }]) {
    const { calls, popup, run } = fixture({ status });
    assert.equal((await run()).status, "timeout");
    assert.equal(calls.filter(([op]) => op === "status").length, 300);
    assert.deepEqual(calls.at(-1), cancelled("attempt-id"));
    assert.equal(popup.closed, true);
  }
});

test("closing the view during a status read suppresses a late success", async () => {
  const { controller, calls, run } = fixture({ status: () => {
    controller.abort();
    return { signed_in: true };
  } });
  assert.equal((await run()).status, "cancelled");
  assert.deepEqual(calls.at(-1), cancelled("attempt-id"));
});

test("an ended attempt stops immediately, without reporting unobserved causes", async () => {
  const { run, calls } = fixture({ status: () => ({ signed_in: false, pending: false }) });
  assert.deepEqual(await run(), { status: "failed", reason: "ended" });
  assert.equal(calls.length, 3);
});

test("the popup must open before an attempt is created, and cannot visit an arbitrary host", async () => {
  const { request, controller, calls } = fixture();
  assert.deepEqual(await signInToCivitai(request, null, { signal: controller.signal }), { status: "blocked" });
  assert.equal(calls.length, 0);
  for (const url of ["http://auth.civitai.com/api/auth/oauth/authorize", "https://example.com", "javascript:void(0)",
    "https://auth.civitai.com/other", "https://me@auth.civitai.com/api/auth/oauth/authorize", undefined]) {
    const { run, popup, calls: made } = fixture({ start: () => ({ attempt: "test", authorize_url: url }) });
    assert.equal((await run()).status, "failed");
    assert.equal(popup.url, undefined);
    assert.equal(popup.closed, true);
    assert.deepEqual(made.at(-1), cancelled("test"));
  }
});

test("a start that comfyui-mcp refuses keeps its reason", async () => {
  for (const code of ["unsupported", "not_connected", "timeout", "no_callback", "storage", "disabled"]) {
    const { run, popup } = fixture({ start: () => { throw new CivitaiBridgeError(code); } });
    const result = await run();
    assert.equal(result.status, "failed");
    assert.equal(result.error.code, code);
    assert.equal(popup.url, undefined);
    assert.equal(popup.closed, true);
  }
});

test("a pasted address goes to its own attempt, and a wrong one says so", async () => {
  let complete;
  const { calls, run } = fixture();
  await run({ onStarted: (fn) => { complete = fn; } });
  await complete("127.0.0.1:5000/x?code=a");
  assert.deepEqual(calls.at(-1), ["signin_complete", { attempt: "attempt-id", address: "127.0.0.1:5000/x?code=a" }]);

  const other = fixture({ complete: () => { throw new CivitaiBridgeError("wrong_address", true); } });
  await other.run({ onStarted: (fn) => { complete = fn; } });
  await assert.rejects(complete("wrong"), (e) => e.code === "wrong_address" && /not from this sign-in/.test(e.message));
});

test("#2044 the timeout message points to the comfyui-mcp computer and keeps the translated download card distinction", () => {
  const message = en.comfyuiMcpPanel.civitai_ui.sign_in_not_completed;
  assert.match(message, /127\.0\.0\.1/);
  assert.match(message, /\{card\} cannot sign the browser in/);
  assert.doesNotMatch(message, /enable-cors-header|403|API Keys|Set CivitAI token/);
  assert.ok(ui.includes(message));
  const start = ui.indexOf("civitai_ui.sign_in_not_completed");
  assert.ok(start > 0);
  assert.match(ui.slice(start, start + 650), /card: tr\("panel.api_keys"/);
});

// A busy comfyui-mcp: with real timers, because the limits under test are real ones.
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("a start and a status answered after 15 s still sign in, and say that it is slow", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const after = (ms, value) => new Promise((resolve) => setTimeout(() => resolve(value), ms));
  const said = [];
  const { popup } = fixture();
  const request = (op) => (op === "signin_start"
    ? after(15000, { attempt: "a", authorize_url: authorize })
    : after(15000, { signed_in: true, refreshable: true }));
  const done = signInToCivitai(request, popup, {
    signal: new AbortController().signal, now: () => 0, onSlow: (slow) => said.push(slow),
  });
  for (let s = 0; s < 40; s++) { t.mock.timers.tick(1000); await settle(); }
  assert.deepEqual(await done, { status: "signed_in", refreshable: true });
  assert.deepEqual(said, [true, false, true, false]);
});

test("cancelling a start that is still unanswered returns at once, and retires it when it arrives", async () => {
  let answer;
  const { calls, controller, popup, run } = fixture({ start: () => new Promise((resolve) => { answer = resolve; }) });
  const done = run();
  await settle();
  controller.abort();
  assert.equal((await done).status, "cancelled");
  assert.equal(popup.closed, true);
  assert.equal(calls.length, 1);

  // Sent now, the late first start would end this one in comfyui-mcp.
  const next = fixture({ status: () => ({ signed_in: true }) });
  const second = next.run();
  await settle();
  assert.equal(next.calls.length, 0);
  answer({ attempt: "late", authorize_url: authorize });
  assert.equal((await second).status, "signed_in");
  assert.deepEqual(calls.at(-1), cancelled("late"));
});

test("every window loses its link to this page before CivitAI loads in it", async (t) => {
  const { signInWindow } = await import("../../web/js/lib/civitai-login.js");
  const loads = [];
  let cut = true;
  const open = () => {
    let opener = {};
    return {
      closed: false, focus() {},
      get opener() { return opener; },
      set opener(value) { if (!cut) throw new Error("refused"); opener = value; },
      document: {
        createElement: () => ({ click() { loads.push([this.href, opener, this.rel]); } }),
        body: { append() {} },
      },
    };
  };
  globalThis.window = { open };
  t.after(() => { delete globalThis.window; });
  const popup = signInWindow("Opening");
  assert.equal(popup.open(), true);
  assert.deepEqual(loads, []);
  popup.location.replace(authorize);
  popup.show(); // the same sign-in in a new window
  assert.deepEqual(loads, [[authorize, null, "noreferrer"], [authorize, null, "noreferrer"]]);
  cut = false; // a link that cannot be cut means no CivitAI
  popup.show();
  assert.equal(loads.length, 2);
});
