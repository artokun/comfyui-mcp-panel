// comfyui-mcp-panel#2008 (residual) — panel_create_subgraph on a MiniMax H3 group left
// the prompt in `height`. Every link id still resolved, so the #1571 dangling check saw
// nothing. The conversion is now verified by input NAME, the way panel_connect and
// panel_unpack_subgraph already are.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  conversionFeedReaddressRefusal,
  namedInputFeedMismatches,
  namedInputReaddressRefusal,
  rememberConversionFeeds,
  snapshotNamedInputFeeds,
} from "../../web/js/lib/subgraph-conversion-integrity.js";

function graphOf(nodes, links) {
  const byId = new Map(nodes.map((n) => [String(n.id), n]));
  return { _nodes: nodes, links: new Map(links.map((l) => [l.id, l])), getNodeById: (id) => byId.get(String(id)) ?? null };
}
const link = (id, origin_id, origin_slot, target_id, target_slot) => ({ id, origin_id, origin_slot, target_id, target_slot });

/** Before: outer Text 1 → H3 5 `prompt`; outer Int 2 → H3 5 `width`; `height` unfed;
 *  inner Loader 6 → H3 5 `ref_images.ref_image_0`. Nodes 5 and 6 are converted. */
function before() {
  const text = { id: 1, type: "Text", outputs: [{ name: "STRING" }] };
  const int = { id: 2, type: "Int", outputs: [{ name: "INT" }] };
  const loader = { id: 6, type: "LoadImage", inputs: [], outputs: [{ name: "IMAGE" }] };
  const h3 = {
    id: 5,
    type: "MiniMaxH3ReferenceToVideo",
    inputs: [
      { name: "prompt", link: 10 },
      { name: "width", link: 11 },
      { name: "height", link: null },
      { name: "ref_images.ref_image_0", link: 12 },
    ],
    outputs: [],
  };
  const graph = graphOf([text, int, loader, h3], [link(10, 1, 0, 5, 0), link(11, 2, 0, 5, 1), link(12, 6, 0, 5, 3)]);
  return { graph, nodes: [h3, loader] };
}

/** After: wrapper 300 in the parent; inside, the rail (-10) feeds H3 5. `railFor`
 *  maps each interior input name to the rail slot that feeds it; wrapper input k
 *  is fed by `outer[k]` (origin node id). */
function after({ railFor, outer, innerRefLink = true }) {
  const loader = { id: 6, type: "LoadImage", inputs: [], outputs: [{ name: "IMAGE" }] };
  const h3 = {
    id: 5,
    type: "MiniMaxH3ReferenceToVideo",
    inputs: ["prompt", "width", "height", "ref_images.ref_image_0"].map((name) => ({ name, link: null })),
    outputs: [],
  };
  const inner = [];
  let id = 100;
  for (const [name, rail] of Object.entries(railFor)) {
    const idx = h3.inputs.findIndex((i) => i.name === name);
    h3.inputs[idx].link = id;
    inner.push(link(id++, -10, rail, 5, idx));
  }
  if (innerRefLink) {
    h3.inputs[3].link = id;
    inner.push(link(id++, 6, 0, 5, 3));
  }
  const subgraph = graphOf([h3, loader], inner);
  const wrapper = { id: 300, type: "subgraph-uuid", inputs: outer.map((_, k) => ({ name: `in${k}`, link: 200 + k })) };
  const text = { id: 1, type: "Text", outputs: [{ name: "STRING" }] };
  const int = { id: 2, type: "Int", outputs: [{ name: "INT" }] };
  const parentGraph = graphOf([text, int, wrapper], outer.map((origin, k) => link(200 + k, origin, 0, 300, k)));
  return { subgraph, subgraphNode: wrapper, parentGraph };
}

test("#2008 a faithful conversion reports nothing", () => {
  const { graph, nodes } = before();
  const feeds = snapshotNamedInputFeeds(graph, nodes);
  const ctx = after({ railFor: { prompt: 0, width: 1 }, outer: [1, 2] });
  assert.deepEqual(namedInputFeedMismatches(feeds, ctx), []);
});

test("#2008 the reporter's case: the prompt's wire lands on height", () => {
  const { graph, nodes } = before();
  const feeds = snapshotNamedInputFeeds(graph, nodes);
  // The prompt's rail now feeds `height`; `prompt` is left unfed.
  const ctx = after({ railFor: { height: 0, width: 1 }, outer: [1, 2] });
  const found = namedInputFeedMismatches(feeds, ctx);
  assert.deepEqual(
    found.map((m) => [m.name, m.kind]).sort(),
    [["height", "gained"], ["prompt", "lost"]],
  );
  const msg = namedInputReaddressRefusal({ what: "panel_create_subgraph", subgraphNodeId: 300, mismatches: found });
  assert.match(msg, /created subgraph node 300, and it is on the canvas/);
  assert.match(msg, /input "height" was fed by nothing, now by node 1 "STRING"/);
  assert.match(msg, /Ctrl\+Z/);
});

test("#2008 two outer feeds swapped between named inputs are both reported as moved", () => {
  const { graph, nodes } = before();
  const feeds = snapshotNamedInputFeeds(graph, nodes);
  const ctx = after({ railFor: { prompt: 0, width: 1 }, outer: [2, 1] });
  const found = namedInputFeedMismatches(feeds, ctx);
  assert.deepEqual(found.map((m) => [m.name, m.kind]).sort(), [["prompt", "moved"], ["width", "moved"]]);
});

test("#2008 an interior wire that went missing is reported", () => {
  const { graph, nodes } = before();
  const feeds = snapshotNamedInputFeeds(graph, nodes);
  const ctx = after({ railFor: { prompt: 0, width: 1 }, outer: [1, 2], innerRefLink: false });
  const found = namedInputFeedMismatches(feeds, ctx);
  assert.deepEqual(found.map((m) => [m.name, m.kind]), [["ref_images.ref_image_0", "lost"]]);
});

test("#2008 unreadable or ambiguous shapes never invent a finding", () => {
  const { graph, nodes } = before();
  const feeds = snapshotNamedInputFeeds(graph, nodes);
  // An unfed rail (auto-exposed widget) and an unreadable link table are skipped.
  const unfedRail = after({ railFor: { prompt: 0, width: 1, height: 2 }, outer: [1, 2] });
  unfedRail.subgraphNode.inputs.push({ name: "height", link: null });
  assert.deepEqual(namedInputFeedMismatches(feeds, unfedRail), []);
  assert.deepEqual(namedInputFeedMismatches(feeds, { ...unfedRail, subgraph: { getNodeById: () => null } }), []);
  // A different node type under the same id is not the converted node.
  const swapped = after({ railFor: { height: 0, width: 1 }, outer: [1, 2] });
  swapped.subgraph.getNodeById(5).type = "Other";
  assert.deepEqual(namedInputFeedMismatches(feeds, swapped), []);
  // Duplicated input names are unpairable and are not recorded.
  const dup = { id: 9, type: "X", inputs: [{ name: "a", link: null }, { name: "a", link: null }] };
  assert.deepEqual(snapshotNamedInputFeeds(graphOf([dup], []), [dup]), []);
});

test("#2008 both conversion tools run the named check before reporting success", () => {
  const s = readFileSync(new URL("../../web/js/comfyui-mcp-panel.js", import.meta.url), "utf8");
  const convert = s.slice(s.indexOf("function convertSelectionToSubgraph("), s.indexOf("function assertSubgraphNodeLanded("));
  assert.ok(convert.indexOf("snapshotNamedInputFeeds(graph, nodes)") < convert.indexOf("graph.convertToSubgraph("));
  const assertFn = s.slice(s.indexOf("function assertSubgraphConversionSerializable("));
  assert.match(convert, /rememberConversionFeeds\(res, feeds, graph\)/);
  assert.match(assertFn.slice(0, 2500), /conversionFeedReaddressRefusal\(res, node, what\)/);
});

test("#2008 a remembered conversion is checked; an unremembered one (recovery) is not", () => {
  const { graph, nodes } = before();
  const feeds = snapshotNamedInputFeeds(graph, nodes);
  const ctx = after({ railFor: { height: 0, width: 1 }, outer: [1, 2] });
  const res = { subgraph: ctx.subgraph, node: ctx.subgraphNode };
  assert.equal(conversionFeedReaddressRefusal(res, ctx.subgraphNode, "panel_create_subgraph"), null);
  // The parent graph the wrapper lives in is the one the snapshot was read from.
  rememberConversionFeeds(res, feeds, ctx.parentGraph);
  assert.match(conversionFeedReaddressRefusal(res, ctx.subgraphNode, "panel_create_subgraph"), /prompt/);
});
