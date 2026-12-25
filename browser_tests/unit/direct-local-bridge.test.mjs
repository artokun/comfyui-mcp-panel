/**
 * Direct local bridge — an https pod page reaches the comfyui-mcp on the same computer
 * over loopback instead of waiting for the tunnel.
 *
 * The report: a user pasted the `connect` command, and the panel stayed unconnected for
 * 7.5 minutes. Cloudflare took five of them to publish the new quick tunnel's hostname,
 * and the orchestrator logged "rejected a bridge connection with a missing/invalid
 * token" meanwhile — the panel's token-less loopback fallback, arriving at the very
 * bridge it wanted and being turned away for lack of the token it already held.
 *
 * Covered here:
 *   1. the pure address logic (lib/direct-local-bridge.js, lib/advertised-bridge-url.js);
 *   2. `trackDial` against REAL sockets — a listener that accepts, one that answers 401,
 *      a closed port, and a listener that never answers;
 *   3. a planner + trackDial walk-through with real listeners;
 *   4. the wiring in the shipped panel file, by the panel's established source-reading
 *      pattern (the file cannot be imported outside a ComfyUI page);
 *   5. the panel's REAL `createBridgeClient`, cut out of the shipped file and run against
 *      real listeners: same computer, another computer, and a dial that hangs.
 */
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";

import {
  DIRECT_LOCAL_OPEN_TIMEOUT_MS,
  DIRECT_LOCAL_RETRY_MS,
  createDirectLocalPlanner,
  directLocalBridgeUrl,
  trackDial,
} from "../../web/js/lib/direct-local-bridge.js";
import { pickAdvertisedBridgeUrl } from "../../web/js/lib/advertised-bridge-url.js";
import { bridgeSecretGate } from "../../web/js/lib/bridge-pairing.js";
import { bridgeFallbackNotice } from "../../web/js/lib/bridge-liveness-fallback.js";
import { commandFingerprint, createCommandDedupeLedger } from "../../web/js/lib/command-dedupe.js";
import { createRehelloGate, routeIsStale } from "../../web/js/lib/rehello-gate.js";

const PANEL_JS = fileURLToPath(new URL("../../web/js/comfyui-mcp-panel.js", import.meta.url));
const panelSource = () => readFileSync(PANEL_JS, "utf8").replace(/\r\n/g, "\n");

/**
 * `promise`, or a rejection after `ms`. Every wait on a socket goes through this: a test
 * that merely timed out would leave its `finally` unrun and its listeners open, and the
 * file would hang instead of failing.
 */
function within(ms, promise, what) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms waiting for ${what}`)), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

const TUNNEL = "wss://some-quick-tunnel.trycloudflare.com/?token=tok-AAA";
const LOCAL = "ws://127.0.0.1:9199";
const DIRECT = "ws://127.0.0.1:9199/?token=tok-AAA";

// ---------------------------------------------------------------------------
// 1. Address logic
// ---------------------------------------------------------------------------

test("the direct URL is the advertised loopback origin carrying the tunnel's token", () => {
  assert.equal(directLocalBridgeUrl({ secureUrl: TUNNEL, localUrl: LOCAL }), DIRECT);
  assert.equal(
    directLocalBridgeUrl({ secureUrl: TUNNEL, localUrl: "ws://localhost:9181/" }),
    "ws://localhost:9181/?token=tok-AAA",
  );
  assert.equal(
    directLocalBridgeUrl({ secureUrl: TUNNEL, localUrl: "ws://[::1]:9182" }),
    "ws://[::1]:9182/?token=tok-AAA",
  );
});

test("only the ORIGIN is taken from local_url — the advertise route does not sign it", () => {
  // Whoever can post to the pod picks this string. They may choose a loopback port and
  // nothing else: no path into a local service, no extra query riding along.
  assert.equal(
    directLocalBridgeUrl({
      secureUrl: TUNNEL,
      localUrl: "ws://127.0.0.1:9199/admin/shutdown?confirm=1&token=theirs#frag",
    }),
    DIRECT,
  );
});

test("the token is carried intact whatever characters it holds", () => {
  const secureUrl = `wss://t.example/?token=${encodeURIComponent("a+b/c=d&e f")}`;
  const direct = directLocalBridgeUrl({ secureUrl, localUrl: LOCAL });
  assert.equal(new URL(direct).searchParams.get("token"), "a+b/c=d&e f");
});

test("no direct URL without a tunnel URL, a token, or a loopback address", () => {
  for (const [why, args] of [
    ["no tunnel URL", { secureUrl: null, localUrl: LOCAL }],
    ["tunnel URL is not wss", { secureUrl: "ws://evil.example/?token=x", localUrl: LOCAL }],
    ["tunnel URL has no token", { secureUrl: "wss://t.example/", localUrl: LOCAL }],
    ["tunnel URL has an empty token", { secureUrl: "wss://t.example/?token=", localUrl: LOCAL }],
    ["no local address", { secureUrl: TUNNEL, localUrl: null }],
    ["local address is not loopback", { secureUrl: TUNNEL, localUrl: "ws://192.168.1.20:9199" }],
    ["local address is a look-alike host", { secureUrl: TUNNEL, localUrl: "ws://127.0.0.1.evil.example:9199" }],
    ["local address is wss", { secureUrl: TUNNEL, localUrl: "wss://127.0.0.1:9199" }],
    ["nothing at all", undefined],
  ]) {
    assert.equal(directLocalBridgeUrl(args), null, why);
  }
});

test("the planner offers the direct URL first, and the tunnel when there is none", () => {
  const planner = createDirectLocalPlanner();
  assert.equal(planner.choose({ secureUrl: TUNNEL, localUrl: LOCAL }), DIRECT);
  assert.equal(planner.isDirect(DIRECT), true);
  assert.equal(planner.isDirect(TUNNEL), false);
  // An older comfyui-mcp advertises no local_url: exactly the previous behaviour.
  assert.equal(planner.choose({ secureUrl: TUNNEL, localUrl: undefined }), TUNNEL);
});

test("the planner offers NOTHING until the tunnel URL is usable (verified by the caller)", () => {
  // fetchAdvertisedBridge hands over `secure: null` for an unsigned, unpaired or
  // wrongly-signed advertisement. A loopback address alone must not become a dial.
  const planner = createDirectLocalPlanner();
  assert.equal(planner.choose({ secureUrl: null, localUrl: LOCAL }), null);
  assert.equal(planner.choose({ secureUrl: "", localUrl: LOCAL }), null);
  assert.equal(planner.choose(), null);
});

test("a direct dial that did not open hands over to its tunnel and is left alone for a while", () => {
  let clock = 1_000_000;
  const planner = createDirectLocalPlanner({ now: () => clock });
  assert.equal(planner.choose({ secureUrl: TUNNEL, localUrl: LOCAL }), DIRECT);

  assert.equal(planner.noteDial(DIRECT, false), TUNNEL, "the failover target is the tunnel it stood in for");
  assert.equal(planner.choose({ secureUrl: TUNNEL, localUrl: LOCAL }), TUNNEL);

  clock += DIRECT_LOCAL_RETRY_MS - 1;
  assert.equal(planner.choose({ secureUrl: TUNNEL, localUrl: LOCAL }), TUNNEL, "still inside the quiet period");

  clock += 1;
  assert.equal(planner.choose({ secureUrl: TUNNEL, localUrl: LOCAL }), DIRECT, "tried again after it");
});

test("a direct dial that opened asks for no failover", () => {
  let clock = 0;
  const planner = createDirectLocalPlanner({ now: () => clock });
  planner.choose({ secureUrl: TUNNEL, localUrl: LOCAL });
  planner.noteDial(DIRECT, false);
  clock += DIRECT_LOCAL_RETRY_MS;
  assert.equal(planner.choose({ secureUrl: TUNNEL, localUrl: LOCAL }), DIRECT);
  assert.equal(planner.noteDial(DIRECT, true), null);
  assert.equal(planner.choose({ secureUrl: TUNNEL, localUrl: LOCAL }), DIRECT);
});

test("a restarted comfyui-mcp (new token) is tried afresh even right after a failure", () => {
  // The old session's direct URL fails once its process is gone. The new session
  // advertises a new token, and must not inherit that failure.
  const planner = createDirectLocalPlanner({ now: () => 5 });
  planner.choose({ secureUrl: TUNNEL, localUrl: LOCAL });
  planner.noteDial(DIRECT, false);
  const next = "wss://another-tunnel.trycloudflare.com/?token=tok-BBB";
  assert.equal(planner.choose({ secureUrl: next, localUrl: LOCAL }), "ws://127.0.0.1:9199/?token=tok-BBB");
});

test("a URL the planner never handed out is not its business", () => {
  // e.g. a Bridge URL the user typed that happens to be loopback with a token. Its
  // failures must not trigger a failover to anything.
  const planner = createDirectLocalPlanner();
  assert.equal(planner.isDirect(DIRECT), false);
  assert.equal(planner.noteDial(DIRECT, false), null);
  assert.equal(planner.noteDial(TUNNEL, false), null);
  assert.equal(planner.choose({ secureUrl: TUNNEL, localUrl: LOCAL }), DIRECT, "and it left no failure mark");
});

test("the planner's memory is bounded", () => {
  const planner = createDirectLocalPlanner({ maxEntries: 3 });
  const directs = [];
  for (let i = 0; i < 10; i++) {
    directs.push(planner.choose({ secureUrl: `wss://t.example/?token=t${i}`, localUrl: LOCAL }));
  }
  assert.equal(directs.filter((d) => planner.isDirect(d)).length, 3);
  assert.equal(planner.isDirect(directs.at(-1)), true, "the newest is kept");
});

test("pickAdvertisedBridgeUrl prefers the direct URL, but only beside a usable tunnel URL", () => {
  const base = { protocol: "https:", localUrl: LOCAL, currentUrl: "ws://127.0.0.1:9199" };
  assert.equal(pickAdvertisedBridgeUrl({ ...base, secureUrl: TUNNEL, directUrl: DIRECT }), DIRECT);
  assert.equal(pickAdvertisedBridgeUrl({ ...base, secureUrl: TUNNEL, directUrl: null }), TUNNEL);
  // No verified tunnel → nothing, exactly as before: a loopback URL is never a way
  // around the pairing check.
  assert.equal(pickAdvertisedBridgeUrl({ ...base, secureUrl: null, directUrl: DIRECT }), null);
  // A "direct" URL that is not loopback is ignored, not dialled.
  assert.equal(
    pickAdvertisedBridgeUrl({ ...base, secureUrl: TUNNEL, directUrl: "ws://evil.example/?token=tok-AAA" }),
    TUNNEL,
  );
  // Already there → stay put (the poll must not churn a live or dialling socket).
  assert.equal(pickAdvertisedBridgeUrl({ ...base, secureUrl: TUNNEL, directUrl: DIRECT, currentUrl: DIRECT }), null);
});

test("pickAdvertisedBridgeUrl ignores the direct URL on a non-https page", () => {
  assert.equal(
    pickAdvertisedBridgeUrl({
      protocol: "http:",
      secureUrl: TUNNEL,
      directUrl: "ws://127.0.0.1:1234/?token=tok-AAA",
      localUrl: LOCAL,
      currentUrl: "ws://127.0.0.1:9180",
    }),
    LOCAL,
  );
});

test("secrets may travel over the direct URL: it is a loopback ws:// bridge", () => {
  // The secret gate already treats loopback as the user's own machine. This pins that
  // the direct URL (with its query) is recognised as such, so set_secret is not refused
  // after a direct connect — and that the gate's refusal of an UNVERIFIED advertised
  // tunnel is untouched.
  assert.equal(bridgeSecretGate.allows(DIRECT), true);
  const planted = "wss://planted.example/?token=x";
  assert.equal(bridgeSecretGate.allows(planted), false);
});

test("the tuning constants are sane", () => {
  assert.ok(DIRECT_LOCAL_OPEN_TIMEOUT_MS >= 1000 && DIRECT_LOCAL_OPEN_TIMEOUT_MS <= 5000);
  assert.ok(DIRECT_LOCAL_RETRY_MS >= 60_000);
});

// ---------------------------------------------------------------------------
// 2. trackDial against real sockets
// ---------------------------------------------------------------------------

/** A token-gated WebSocket listener on loopback, like the orchestrator's bridge. */
async function tokenGatedListener(token) {
  const wss = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    verifyClient: (info, cb) => {
      const given = new URL(info.req.url ?? "/", "http://127.0.0.1").searchParams.get("token") ?? "";
      if (given === token) return cb(true);
      cb(false, 401, "Unauthorized");
    },
  });
  await new Promise((resolve) => wss.once("listening", resolve));
  return {
    port: wss.address().port,
    // Drop any client a failing test left connected: close() alone waits for them.
    close: () =>
      new Promise((resolve) => {
        for (const c of wss.clients) c.terminate();
        wss.close(resolve);
      }),
  };
}

/** Dial `url` the way the bridge client does and resolve with what trackDial reported. */
function dialAndReport(url, options) {
  return within(5000, dialAndSettle(url, options), "the dial to settle");
}

function dialAndSettle(url, { allowanceMs = 0, isCurrent = () => true, settleMs = 0 } = {}) {
  return new Promise((resolve) => {
    const reports = [];
    const sock = new WebSocket(url);
    const dial = trackDial({ allowanceMs, isCurrent, report: (opened) => reports.push(opened) });
    // What was reported by the time the dial settled — a copy, so nothing that happens
    // while the test tears the socket down can be mistaken for it.
    const done = () => setTimeout(() => resolve({ reports: [...reports], sock }), settleMs);
    sock.addEventListener("open", () => {
      // The client's listeners ignore a socket that is no longer its active one.
      if (!isCurrent()) return;
      dial.opened();
      sock.close();
    });
    sock.addEventListener("close", () => {
      if (isCurrent()) dial.closed();
      done();
    });
    sock.addEventListener("error", () => {});
    if (allowanceMs > 0) {
      // A hung socket never closes by itself; give the allowance time to run out.
      setTimeout(() => {
        if (sock.readyState === WebSocket.CONNECTING) {
          resolve({ reports: [...reports], sock });
          sock.terminate();
        }
      }, allowanceMs + 150);
    }
  });
}

test("real socket: the listener accepts the tunnel's token over loopback → opened, reported once", { timeout: 15_000 }, async () => {
  const listener = await tokenGatedListener("tok-AAA");
  try {
    const direct = directLocalBridgeUrl({ secureUrl: TUNNEL, localUrl: `ws://127.0.0.1:${listener.port}` });
    const { reports } = await dialAndReport(direct, { allowanceMs: 2000 });
    // Opened, then the test closed it: the later close must NOT be reported as a failure.
    assert.deepEqual(reports, [true]);
  } finally {
    await listener.close();
  }
});

test("real socket: a wrong or missing token is refused before open → reported as not opened", { timeout: 15_000 }, async () => {
  const listener = await tokenGatedListener("tok-AAA");
  try {
    const stale = await dialAndReport(`ws://127.0.0.1:${listener.port}/?token=tok-OLD`);
    assert.deepEqual(stale.reports, [false]);
    // What the panel's token-less fallback did before this change.
    const bare = await dialAndReport(`ws://127.0.0.1:${listener.port}`);
    assert.deepEqual(bare.reports, [false]);
  } finally {
    await listener.close();
  }
});

test("real socket: nothing listening (the browser is on another computer) → not opened, at once", { timeout: 15_000 }, async () => {
  // Find a free port, then close it again so the dial is refused.
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const started = Date.now();
  const { reports } = await dialAndReport(`ws://127.0.0.1:${port}/?token=tok-AAA`, { allowanceMs: 2000 });
  assert.deepEqual(reports, [false]);
  assert.ok(Date.now() - started < 1500, "a refused connect must not wait out the allowance");
});

test("real socket: a dial that hangs is reported as not opened when its allowance runs out", { timeout: 15_000 }, async () => {
  // A listener that accepts the TCP connection and never answers the upgrade — what an
  // unanswered browser permission prompt looks like from the page.
  const held = [];
  const silent = net.createServer((s) => held.push(s));
  await new Promise((resolve) => silent.listen(0, "127.0.0.1", resolve));
  try {
    const { reports } = await dialAndReport(`ws://127.0.0.1:${silent.address().port}/?token=tok-AAA`, {
      allowanceMs: 200,
      settleMs: 50,
    });
    assert.deepEqual(reports, [false]);
  } finally {
    for (const s of held) s.destroy();
    await new Promise((resolve) => silent.close(resolve));
  }
});

test("real socket: a hung dial that was already REPLACED reports nothing", { timeout: 15_000 }, async () => {
  // setUrl() swaps the client's socket; the old one's timer must not then fail over the
  // new connection.
  const held = [];
  const silent = net.createServer((s) => held.push(s));
  await new Promise((resolve) => silent.listen(0, "127.0.0.1", resolve));
  try {
    const { reports } = await dialAndReport(`ws://127.0.0.1:${silent.address().port}/?token=tok-AAA`, {
      allowanceMs: 200,
      isCurrent: () => false,
    });
    assert.deepEqual(reports, []);
  } finally {
    for (const s of held) s.destroy();
    await new Promise((resolve) => silent.close(resolve));
  }
});

test("trackDial: without an allowance there is no timer at all", () => {
  let timers = 0;
  const dial = trackDial({ allowanceMs: 0, setTimer: () => ++timers, clearTimer: () => {}, report: () => {} });
  assert.equal(timers, 0);
  dial.closed();
});

test("trackDial: opening cancels the allowance timer, and a late timer cannot report", () => {
  const reports = [];
  let fire = null;
  let cleared = 0;
  const dial = trackDial({
    allowanceMs: 3000,
    report: (opened) => reports.push(opened),
    setTimer: (fn) => {
      fire = fn;
      return 7;
    },
    clearTimer: (id) => {
      assert.equal(id, 7);
      cleared += 1;
    },
  });
  dial.opened();
  assert.equal(cleared, 1);
  fire(); // a timer that fired anyway
  dial.closed(); // and the socket closing later
  assert.deepEqual(reports, [true]);
});

test("trackDial: a dial that timed out is reported once, whatever the socket does afterwards", () => {
  // The owner answers the timeout by replacing the socket, but if it does not, the hung
  // socket still closes (or even opens) later. Neither may produce a second report: a
  // second "failed" would fail over twice, and a late "opened" would clear the failure
  // mark for a URL the panel has already left.
  const reports = [];
  let fire = null;
  const dial = trackDial({
    allowanceMs: 3000,
    report: (opened) => reports.push(opened),
    setTimer: (fn) => {
      fire = fn;
      return 1;
    },
    clearTimer: () => {},
  });
  fire();
  assert.deepEqual(reports, [false]);
  dial.closed();
  dial.opened();
  dial.closed();
  assert.deepEqual(reports, [false]);
});

// ---------------------------------------------------------------------------
// 3. A planner + trackDial walk-through with real sockets
// ---------------------------------------------------------------------------

/**
 * The smallest client that follows the bridge client's contract for this feature:
 * `setUrl` redials, each socket gets a trackDial, a failed direct dial fails over. Used
 * to walk the whole decision against real listeners; the panel's own wiring is pinned by
 * the source tests below.
 */
function miniPanel(planner) {
  let url = null;
  let sock = null;
  const dialled = [];
  let onOpen = () => {};
  const connect = () => {
    const socketUrl = url;
    const thisSock = new WebSocket(socketUrl);
    sock = thisSock;
    dialled.push(socketUrl);
    const dial = trackDial({
      allowanceMs: planner.isDirect(socketUrl) ? 500 : 0,
      isCurrent: () => sock === thisSock,
      report: (opened) => {
        const tunnel = planner.noteDial(socketUrl, opened);
        if (tunnel && url === socketUrl) setUrl(tunnel);
      },
    });
    thisSock.addEventListener("open", () => {
      if (sock !== thisSock) return;
      dial.opened();
      onOpen(socketUrl);
    });
    thisSock.addEventListener("close", () => {
      if (sock !== thisSock) return;
      sock = null;
      dial.closed();
    });
    thisSock.addEventListener("error", () => {});
  };
  const setUrl = (next) => {
    url = next;
    try {
      sock?.close();
    } catch {}
    sock = null;
    connect();
  };
  return {
    setUrl,
    dialled,
    opened: () => new Promise((resolve) => (onOpen = resolve)),
  };
}

test("walk-through: comfyui-mcp on this computer → connected over loopback, tunnel never dialled", { timeout: 15_000 }, async () => {
  const bridge = await tokenGatedListener("tok-AAA");
  try {
    const planner = createDirectLocalPlanner();
    const panel = miniPanel(planner);
    const opened = panel.opened();
    // The tunnel hostname here does not resolve — as during the Cloudflare wait.
    panel.setUrl(planner.choose({ secureUrl: "wss://unpublished.invalid/?token=tok-AAA", localUrl: `ws://127.0.0.1:${bridge.port}` }));
    assert.equal(await within(5000, opened, "the socket to open"), `ws://127.0.0.1:${bridge.port}/?token=tok-AAA`);
    assert.equal(panel.dialled.length, 1, "the unpublished tunnel was never needed");
  } finally {
    await bridge.close();
  }
});

test("walk-through: nothing on this computer → the direct dial fails and the tunnel takes over", { timeout: 15_000 }, async () => {
  // A second listener stands in for the tunnel (a real wss:// endpoint is out of reach
  // of a unit test); the planner only needs its URL to be the registered failover.
  const viaTunnel = await tokenGatedListener("tok-AAA");
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const deadPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  try {
    const tunnelStandIn = `ws://127.0.0.1:${viaTunnel.port}/?token=tok-AAA`;
    // Planner whose "tunnel" is the stand-in: build it by hand through choose()'s
    // contract — register a direct URL for a wss URL, then map the failover.
    const planner = createDirectLocalPlanner();
    const secureUrl = "wss://tunnel.example/?token=tok-AAA";
    const direct = planner.choose({ secureUrl, localUrl: `ws://127.0.0.1:${deadPort}` });
    const routed = {
      isDirect: (u) => planner.isDirect(u),
      noteDial: (u, ok) => (planner.noteDial(u, ok) === secureUrl ? tunnelStandIn : null),
    };
    const panel = miniPanel(routed);
    const opened = panel.opened();
    panel.setUrl(direct);
    assert.equal(await within(5000, opened, "the socket to open"), tunnelStandIn);
    assert.deepEqual(panel.dialled, [direct, tunnelStandIn]);
    // And the next decision goes straight to the tunnel instead of redialling a dead port.
    assert.equal(planner.choose({ secureUrl, localUrl: `ws://127.0.0.1:${deadPort}` }), secureUrl);
  } finally {
    await viaTunnel.close();
  }
});

// ---------------------------------------------------------------------------
// 4. The shipped panel is wired to all of it
// ---------------------------------------------------------------------------

function sliceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `could not locate: ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `could not locate the end marker: ${endMarker}`);
  return source.slice(start, end);
}

test("wiring: Connect on an https page dials the planner's choice, unpersisted", () => {
  const block = sliceBetween(
    panelSource(),
    'const secure = location.protocol === "https:" ? advertised.secure : null;\n        if (secure) {',
    "} else {",
  );
  assert.match(block, /directLocalBridge\.choose\(\{ secureUrl: secure, localUrl: advertised\.local \}\) \|\| secure/);
  assert.match(block, /client\.setUrl\(target, \{ persist: false \}\)/);
  // Its token must not reach the address field, nor may the panel think it is there.
  assert.doesNotMatch(block, /lastAutoUrl|urlInput/);
});

test("wiring: the reconnect-time re-read offers the direct URL to the picker", () => {
  const block = sliceBetween(panelSource(), "async function reclaimAdvertisedBridgeUrl() {", "\n  }\n");
  assert.match(block, /directLocalBridge\.choose\(\{ secureUrl: secure, localUrl: advertised\.local \}\)/);
  assert.match(block, /directUrl: target && target !== secure \? target : null/);
  assert.match(block, /client\.setUrl\(next, \{ persist: false \}\)/);
});

test("wiring: a direct dial that does not open fails over to its tunnel at once, unpersisted", () => {
  const source = panelSource();
  const clientAt = source.indexOf("const client = createBridgeClient({");
  assert.notEqual(clientAt, -1, "could not locate the panel's bridge client");
  const block = sliceBetween(source.slice(clientAt), "    dialTimeoutFor: (dialled) =>", "\n    },\n");
  assert.match(block, /dialTimeoutFor: \(dialled\) => \(directLocalBridge\.isDirect\(dialled\) \? DIRECT_LOCAL_OPEN_TIMEOUT_MS : 0\)/);
  assert.match(block, /const tunnel = directLocalBridge\.noteDial\(dialled, opened\);/);
  // Only while that URL is still the one being dialled — a newer connect owns recovery.
  assert.match(block, /if \(!tunnel \|\| client\.currentUrl\(\) !== dialled\) return;/);
  assert.match(block, /client\.setUrl\(tunnel, \{ persist: false \}\);/);
});

test("wiring: the bridge client reports every dial, and a failure only after its retry is scheduled", () => {
  const source = panelSource();
  const connectFn = sliceBetween(source, "\n  function connect() {\n", "\n  /** #1095 — THE entry point for advertising this tab.");
  assert.match(connectFn, /const dial = trackDial\(\{/);
  assert.match(connectFn, /allowanceMs: Number\(dialTimeoutFor\?\.\(socketUrl\)\) \|\| 0/);
  assert.match(connectFn, /isCurrent: \(\) => sock === thisSock/);
  assert.match(connectFn, /report: \(opened\) => onDialResult\?\.\(socketUrl, opened\)/);
  // open → reported from the ACTIVE socket only.
  assert.match(connectFn, /if \(!isActive\(\)\) return; \/\/ superseded socket — ignore its late open\n\s+dial\.opened\(\);/);
  // close → scheduleReconnect() first, then the report: the owner's setUrl() cancels
  // that retry. The other order would leave a timer that redials behind the failover.
  assert.match(connectFn, /scheduleReconnect\(\);\n\s+\/\/ After the retry is scheduled[^\n]*\n\s+dial\.closed\(\);/);
  // A WebSocket constructor that throws (a browser refusing the URL outright) is a
  // failed dial too.
  assert.match(connectFn, /scheduleReconnect\(\);\n(?:\s+\/\/[^\n]*\n)+\s+onDialResult\?\.\(socketUrl, false\);\n\s+return;/);
});

test("wiring: the handshake re-dial no longer saves the session's URL as the Bridge URL", () => {
  // setUrl() persists unless told not to. The re-dial passes the CURRENT url, which on a
  // pod is an advertised tunnel or direct URL with a per-session token; saved, it became
  // a dead "pin" that stopped the panel from ever reading an advertisement again.
  const fn = sliceBetween(panelSource(), "function tryHandshakeRedial(timedOutUrl) {", "\n  }\n");
  assert.match(fn, /client\.setUrl\(client\.currentUrl\(\), \{ persist: false \}\);/);
  assert.doesNotMatch(fn, /client\.setUrl\(client\.currentUrl\(\)\);/);
});

test("wiring: no bridge token is written into the chat or the log", () => {
  // The fallback notice is appended to the chat. The address that failed can now be a
  // direct or tunnel URL carrying the token, so the notice itself leaves the value out.
  const notice = bridgeFallbackNotice(DIRECT, "ws://127.0.0.1:9199");
  assert.doesNotMatch(notice, /tok-AAA/);
  assert.match(notice, /ws:\/\/127\.0\.0\.1:9199\/\?token=…/);
  assert.doesNotMatch(bridgeFallbackNotice(TUNNEL, "ws://127.0.0.1:9199"), /tok-AAA/);
  // A URL without a token reads exactly as before.
  assert.match(bridgeFallbackNotice("ws://127.0.0.1:9180", "ws://127.0.0.1:9199"), /\(ws:\/\/127\.0\.0\.1:9180\)/);
  assert.match(panelSource(), /Bridge open on \$\{redactBridgeUrl\(url\)\} but no panel agent responded/);
});

test("wiring: every direct or advertised URL the panel adopts is ephemeral", () => {
  // A token-bearing URL must never reach saveBridgeUrl. Every setUrl in the two adopt
  // paths and the failover passes { persist: false }.
  const source = panelSource();
  for (const call of source.match(/client\.setUrl\((?:target|tunnel|next|secure)\b[^)]*\)/g) ?? []) {
    assert.match(call, /\{ persist: false \}/, call);
  }
});

// ---------------------------------------------------------------------------
// 5. The panel's REAL bridge client, against real sockets
// ---------------------------------------------------------------------------

/**
 * `createBridgeClient` cut out of the shipped file and run with Node's `ws` as its
 * WebSocket — the harness reload-blocked.test.mjs and run-command-budget.test.mjs
 * already use, here with real listeners instead of a scripted socket. Everything the
 * client reaches for that this feature does not touch is a no-op.
 */
function realBridgeClient({ planner, tunnelStandIn, dialAllowanceMs }) {
  const source = panelSource();
  const start = source.indexOf("function createBridgeClient(");
  const endMarker = "\n}\n\n// ---------------------------------------------------------------------------\n// Panel DOM";
  const end = source.indexOf(endMarker, start);
  assert.ok(start !== -1 && end !== -1, "could not cut createBridgeClient out of the panel");
  const clientSource = source.slice(start, end + 2);

  const noop = () => {};
  const dials = [];
  const saved = [];
  const sockets = [];
  class CountingSocket extends WebSocket {
    constructor(url) {
      super(url);
      dials.push({ url, at: Date.now() });
      sockets.push(this);
      this.on("error", noop);
    }
  }
  const storage = new Map();
  const localStorage = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
  };
  const env = new Proxy(
    {
      WebSocket: CountingSocket,
      trackDial,
      DEFAULT_BRIDGE_URL: "ws://127.0.0.1:1",
      RECONNECT_BASE_MS: 1000,
      RECONNECT_MAX_MS: 15000,
      STORAGE_KEY_BACKEND: "backend",
      window: { localStorage, dispatchEvent: noop },
      location: { protocol: "https:", href: "https://pod.test/" },
      document: { addEventListener: noop, removeEventListener: noop, querySelector: () => null },
      MutationObserver: class { observe() {} disconnect() {} },
      loadBridgeUrl: () => "ws://127.0.0.1:1",
      saveBridgeUrl: (u) => saved.push(u),
      bridgeRouteId: () => "route-direct-local",
      tabRouteIdentity: { adopt: noop, settled: () => true },
      routeIsStale,
      createRehelloGate,
      monotonicNow: () => performance.now(),
      buildHelloPayload: ({ tabId } = {}) => ({ type: "hello", tab_id: tabId ?? "route-direct-local" }),
      sendBridgeHello: async ({ socket, isCurrent, makePayload }) => {
        if (!isCurrent()) return false;
        socket.send(JSON.stringify(makePayload("tab-direct-local")));
        return true;
      },
      createRestartTabIdentity: () => ({ resolve: async () => "tab-direct-local" }),
      bridgeOutage: { noteHandshake: noop, noteBridgeClosed: noop },
      lostReplies: { list: () => [], size: () => 0, summaries: () => [], replace: noop, record: noop },
      pruneAttempts: (items) => items,
      shouldReRegister: () => false,
      lsSet: (key, value) => (value == null ? localStorage.removeItem(key) : localStorage.setItem(key, value)),
      lsGet: (key) => localStorage.getItem(key),
      SESSION_ORDERED_FRAMES: new Set(),
      AGENT_SESSION_RESET_FRAMES: new Set(),
      AGENT_MUTED: false,
      AGENT_BLIND: false,
      commandFingerprint,
      createCommandDedupeLedger,
      commandRidLedger: createCommandDedupeLedger(),
      coerceMessageText: (value) => (value == null ? "" : String(value)),
      readReconnectRefusal: () => null,
      openReceipts: [],
      trackerStillOwnsCanvas: () => true,
      getWorkflowTitle: () => "Untitled",
      confirmedAddresses: { confirmed: () => false },
      comfyuiUrlForAgent: () => "https://pod.test",
      localComfyuiPathForAgent: () => null,
      workflowStableUuid: () => "workflow-direct-local",
      PANEL_VERSION: "test",
      VENDORED_VOCABULARY_HASH: "test",
    },
    {
      has: () => true,
      get(target, key) {
        if (key in target) return target[key];
        if (key in globalThis) return globalThis[key];
        return noop;
      },
    },
  );
  const create = new Function("env", `with (env) { return (${clientSource}); }`)(env);
  const client = create({
    onStatus: noop,
    onSay: noop,
    onStream: noop,
    onLog: noop,
    onModels: noop,
    onBridgeClosed: () => false,
    // The panel's own two callbacks (see the wiring test above), with one difference: a
    // unit test cannot stand up a wss:// endpoint, so the verified tunnel URL the
    // planner hands back is swapped for a local stand-in before it is dialled.
    dialTimeoutFor: (dialled) => (planner.isDirect(dialled) ? dialAllowanceMs : 0),
    onDialResult(dialled, opened) {
      const tunnel = planner.noteDial(dialled, opened);
      if (!tunnel || client.currentUrl() !== dialled) return;
      client.setUrl(tunnelStandIn, { persist: false });
    },
  });
  return {
    client,
    dials,
    saved,
    stop() {
      client.stop();
      for (const sock of sockets) {
        try {
          sock.terminate();
        } catch {}
      }
    },
  };
}

/** A listener that records each connection's request path, and can be closed hard. */
async function recordingListener() {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((resolve) => wss.once("listening", resolve));
  const paths = [];
  let onConnection = () => {};
  wss.on("connection", (_sock, req) => {
    paths.push(req.url);
    onConnection();
  });
  return {
    port: wss.address().port,
    paths,
    connected: () => new Promise((resolve) => (paths.length ? resolve() : (onConnection = resolve))),
    close: () =>
      new Promise((resolve) => {
        for (const c of wss.clients) c.terminate();
        wss.close(resolve);
      }),
  };
}

async function closedPort() {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("real client: comfyui-mcp on this computer → one dial, straight to loopback with the token", { timeout: 15_000 }, async () => {
  const bridge = await recordingListener();
  const planner = createDirectLocalPlanner();
  const harness = realBridgeClient({ planner, tunnelStandIn: "ws://127.0.0.1:1/unused", dialAllowanceMs: 2000 });
  try {
    const direct = planner.choose({ secureUrl: TUNNEL, localUrl: `ws://127.0.0.1:${bridge.port}` });
    harness.client.setUrl(direct, { persist: false });
    harness.client.start();
    await within(5000, bridge.connected(), "the connection");
    assert.deepEqual(bridge.paths, ["/?token=tok-AAA"]);
    assert.equal(harness.client.currentUrl(), direct);
    assert.deepEqual(harness.saved, [], "an advertised URL is never saved as the Bridge URL");
  } finally {
    harness.stop();
    await bridge.close();
  }
});

test("real client: nothing on this computer → fails over to the tunnel at once, and the dead port is not redialled", { timeout: 15_000 }, async () => {
  const viaTunnel = await recordingListener();
  const deadPort = await closedPort();
  const planner = createDirectLocalPlanner();
  const tunnelStandIn = `ws://127.0.0.1:${viaTunnel.port}/?token=tok-AAA`;
  const harness = realBridgeClient({ planner, tunnelStandIn, dialAllowanceMs: 2000 });
  try {
    const direct = planner.choose({ secureUrl: TUNNEL, localUrl: `ws://127.0.0.1:${deadPort}` });
    harness.client.setUrl(direct, { persist: false });
    harness.client.start();
    await within(5000, viaTunnel.connected(), "the connection");

    assert.equal(harness.client.currentUrl(), tunnelStandIn);
    const [first, second] = harness.dials;
    assert.equal(first.url, direct);
    assert.equal(second.url, tunnelStandIn);
    // "At once": not after the client's 1 s reconnect backoff.
    assert.ok(second.at - first.at < 800, `failover took ${second.at - first.at} ms`);

    // The retry the client scheduled for the dead port (1 s) was cancelled by the
    // failover: ride past it and confirm nothing redialled.
    await pause(1300);
    assert.equal(harness.dials.length, 2, `unexpected redials: ${harness.dials.map((d) => d.url).join(", ")}`);
    assert.deepEqual(harness.saved, []);
    // And the next connect decision goes straight to the tunnel.
    assert.equal(planner.choose({ secureUrl: TUNNEL, localUrl: `ws://127.0.0.1:${deadPort}` }), TUNNEL);
  } finally {
    harness.stop();
    await viaTunnel.close();
  }
});

test("real client: a direct dial that hangs is abandoned when its allowance runs out", { timeout: 15_000 }, async () => {
  // Accepts the TCP connection, never answers the upgrade: an unanswered browser
  // permission prompt, from the page's side. Without the allowance the client would sit
  // on this socket indefinitely — no close event, so no reconnect, so no tunnel.
  const held = [];
  const silent = net.createServer((s) => held.push(s));
  await new Promise((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const viaTunnel = await recordingListener();
  const planner = createDirectLocalPlanner();
  const tunnelStandIn = `ws://127.0.0.1:${viaTunnel.port}/?token=tok-AAA`;
  const harness = realBridgeClient({ planner, tunnelStandIn, dialAllowanceMs: 250 });
  try {
    const direct = planner.choose({ secureUrl: TUNNEL, localUrl: `ws://127.0.0.1:${silent.address().port}` });
    harness.client.setUrl(direct, { persist: false });
    harness.client.start();
    await within(5000, viaTunnel.connected(), "the connection");

    const [first, second] = harness.dials;
    assert.equal(second.url, tunnelStandIn);
    const waited = second.at - first.at;
    assert.ok(waited >= 200 && waited < 1500, `failover after ${waited} ms`);
    assert.equal(harness.client.currentUrl(), tunnelStandIn);

    // The abandoned socket's eventual close must not disturb the live connection.
    for (const s of held) s.destroy();
    await pause(300);
    assert.equal(harness.dials.length, 2);
    assert.equal(harness.client.currentUrl(), tunnelStandIn);
  } finally {
    harness.stop();
    for (const s of held) s.destroy();
    await new Promise((resolve) => silent.close(resolve));
    await viaTunnel.close();
  }
});
