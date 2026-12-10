// The first message from an unsaved tab was never delivered.
//
// The grounding save re-keys the tab's route (tmp: → wf:<path>); the bridge client
// refuses a user_message until that route has been advertised (#1095); and the
// composer dispatched in between. `routeGate` below is that refusal, and the fake
// poll is the 600 ms workflow poll that re-advertises — so a composer that does not
// wait shows up here as a message that never leaves.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { awaitAdvertisedRoute, ROUTE_SETTLE_TIMEOUT_MS } from "../../web/js/lib/route-settle.js";
import { routeIsStale } from "../../web/js/lib/rehello-gate.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const PANEL = readFileSync(join(ROOT, "web/js/comfyui-mcp-panel.js"), "utf8");

/** A socket bound to one route, a canvas that can move to another, and a virtual
 *  clock. `advertise()` is the hello landing. */
function makeBridge({ advertised = "tmp:6c6a", live = advertised } = {}) {
  const bridge = {
    advertised,
    live,
    clock: 0,
    sent: [],
    kicks: 0,
    isStale: () => routeIsStale({ advertised: bridge.advertised, live: bridge.live, mapped: true }),
    advertise: () => {
      bridge.advertised = bridge.live;
    },
    // The client's own rule: a stale route refuses the write.
    sendUserMessage(text) {
      if (bridge.isStale()) return false;
      bridge.sent.push({ text, route: bridge.advertised });
      return true;
    },
    now: () => bridge.clock,
    // Sleeping advances the clock and runs whatever was scheduled inside the nap.
    timers: [],
    sleep: async (ms) => {
      bridge.clock += ms;
      for (const t of bridge.timers.filter((x) => x.at <= bridge.clock && !x.done)) {
        t.done = true;
        t.fn();
      }
    },
    at: (ms, fn) => bridge.timers.push({ at: ms, fn, done: false }),
  };
  return bridge;
}

test("a settled route costs nothing: no wait, no re-advertise request", async () => {
  const bridge = makeBridge();
  const settled = await awaitAdvertisedRoute({
    isStale: bridge.isStale,
    kick: () => bridge.kicks++,
    sleep: bridge.sleep,
    now: bridge.now,
  });
  assert.equal(settled, true);
  assert.equal(bridge.kicks, 0);
  assert.equal(bridge.clock, 0);
});

test("first message from an unsaved tab: dispatched without waiting, it is refused", () => {
  const bridge = makeBridge();
  bridge.live = "wf:e4010"; // the grounding save re-keyed the route
  assert.equal(bridge.sendUserMessage("how many nodes?"), false);
  assert.deepEqual(bridge.sent, []);
});

test("first message from an unsaved tab: the composer waits for the poll's hello, then it is delivered", async () => {
  const bridge = makeBridge();
  bridge.live = "wf:e4010";
  bridge.at(600, bridge.advertise); // the workflow poll's next tick

  const settled = await awaitAdvertisedRoute({
    isStale: bridge.isStale,
    sleep: bridge.sleep,
    now: bridge.now,
  });

  assert.equal(settled, true);
  assert.equal(bridge.sendUserMessage("how many nodes?"), true);
  assert.deepEqual(bridge.sent, [{ text: "how many nodes?", route: "wf:e4010" }]);
});

test("the re-advertise is asked for once, so the wait does not sit out a poll interval", async () => {
  const bridge = makeBridge();
  bridge.live = "wf:e4010";
  const kick = () => {
    bridge.kicks++;
    bridge.at(bridge.clock + 1, bridge.advertise); // hello is async: lands a moment later
  };

  const settled = await awaitAdvertisedRoute({
    isStale: bridge.isStale,
    kick,
    sleep: bridge.sleep,
    now: bridge.now,
  });

  assert.equal(settled, true);
  assert.equal(bridge.kicks, 1);
  assert.ok(bridge.clock < 600, `settled in ${bridge.clock} ms, ahead of the next poll tick`);
});

test("a route that never converges gives up at the bound and says so", async () => {
  const bridge = makeBridge();
  bridge.live = "wf:e4010";
  const settled = await awaitAdvertisedRoute({
    isStale: bridge.isStale,
    kick: () => bridge.kicks++,
    sleep: bridge.sleep,
    now: bridge.now,
  });
  assert.equal(settled, false);
  assert.equal(bridge.kicks, 1, "one request, not one per poll");
  assert.ok(bridge.clock >= ROUTE_SETTLE_TIMEOUT_MS && bridge.clock < ROUTE_SETTLE_TIMEOUT_MS + 100);
  // …and the send is then refused exactly as it was before: nothing is misrouted.
  assert.equal(bridge.sendUserMessage("how many nodes?"), false);
});

test("an unreadable route is not a stale one, and a throwing nudge does not strand the wait", async () => {
  assert.equal(
    await awaitAdvertisedRoute({
      isStale: () => {
        throw new Error("lease not ready");
      },
    }),
    true,
  );
  const bridge = makeBridge();
  bridge.live = "wf:e4010";
  bridge.at(80, bridge.advertise);
  const settled = await awaitAdvertisedRoute({
    isStale: bridge.isStale,
    kick: () => {
      throw new Error("poll unavailable");
    },
    sleep: bridge.sleep,
    now: bridge.now,
  });
  assert.equal(settled, true);
});

// --- wiring: the shipped composer has to actually do this ---------------------

test("the composer awaits the route after grounding and before it dispatches", () => {
  const ground = PANEL.indexOf("const saved = await groundUnsavedWorkflow();");
  const wait = PANEL.indexOf("await awaitAdvertisedRoute({");
  const dispatch = PANEL.indexOf("trackSend(mid, painted.statusEl,");
  assert.ok(ground > 0 && wait > 0 && dispatch > 0, "all three sites exist");
  assert.ok(ground < wait && wait < dispatch, "save → wait for the route → dispatch");
  // No other await may sit between the wait and the dispatch: one would reopen the
  // window in which the route can move again.
  const between = PANEL.slice(PANEL.indexOf("});", wait), dispatch);
  assert.equal(/\bawait\b/.test(between.replace(/\/\/.*$/gm, "")), false);
});

test("the wait reads the client's own refusal condition", () => {
  assert.match(PANEL, /\n    routeIsStale\(\) \{\n      return advertisedRouteIsStale\(\);\n    \},/);
  assert.match(PANEL, /isStale: \(\) => client\?\.routeIsStale\?\.\(\) === true,/);
  assert.match(PANEL, /if \(advertisedRouteIsStale\(\)\) return false;/);
});

test("an idle send that was refused takes the thinking indicator down", () => {
  const start = PANEL.indexOf("function trackSend(");
  const body = PANEL.slice(start, PANEL.indexOf("function sendNowMsg(", start));
  assert.match(body, /if \(!ok\) \{[\s\S]*?setMsgStatus\(mid, "failed"\);[\s\S]*?if \(!materialize && !agentWorking\) hideThinking\(\);/);
});
