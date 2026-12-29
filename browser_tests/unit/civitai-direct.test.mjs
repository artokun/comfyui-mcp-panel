// The private frame that reads CivitAI without telling it the address of this ComfyUI.
// Whether a real browser sends no Origin and no Referer is checked in civitai-direct.spec.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import {
  civitaiAddress, CivitaiDirectError, civitaiFrame, civitaiPicture, civitaiPictureParts, createCivitaiDirect,
} from "../../web/js/lib/civitai-direct.js";

const CDN = "https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA";
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

/** createCivitaiDirect() with the real program of the frame, a fake fetch and no browser. */
function harness(fetch, { startMs } = {}) {
  const asked = [];
  const opened = [];
  const moved = [];
  const page = new EventTarget();
  const direct = createCivitaiDirect({ startMs, open() {
    // The program must run from its own text alone, as it does in the frame.
    const program = new Function("fetch", `"use strict"; return [${civitaiFrame}, ${civitaiAddress}]`)();
    const { port1, port2 } = new MessageChannel();
    const parent = {};
    let alive = true;
    let listener;
    const scope = { parent, document: page, addEventListener: (_type, fn) => { listener = fn; }, removeEventListener: () => { listener = null; } };
    program[0](program[1], scope, (url, how) => { asked.push({ url, ...how }); return fetch(url, how, asked.length); });
    listener({ source: {}, ports: [port2] });
    assert.ok(listener, "a message from elsewhere starts nothing");
    const post = port2.postMessage.bind(port2);
    port2.postMessage = (message, move) => { moved.push(...(move ?? [])); post(message, move); };
    const ready = new Promise((resolve) => { port1.onmessage = resolve; });
    listener({ source: parent, ports: [port2] });
    const frame = { port: port1, ready, alive: () => alive, close: () => { alive = false; port1.close(); port2.close(); } };
    opened.push(frame);
    return frame;
  } });
  return { direct, asked, opened, moved, page, close: () => opened.forEach((f) => f.close()) };
}

test("an address is built from a kind and checked values only", () => {
  const ok = [
    ["images", { query: [["limit", "5"], ["username", "a&b=c"]] }, "https://civitai.red/api/v1/images?limit=5&username=a%26b%3Dc"],
    ["models", { query: [["baseModels", "a"], ["baseModels", "b"]] }, "https://civitai.red/api/v1/models?baseModels=a&baseModels=b"],
    ["creators", { query: [["query", "x"]] }, "https://civitai.red/api/v1/creators?query=x"],
    ["model", { id: 7 }, "https://civitai.red/api/v1/models/7"],
    ["download", { id: "9", type: "Config", format: "Other" }, "https://civitai.red/api/download/models/9?type=Config&format=Other"],
    ["download", { id: 9, format: null }, "https://civitai.red/api/download/models/9"],
    ["picture", { uuid: "a-1", transform: "width=450", ext: "jpeg" }, `${CDN}/a-1/width=450/x.jpeg`],
  ];
  for (const [kind, values, url] of ok) assert.equal(civitaiAddress(kind, values).url, url);
  for (const [kind, values] of [["other", {}], [undefined], ["images", { query: "x" }], ["model", { id: "7/../../x" }], ["model", { id: 0 }], ["model", {}],
    ["download", { id: 9, type: "a/b" }], ["download", { id: "9?x" }], ["picture", {}], ["picture", { uuid: "a/b", transform: "width=450", ext: "jpeg" }],
    ["picture", { uuid: "a", transform: "a/../b", ext: "jpeg" }], ["picture", { uuid: "a", transform: "w", ext: "svg" }], ["picture", { uuid: "..", transform: "w", ext: "png" }]]) {
    assert.equal(civitaiAddress(kind, values), null, JSON.stringify([kind, values]));
  }
});

test("the parts of a picture address are read back only from an address made here", () => {
  const url = civitaiPicture("a-1", "width=450", "jpeg");
  assert.deepEqual(civitaiPictureParts(url), { uuid: "a-1", transform: "width=450", ext: "jpeg" });
  for (const other of [null, "", "/view?filename=a.png", `${url}?x`, url.replace("https", "http"), url.replace("xG1n", "other"),
    url.replace("image.civitai.com", "image.civitai.com.other.example"), `${CDN}/a/b/c.jpeg`]) assert.equal(civitaiPictureParts(other), null, other);
});

test("a request carries nothing about this page, and the bytes are moved", async (t) => {
  const { direct, asked, moved, opened, close } = harness(async () => new Response("abc", { status: 200, statusText: "OK", headers: { "content-type": "text/plain" } }));
  t.after(close);
  const [one, two] = await Promise.all([direct("model", { id: 7 }), direct("picture", { uuid: "a", transform: "w", ext: "png" })]);
  assert.equal(new TextDecoder().decode(one.bytes), "abc");
  assert.deepEqual([one.status, one.statusText, one.type], [200, "OK", "text/plain"]);
  assert.equal(two.status, 200);
  assert.equal(opened.length, 1, "one frame for all");
  assert.equal(moved.length, 2);
  for (const how of asked) {
    assert.deepEqual([how.method, how.mode, how.credentials, how.referrerPolicy], ["GET", "cors", "omit", "no-referrer"]);
    assert.equal("headers" in how, false);
  }
  assert.deepEqual(asked.map((how) => how.redirect), ["error", "follow"]);
});

test("a refusal by CivitAI is an answer; no answer is an error", async (t) => {
  const { direct, close } = harness(async (url) => {
    if (url.endsWith("/1")) return new Response('{"error":"no"}', { status: 404 });
    throw new TypeError("Failed to fetch");
  });
  t.after(close);
  assert.equal((await direct("model", { id: 1 })).status, 404);
  await assert.rejects(direct("model", { id: 2 }), { code: "no_answer", detail: "Failed to fetch" });
  await assert.rejects(direct("model", { id: "x" }), { code: "bad_request" });
});

test("a file that is too large is refused, whether announced or not, and never cut", async (t) => {
  const MB = 1024 * 1024;
  let stopped = 0;
  const body = (size) => new ReadableStream({
    pull(c) { if (size <= 0) c.close(); else { c.enqueue(new Uint8Array(Math.min(size, 4 * MB))); size -= 4 * MB; } },
    cancel() { stopped++; },
  });
  const { direct, close } = harness(async (url, { signal }) => {
    signal.addEventListener("abort", () => { stopped++; });
    if (url.endsWith("/1")) return new Response("x", { headers: { "content-length": String(16 * MB + 1) } });
    return new Response(body(url.endsWith("/2") ? 17 * MB : 16 * MB));
  });
  t.after(close);
  await assert.rejects(direct("model", { id: 1 }), { code: "too_large" });
  await assert.rejects(direct("model", { id: 2 }), { code: "too_large" });
  assert.equal(stopped, 2, "the rest is not downloaded");
  assert.equal((await direct("model", { id: 3 })).bytes.byteLength, 16 * MB);
});

test("a page that may not load from other sites says so, also when the event comes late", async (t) => {
  const violation = (blockedURI) => Object.assign(new Event("securitypolicyviolation"), { blockedURI });
  const { direct, close, page } = harness(async (url) => {
    if (url.endsWith("/1")) setTimeout(() => page.dispatchEvent(violation(url)), 0);
    if (url.endsWith("/3")) page.dispatchEvent(violation("https://elsewhere.example/x"));
    throw new TypeError("Failed to fetch");
  });
  t.after(close);
  await assert.rejects(direct("model", { id: 1 }), { code: "blocked", message: /start it without that option.*ask the agent/ });
  await assert.rejects(direct("model", { id: 2 }), { code: "no_answer" }, "a later failure has its own reason");
  await assert.rejects(direct("model", { id: 3 }), { code: "no_answer" }, "another address was blocked");
});

test("a download that the browser may not read is told apart from no answer", async (t) => {
  const { direct, close, asked } = harness(async (url, { redirect }) => {
    if (url.endsWith("/3")) return new Response("<html>", { headers: { "content-type": "text/html; charset=utf-8" } });
    if (redirect === "manual" && url.endsWith("/1")) return { type: "opaqueredirect" };
    throw new TypeError("Failed to fetch");
  });
  t.after(close);
  await assert.rejects(direct("download", { id: 1 }), { code: "redirected" });
  await assert.rejects(direct("download", { id: 2 }), { code: "no_answer" });
  await assert.rejects(direct("download", { id: 3 }), { code: "redirected" });
  asked.length = 0;
  await assert.rejects(direct("model", { id: 1 }), { code: "no_answer" });
  assert.equal(asked.length, 1);
});

test("stopping ends the request in the frame too", async (t) => {
  let begun = false;
  let ended = false;
  const { direct, close } = harness((_url, { signal }) => new Promise((_resolve, reject) => {
    begun = true;
    signal.addEventListener("abort", () => { ended = true; reject(new DOMException("aborted", "AbortError")); });
  }));
  t.after(close);
  const stop = new AbortController();
  const work = direct("model", { id: 1 }, { signal: stop.signal });
  work.catch(() => {});
  while (!begun) await tick();
  stop.abort();
  await assert.rejects(work, { code: "stopped" });
  for (let i = 0; !ended && i < 200; i++) await tick();
  assert.equal(ended, true);
  await assert.rejects(direct("model", { id: 1 }, { signal: AbortSignal.abort() }), { code: "stopped" });
});

test("a frame that never answers is an error, and nothing else asks CivitAI", async (t) => {
  const fetched = t.mock.method(globalThis, "fetch", async () => assert.fail("the page itself asked"));
  let opens = 0;
  let closed = 0;
  const direct = createCivitaiDirect({ startMs: 5, open: () => {
    opens++;
    return { port: { postMessage() {} }, ready: new Promise(() => {}), alive: () => true, close: () => { closed++; } };
  } });
  await assert.rejects(direct("model", { id: 1 }), (e) => e instanceof CivitaiDirectError && e.code === "frame" && /nothing was requested/.test(e.message));
  await assert.rejects(direct("model", { id: 1 }), { code: "frame" }, "the next request tries a new one");
  assert.deepEqual([opens, closed], [2, 2]);
  await assert.rejects(createCivitaiDirect({ open() { throw new Error("no document"); } })("model", { id: 1 }), { code: "frame" });
  assert.equal(fetched.mock.callCount(), 0);
});

test("a frame that was taken out of the page is replaced", async (t) => {
  const { direct, opened, close } = harness(async () => new Response("{}"));
  t.after(close);
  await direct("model", { id: 1 });
  opened[0].close();
  assert.equal((await direct("model", { id: 1 })).status, 200);
  assert.equal(opened.length, 2);
});

test("nothing else in the panel asks CivitAI", () => {
  const base = new URL("../../web/js/", import.meta.url);
  const files = [...readdirSync(base).map((n) => n), ...readdirSync(new URL("lib/", base)).map((n) => `lib/${n}`)].filter((n) => n.endsWith(".js"));
  const naming = files.filter((name) => /["'`]https:\/\/(civitai\.red|image\.civitai\.com)/.test(readFileSync(new URL(name, base), "utf8")));
  assert.deepEqual(naming, ["lib/civitai-direct.js"]);
  const frame = readFileSync(new URL("lib/civitai-direct.js", base), "utf8");
  assert.match(frame, /setAttribute\("sandbox", "allow-scripts"\)/);
  assert.match(frame, /frame\.referrerPolicy = "no-referrer"/);
});
