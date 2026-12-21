// #2044. The local listener is covered by test_civitai_oauth.py. Exercise
// the browser half here without opening a window or waiting four minutes.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { signInToCivitai } from "../../web/js/lib/civitai-login.js";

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
  assert.equal((await local.run()).status, "local");
});

test("#2044 the long timeout message points to local sign-in and keeps the translated download card distinction", () => {
  const message = en.comfyuiMcpPanel.civitai_ui.sign_in_timed_out;
  assert.match(message, /127\.0\.0\.1/);
  assert.match(message, /\{card\} cannot sign the browser in/);
  assert.doesNotMatch(message, /enable-cors-header|403|API Keys|Set CivitAI token/);
  assert.ok(ui.includes(message));
  const start = ui.indexOf("civitai_ui.sign_in_timed_out");
  assert.ok(start > 0);
  assert.match(ui.slice(start, start + 650), /card: tr\("panel.api_keys"/);
  assert.match(ui.slice(start, start + 650), /\{ ms: \d{5,} \}/);
});
