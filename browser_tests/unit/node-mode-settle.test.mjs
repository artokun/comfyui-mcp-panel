// #2262 — panel_set_node_mode said "bypass" for rgthree Mute / Bypass Repeaters and
// the SaveVideo they drive, while the next outline read "mute". rgthree's Relay
// re-asserts its derived mode through the Repeater every 500 ms, after the
// handler's immediate read-back. The handler now waits, re-reads, and reports the
// mode the node ends up holding.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  BASE_MODE_SETTLE_MS,
  NODE_MODE_RELAY_TYPE,
  NODE_MODE_REPEATER_TYPE,
  RELAY_STABILIZE_PERIOD_MS,
  describeModeReversion,
  findRgthreeModeControllers,
  modeSettleDelayMs,
  readSettledNodeMode,
} from "../../web/js/lib/node-mode-settle.js";

const panelSrc = readFileSync(new URL("../../web/js/comfyui-mcp-panel.js", import.meta.url), "utf8");
const methodMatch = panelSrc.match(/async graph_set_node_mode\(\{ node_id, mode, force \}\) \{[\s\S]*?\n  \},/);
assert.ok(methodMatch, "could not locate graph_set_node_mode in panel source");

/** SaveVideo 11 → Repeater 17 ← Relay 30 ← KSampler 5, the reporter's wiring. */
function relayGraph() {
  const nodes = new Map();
  const links = {};
  const add = (id, type, title = type) => {
    const n = { id, type, title, mode: 0, inputs: [], outputs: [] };
    nodes.set(id, n);
    return n;
  };
  let nextLink = 1;
  const link = (from, to) => {
    const id = nextLink++;
    links[id] = { id, origin_id: from.id, target_id: to.id };
    from.outputs.push({ links: [id] });
    to.inputs.push({ link: id });
  };
  const sampler = add(5, "KSampler");
  const relay = add(30, NODE_MODE_RELAY_TYPE, "Relay");
  const repeater = add(17, NODE_MODE_REPEATER_TYPE, "Repeater");
  const save = add(11, "SaveVideo");
  const loner = add(40, "PreviewImage");
  link(sampler, relay);
  link(relay, repeater);
  link(save, repeater);
  const graph = {
    links,
    getNodeById: (id) => nodes.get(id) ?? null,
    beforeChange() {},
    afterChange() {},
    setDirtyCanvas() {},
  };
  return { graph, sampler, relay, repeater, save, loner };
}

function realSetNodeMode(graph, { onSettle = () => {} } = {}) {
  const sleeps = [];
  const fn = new Function(
    "getGraphCtx",
    "resolveNode",
    "normalizeLegacyNodeId",
    "unsafeBypassMappings",
    "findRgthreeModeControllers",
    "modeSettleDelayMs",
    "readSettledNodeMode",
    "describeModeReversion",
    `const executors = { ${methodMatch[0]} }; return executors.graph_set_node_mode;`,
  )(
    () => ({ graph }),
    (g, id) => {
      const n = g.getNodeById(id);
      if (!n) throw new Error(`No node with id ${id}`);
      return n;
    },
    (id) => id,
    () => [],
    findRgthreeModeControllers,
    modeSettleDelayMs,
    (node, opts) =>
      readSettledNodeMode(node, {
        ...opts,
        nextFrame: async () => {},
        sleep: async (ms) => {
          sleeps.push(ms);
          onSettle(node);
        },
      }),
    describeModeReversion,
  );
  return { fn, sleeps };
}

test("#2262 a relay two links away is found through the repeater", () => {
  const { graph, save, repeater, loner } = relayGraph();
  const fromSave = findRgthreeModeControllers(graph, save);
  assert.deepEqual(fromSave.relays.map((n) => n.id), [30]);
  assert.deepEqual(fromSave.repeaters.map((n) => n.id), [17]);
  const fromRepeater = findRgthreeModeControllers(graph, repeater);
  assert.deepEqual(fromRepeater.relays.map((n) => n.id), [30]);
  assert.deepEqual(findRgthreeModeControllers(graph, loner), { relays: [], repeaters: [] });
});

test("#2262 the settle outlasts one relay period only when a relay is near", () => {
  assert.equal(modeSettleDelayMs({ relays: [], repeaters: [] }), BASE_MODE_SETTLE_MS);
  assert.ok(modeSettleDelayMs({ relays: [{ id: 30 }], repeaters: [] }) > RELAY_STABILIZE_PERIOD_MS);
});

test("#2262 readSettledNodeMode reads AFTER the frame and the settle", async () => {
  const order = [];
  const node = { mode: 4 };
  const mode = await readSettledNodeMode(node, {
    delayMs: 10,
    nextFrame: async () => order.push("frame"),
    sleep: async () => {
      order.push("sleep");
      node.mode = 2;
    },
  });
  assert.deepEqual(order, ["frame", "sleep"]);
  assert.equal(mode, 2);
});

test("#2262 a mode the relay changes back is reported as NOT applied, naming the relay", async () => {
  const { graph, save } = relayGraph();
  save.mode = 2;
  // The relay's stabilize() runs during the settle and re-mutes the SaveVideo.
  const { fn, sleeps } = realSetNodeMode(graph, { onSettle: (node) => { node.mode = 2; } });
  const result = await fn({ node_id: 11, mode: "bypass" });
  assert.equal(result.applied, false);
  assert.equal(result.mode, "mute", "the reply reports the mode the node holds");
  assert.equal(result.requested_mode, "bypass");
  assert.equal(result.previous_mode, "mute");
  assert.match(result.reason, /Relay 30 \(Relay\)/);
  assert.match(result.reason, /NOT in the requested mode/);
  assert.ok(sleeps[0] > RELAY_STABILIZE_PERIOD_MS, "waited at least one relay period");
});

test("#2262 a mode that holds through the settle is reported as before", async () => {
  const { graph, loner } = relayGraph();
  const { fn, sleeps } = realSetNodeMode(graph);
  assert.deepEqual(await fn({ node_id: 40, mode: "mute" }), { node_id: 40, mode: "mute", previous_mode: "active" });
  assert.deepEqual(sleeps, [BASE_MODE_SETTLE_MS], "no relay near: only the short settle");
});
