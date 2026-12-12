/**
 * #2192 recurrence — after panel_remove_node removed nodes 744/745, panel_get_errors
 * still returned node 744's `value_not_in_list` error. #2195 only falsified
 * `return_type_mismatch` and (deliberately) never reads "the id does not resolve"
 * as evidence. Two positive falsifiers close the gap:
 *   - a node the PANEL removed (same graph object, local id and class) is evidence;
 *   - a `value_not_in_list` whose widget now holds a value from the server's own
 *     list (the one in the rejection) is repaired.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { noteNodeRemoved, pruneContradictedNodeErrors } from "../../web/js/lib/asset-staleness.js";

function makeGraph(nodes) {
  const byId = new Map(nodes.map((n) => [String(n.id), n]));
  const graph = {
    _nodes: nodes,
    links: {},
    getNodeById: (id) => byId.get(String(id)) ?? null,
    remove(node) {
      byId.delete(String(node.id));
      nodes.splice(nodes.indexOf(node), 1);
    },
  };
  for (const n of nodes) n.graph = graph;
  return graph;
}

const notInList = (received, list = ["b.png", "c.png"]) => ({
  type: "value_not_in_list",
  message: "Value not in list",
  details: `image: '${received}' not in [...]`,
  extra_info: { input_name: "image", input_config: [list, {}], received_value: received },
});

function loadImage(id, value, extra = {}) {
  return { id, type: "LoadImage", comfyClass: "LoadImage", inputs: [], widgets: [{ name: "image", value }], ...extra };
}

// ── value_not_in_list ─────────────────────────────────────────────────────────

test("#2192 values: a widget now holding a value from the server's list is repaired", () => {
  const graph = makeGraph([loadImage(5, "b.png")]);
  const out = pruneContradictedNodeErrors(graph, { 5: { class_type: "LoadImage", errors: [notInList("a.png")] } });
  assert.equal(out.nodeErrors, null);
  assert.match(out.dropped[0].contradicted_by, /image on node 5 now holds a value from the list/);
  assert.equal(out.dropped[0].errors.length, 1, "the withheld error is still carried in full");
});

test("#2192 values: still the rejected value, or a value outside the list, is kept", () => {
  for (const value of ["a.png", "z.png"]) {
    const graph = makeGraph([loadImage(5, value)]);
    const nodeErrors = { 5: { class_type: "LoadImage", errors: [notInList("a.png")] } };
    assert.deepEqual(pruneContradictedNodeErrors(graph, nodeErrors).nodeErrors, nodeErrors, value);
  }
});

test("#2192 values: no list, no received value, no widget, or a linked input proves nothing", () => {
  const cases = [
    [loadImage(5, "b.png"), { ...notInList("a.png"), extra_info: { input_name: "image", received_value: "a.png" } }],
    [loadImage(5, "b.png"), { ...notInList("a.png"), extra_info: { input_name: "image", input_config: [["b.png"], {}] } }],
    [{ ...loadImage(5, "b.png"), widgets: [] }, notInList("a.png")],
    [loadImage(5, "b.png", { inputs: [{ name: "image", link: 12 }] }), notInList("a.png")],
  ];
  for (const [node, error] of cases) {
    const graph = makeGraph([node]);
    const nodeErrors = { 5: { class_type: "LoadImage", errors: [error] } };
    assert.deepEqual(pruneContradictedNodeErrors(graph, nodeErrors).nodeErrors, nodeErrors);
  }
});

test("#2192 values: only the repaired error leaves; a sibling error stays", () => {
  const graph = makeGraph([loadImage(5, "b.png")]);
  const other = { type: "required_input_missing", message: "x" };
  const out = pruneContradictedNodeErrors(graph, { 5: { class_type: "LoadImage", errors: [notInList("a.png"), other] } });
  assert.deepEqual(out.nodeErrors, { 5: { class_type: "LoadImage", errors: [other] } });
});

// ── removal by the panel ──────────────────────────────────────────────────────

test("#2192 removed: the reporter's 744 — a node the panel removed drops its error", () => {
  const n744 = { id: 744, type: "LoadImage", comfyClass: "LoadImage", inputs: [], widgets: [] };
  const graph = makeGraph([n744, loadImage(1, "b.png")]);
  graph.remove(n744);
  noteNodeRemoved(graph, n744);
  const out = pruneContradictedNodeErrors(graph, { 744: { class_type: "LoadImage", errors: [notInList("a.png")] } });
  assert.equal(out.nodeErrors, null);
  assert.match(out.dropped[0].contradicted_by, /node 744 \(LoadImage\) was removed/);
});

test("#2192 removed: a different class under the same id, or no record at all, is kept", () => {
  const n744 = { id: 744, type: "KSampler", comfyClass: "KSampler" };
  const graph = makeGraph([n744]);
  graph.remove(n744);
  noteNodeRemoved(graph, n744);
  const wrongClass = { 744: { class_type: "LoadImage", errors: [{ message: "boom" }] } };
  assert.deepEqual(pruneContradictedNodeErrors(graph, wrongClass).nodeErrors, wrongClass);
  const unrecorded = { 745: { class_type: "KSampler", errors: [{ message: "boom" }] } };
  assert.deepEqual(pruneContradictedNodeErrors(graph, unrecorded).nodeErrors, unrecorded);
  // A removal in ANOTHER graph object is not evidence about this one.
  const other = makeGraph([]);
  const entry = { 744: { class_type: "KSampler", errors: [{ message: "boom" }] } };
  assert.deepEqual(pruneContradictedNodeErrors(other, entry).nodeErrors, entry);
});

test("#2192 removed: a node that comes back (undo) clears its removal record", () => {
  const n9 = { id: 9, type: "KSampler", comfyClass: "KSampler" };
  const graph = makeGraph([n9]);
  noteNodeRemoved(graph, n9);
  const entry = { 9: { class_type: "KSampler", errors: [{ message: "boom" }] } };
  // Present again: kept, and the stale record is forgotten…
  assert.deepEqual(pruneContradictedNodeErrors(graph, entry).nodeErrors, entry);
  // …so a later absence (e.g. mid-load) is absence of evidence again.
  graph.remove(n9);
  assert.deepEqual(pruneContradictedNodeErrors(graph, entry).nodeErrors, entry);
});

test("#2192 removed: a node removed inside a subgraph drops its scoped entry", () => {
  const inner252 = { id: 252, type: "ImpactSwitch", comfyClass: "ImpactSwitch" };
  const inner = makeGraph([inner252]);
  const root = makeGraph([{ id: 249, type: "SubgraphNode", subgraph: inner }]);
  inner.remove(inner252);
  noteNodeRemoved(inner, inner252);
  const out = pruneContradictedNodeErrors(root, { "249:252": { class_type: "ImpactSwitch", errors: [{ message: "x" }] } });
  assert.equal(out.nodeErrors, null);
  // The same local id at ROOT is a different node and is not touched.
  const rootEntry = { 252: { class_type: "ImpactSwitch", errors: [{ message: "x" }] } };
  assert.deepEqual(pruneContradictedNodeErrors(root, rootEntry).nodeErrors, rootEntry);
});

test("#2192 removed: graph_remove_node records each node that actually left", () => {
  const src = readFileSync(new URL("../../web/js/comfyui-mcp-panel.js", import.meta.url), "utf8");
  const start = src.indexOf("  graph_remove_node(args = {}) {");
  const body = src.slice(start, src.indexOf("\n  graph_clear() {", start));
  const loop = body.indexOf("for (const { node } of gone) {");
  assert.ok(loop > -1);
  assert.ok(body.indexOf("noteNodeRemoved(graph, node);", loop) > loop, "only nodes that left are recorded");
});
