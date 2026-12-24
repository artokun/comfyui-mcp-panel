// #2044. The local listener is covered by test_civitai_oauth.py. Exercise
// the browser half here without opening a window or waiting four minutes.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { isLocalComfy, signInToCivitai } from "../../web/js/lib/civitai-login.js";

const ui = readFileSync(new URL("../../web/js/cmcp-civitai-ui.js", import.meta.url), "utf8");
const en = JSON.parse(readFileSync(new URL("../../locales/en/main.json", import.meta.url), "utf8"));
const authorize = "https://auth.civitai.com/api/auth/oauth/authorize?state=fixture";

function fixture({ start, status } = {}) {
  let time = 0;
  const calls = [];
  const controller = new AbortController();
  const popup = {
    opener: {}, closed: false,
    location: { replace(url) { popup.url = url; } },
    close() { this.closed = true; },
  };
  const api = {
    async fetchApi(path, opts) {
      calls.push({ path, ...opts });
      if (path.includes("/start")) {
        return start ? start() : Response.json({ attempt: "attempt-id", authorize_url: authorize });
      }
      if (path.includes("/status")) return status ? status() : Response.json({ pending: true });
      return Response.json({ ok: true });
    },
  };
  const run = (overrides = {}) => signInToCivitai(api, popup, {
    signal: controller.signal, now: () => time, wait: async (ms) => { time += ms; }, ...overrides,
  });
  return { api, popup, calls, controller, run };
}

test("the signed-in response completes the matching attempt without passing tokens to the window", async () => {
  const { popup, calls, run } = fixture({ status: () => Response.json({ signed_in: true, refreshable: true }) });
  assert.deepEqual(await run({ staySignedIn: true }), { status: "signed_in", refreshable: true });
  assert.equal(popup.opener, null);
  assert.equal(popup.url, authorize);
  assert.equal(popup.closed, true);
  assert.equal(calls[0].method, "POST");
  assert.match(calls[0].path, /start\?stay_signed_in=1$/);
  assert.match(calls[1].path, /status\?attempt=attempt-id$/);
  assert.equal(calls[1].cache, "no-store");
  assert.equal(calls.length, 2);
});

test("session-only is the default, and a pending request can survive a failed poll", async () => {
  let reads = 0;
  const { calls, run } = fixture({ status: async () => {
    if (++reads === 1) throw new Error("offline");
    return Response.json({ signed_in: true, refreshable: false });
  } });
  assert.deepEqual(await run(), { status: "signed_in", refreshable: false });
  assert.match(calls[0].path, /stay_signed_in=0$/);
  assert.equal(reads, 2);
});

test("the four-minute deadline is reachable even when every HTTP read rejects", async () => {
  for (const status of [undefined, () => { throw new Error("unreachable"); }]) {
    const { calls, popup, run } = fixture({ status });
    assert.equal((await run()).status, "timeout");
    assert.equal(calls.filter((c) => c.path.includes("/status")).length, 120);
    assert.match(calls.at(-1).path, /cancel\?attempt=attempt-id$/);
    assert.equal(calls.at(-1).method, "POST");
    assert.equal(popup.closed, true);
  }
});

test("closing the view during a status read suppresses a late success", async () => {
  const { controller, calls, run } = fixture({ status: () => {
    controller.abort();
    return Response.json({ signed_in: true });
  } });
  assert.equal((await run()).status, "cancelled");
  assert.match(calls.at(-1).path, /cancel\?attempt=attempt-id$/);
});

test("an ended attempt stops immediately, without reporting unobserved causes", async () => {
  const { run, calls } = fixture({ status: () => Response.json({ signed_in: false, pending: false }) });
  assert.equal((await run()).status, "failed");
  assert.equal(calls.length, 3);
});

test("the popup must open before an attempt is created, and cannot visit an arbitrary host", async () => {
  const { api, controller, calls } = fixture();
  assert.deepEqual(await signInToCivitai(api, null, { signal: controller.signal }), { status: "blocked" });
  assert.equal(calls.length, 0);
  for (const url of ["http://auth.civitai.com/api/auth/oauth/authorize", "https://example.com", "javascript:void(0)"]) {
    const { run, popup } = fixture({ start: () => Response.json({ attempt: "test", authorize_url: url }) });
    assert.equal((await run()).status, "failed");
    assert.equal(popup.url, undefined);
    assert.equal(popup.closed, true);
  }
  const local = fixture({ start: () => new Response(null, { status: 403 }) });
  assert.equal((await local.run()).status, "rejected");
});

test("only loopback names count as the ComfyUI computer", () => {
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) assert.equal(isLocalComfy(host), true);
  for (const host of ["192.168.1.50", "comfy.lan", "127.0.0.1.example.com"]) assert.equal(isLocalComfy(host), false);
});

test("a remote browser hands the return address to its own attempt and has ten minutes", async () => {
  let complete;
  const { calls, run } = fixture();
  assert.equal((await run({ remote: true, onStarted: (fn) => { complete = fn; } })).status, "timeout");
  assert.equal(calls.filter((c) => c.path.includes("/status")).length, 300);
  assert.equal(await complete("http://127.0.0.1:5000/x?code=a"), true);
  const sent = calls.at(-1);
  assert.match(sent.path, /oauth\/complete$/);
  assert.equal(sent.method, "POST");
  assert.deepEqual(JSON.parse(sent.body), { attempt: "attempt-id", address: "http://127.0.0.1:5000/x?code=a" });
});

test("an address from another attempt is asked for again", async () => {
  let complete;
  const { api, run } = fixture({ status: () => Response.json({ signed_in: true }) });
  await run({ remote: true, onStarted: (fn) => { complete = fn; } });
  api.fetchApi = async () => new Response(null, { status: 422 });
  assert.equal(await complete("wrong"), false);
});

test("a return caught on this computer finishes the sign-in and releases its port", async () => {
  let deliver;
  let stopped = 0;
  let automatic;
  let signedIn = false;
  const { calls, popup, run } = fixture({ status: () => {
    if (!signedIn) { signedIn = true; deliver("http://127.0.0.1:45678/x?code=a"); return Response.json({ pending: true }); }
    return Response.json({ signed_in: true });
  } });
  const result = await run({
    remote: true,
    catchReturn: async (onAddress) => {
      assert.equal(popup.url, undefined, "the port is open before CivitAI is");
      deliver = onAddress;
      return { port: 45678, stop() { stopped += 1; } };
    },
    onStarted: (_fn, info) => { automatic = info.automatic; },
  });
  assert.equal(result.status, "signed_in");
  assert.equal(automatic, true);
  assert.equal(stopped, 1);
  assert.match(calls[0].path, /&callback_port=45678$/);
  const sent = calls.find((c) => c.path.endsWith("/complete"));
  assert.deepEqual(JSON.parse(sent.body), { attempt: "attempt-id", address: "http://127.0.0.1:45678/x?code=a" });
});

test("without a local receiver the address is pasted, and a local browser never asks for one", async () => {
  for (const catchReturn of [async () => null, async () => { throw new Error("socket gone"); }]) {
    let automatic;
    const { calls, run } = fixture({ status: () => Response.json({ signed_in: true }) });
    await run({ remote: true, catchReturn, onStarted: (_fn, info) => { automatic = info.automatic; } });
    assert.equal(automatic, false);
    assert.doesNotMatch(calls[0].path, /callback_port/);
  }
  const { run } = fixture({ status: () => Response.json({ signed_in: true }) });
  await run({ catchReturn: () => assert.fail("asked on the ComfyUI computer") });
});

test("#2044 the timeout message points to local sign-in and keeps the translated download card distinction", () => {
  const message = en.comfyuiMcpPanel.civitai_ui.sign_in_timed_out;
  assert.match(message, /127\.0\.0\.1/);
  assert.match(message, /\{card\} cannot sign the browser in/);
  assert.doesNotMatch(message, /enable-cors-header|403|API Keys|Set CivitAI token/);
  assert.ok(ui.includes(message));
  const start = ui.indexOf("civitai_ui.sign_in_timed_out");
  assert.ok(start > 0);
  assert.match(ui.slice(start, start + 650), /card: tr\("panel.api_keys"/);
});

// A busy ComfyUI: with real timers, because the limits under test are real ones.
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("a start answered after half a minute, and every status after 15 s, still signs in", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const timeouts = [];
  t.mock.method(AbortSignal, "timeout", (ms) => {
    timeouts.push(ms);
    const c = new AbortController();
    setTimeout(() => c.abort(new DOMException("slow", "TimeoutError")), ms);
    return c.signal;
  });
  const after = (ms, value, signal) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    setTimeout(() => resolve(Response.json(value)), ms);
  });
  const said = [];
  const popup = { opener: {}, location: { replace(url) { popup.url = url; } }, close() {} };
  const api = { fetchApi: (path, { signal }) => path.includes("/start")
    ? after(30000, { attempt: "a", authorize_url: authorize }, signal)
    : after(15000, { signed_in: true, refreshable: true }, signal) };
  const done = signInToCivitai(api, popup, {
    signal: new AbortController().signal, now: () => 0, onSlow: (slow) => said.push(slow),
  });
  for (let s = 0; s < 60; s++) { t.mock.timers.tick(1000); await settle(); }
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

  // Sent now, the late first start would end this one on ComfyUI.
  const next = fixture({ status: () => Response.json({ signed_in: true }) });
  const second = next.run();
  await settle();
  assert.equal(next.calls.length, 0);
  answer(Response.json({ attempt: "late", authorize_url: authorize }));
  assert.equal((await second).status, "signed_in");
  assert.match(calls.at(-1).path, /cancel\?attempt=late$/);
});

test("a failure names its reason", async () => {
  for (const [start, reason] of [
    [() => { throw new TypeError("offline"); }, "unreachable"],
    [() => { throw new DOMException("slow", "TimeoutError"); }, "no_answer"],
    [() => new Response(null, { status: 503 }), "refused"],
  ]) assert.equal((await fixture({ start }).run()).reason, reason);
  assert.equal((await fixture({ status: () => Response.json({ pending: false }) }).run()).reason, "ended");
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
      location: { replace(url) { loads.push([url, opener]); } },
    };
  };
  globalThis.window = { open };
  t.after(() => { delete globalThis.window; });
  const popup = signInWindow("Opening");
  assert.equal(popup.open(), true);
  assert.deepEqual(loads, []);
  popup.location.replace(authorize);
  popup.show(); // the same sign-in in a new window
  assert.deepEqual(loads, [[authorize, null], [authorize, null]]);
  cut = false; // a link that cannot be cut means no CivitAI
  popup.show();
  assert.equal(loads.length, 2);
});
