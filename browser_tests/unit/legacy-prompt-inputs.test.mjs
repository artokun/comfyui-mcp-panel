import { test } from "node:test";
import assert from "node:assert/strict";
import {
  preserveLegacyPromptInputs,
  prepareLegacyPromptOpen,
  legacyPromptInputReply,
  legacyPromptInputsMatch,
} from "../../web/js/lib/legacy-prompt-inputs.js";

const legacy = id => id === "promotion" ? { promote() {} } : null;
const lg = { registered_node_types: { PrimitiveStringMultiline() {} } };
const apply = graph => preserveLegacyPromptInputs(graph, legacy, lg);

function workflow() {
  const slot = { name: "text", type: "STRING", widget: { name: "text" } };
  const host = (id, text) => ({
    id, mode: 0, type: "prompt", inputs: [{ ...slot, link: null }], pos: [-10, -200],
    widgets_values: [text], properties: { proxyWidgets: [["17", "text"]] },
  });
  return {
    version: 0.4, last_node_id: 3, last_link_id: 1, links: [],
    nodes: [host(1, "one"), host(2, "two")],
    definitions: { subgraphs: [{
      id: "prompt", state: { lastNodeId: 18, lastLinkId: 7 },
      inputs: [{ name: "text", type: "STRING", linkIds: [6] }],
      links: [{ id: 6, origin_id: -10, origin_slot: 0, target_id: 17, target_slot: 0, type: "STRING" }],
      nodes: [{ id: 17, type: "CLIPTextEncode", inputs: [{ ...slot, link: 6 }], widgets_values: ["shared"] }],
    }] },
  };
}

test("separate old prompt inputs preserve the definition, existing graph and exact text", () => {
  const graph = workflow();
  graph.nodes[0].widgets_values = [""];
  graph.nodes[1].widgets_values_named = { text: "two" };
  graph.nodes.push({ id: 41, type: "Other" }, { id: 42, type: "Other" });
  graph.links.push([30, 41, 0, 42, 0, "IMAGE"]);
  const original = structuredClone(graph);
  const targets = legacyPromptInputReply(apply(graph)).legacy_prompt_inputs;
  assert.ok(targets.every(t => !("text" in t)));
  assert.deepEqual(targets.map(t => [t.host_node_id, t.node_id, t.widget]), [[1, 43, "value"], [2, 44, "value"]]);
  assert.deepEqual(graph.definitions, original.definitions);
  assert.deepEqual(graph.nodes.slice(2, 4), original.nodes.slice(2));
  assert.deepEqual(graph.links[0], original.links[0]);
  assert.deepEqual(graph.links.slice(1), [[31, 43, 0, 1, 0, "STRING"], [32, 44, 0, 2, 0, "STRING"]]);
  assert.equal(graph.last_node_id, 44);
  assert.equal(graph.last_link_id, 32);
  for (const [index, node] of graph.nodes.slice(4).entries()) {
    assert.equal(node.type, "PrimitiveStringMultiline");
    assert.deepEqual(node.widgets_values, original.nodes[index].widgets_values);
    assert.equal(graph.nodes[index].inputs[0].link, node.outputs[0].links[0]);
    assert.deepEqual(graph.nodes[index].widgets_values, []);
    assert.equal(graph.nodes[index].widgets_values_named, undefined);
    assert.ok(node.pos[0] + node.size[0] < -10);
  }
  const converted = structuredClone(graph);
  assert.deepEqual(apply(graph), []);
  assert.deepEqual(graph, converted);
});

test("allocation respects nested IDs and retained counters when the root counters lag", () => {
  const graph = workflow();
  graph.nodes[1].widgets_values_named = { text: "  {a|b} // note\n松  " };
  delete graph.nodes[1].widgets_values;
  apply(graph);
  assert.equal(graph.last_node_id, 20);
  assert.equal(graph.last_link_id, 9);
  assert.deepEqual(graph.nodes[3].widgets_values, ["  {a|b} // note\n松  "]);
});

test("native, unknown, connected, ambiguous and unrelated graphs stay unchanged", () => {
  for (const stores of [() => null, () => ({ promote() {} })]) {
    const graph = workflow();
    assert.deepEqual(preserveLegacyPromptInputs(graph, stores, lg), []);
    assert.deepEqual(graph, workflow());
  }
  for (const edit of [
    g => { g.nodes.pop(); },
    g => { g.version = 1; },
    g => { g.nodes[1].widgets_values = ["one"]; },
    g => { g.nodes[1].widgets_values_named = { text: "conflicting" }; },
    g => { g.nodes[1].widgets_values.push(10); },
    g => { g.nodes[1].inputs[0].link = 0; },
    g => { g.nodes[1].properties.proxyWidgets[0][0] = "12"; },
    g => { g.nodes[1].mode = 4; },
    g => { g.definitions.subgraphs[0].nodes[0].type = "Other"; },
    g => { g.definitions.subgraphs[0].inputs[0].linkIds.push(8); },
    g => { g.definitions.subgraphs[0].links[0].target_slot = 1; },
    g => { g.definitions.subgraphs[0].links[0].origin_id = 1; },
    g => { g.definitions.subgraphs.push(structuredClone(g.definitions.subgraphs[0])); },
    g => { g.definitions.subgraphs[0].links.push({ id: 2, origin_id: -10 }); },
    g => { g.links.push([5, 3, 0, 2, 0, "STRING"]); },
    g => { g.nodes[1].id = 1; },
  ]) {
    const graph = workflow();
    edit(graph);
    const before = structuredClone(graph);
    assert.deepEqual(apply(graph), [], String(edit));
    assert.deepEqual(graph, before);
  }
});

test("an unavailable input node or exhausted IDs stop before touching the import", () => {
  const graph = workflow();
  assert.throws(() => preserveLegacyPromptInputs(graph, legacy, {}), /PrimitiveStringMultiline/);
  assert.deepEqual(graph, workflow());
  graph.last_node_id = Number.MAX_SAFE_INTEGER;
  const before = structuredClone(graph);
  assert.throws(() => apply(graph), /unique IDs/);
  assert.deepEqual(graph, before);
});

test("a fresh 1.61 open keeps the text connection when the legacy CLIP input comes first", () => {
  const graph = workflow();
  const def = graph.definitions.subgraphs[0];
  const inner = def.nodes[0];
  inner.inputs.push({ name: "clip", type: "CLIP", link: null });
  inner.widgets_values_named = { text: "shared" };
  prepareLegacyPromptOpen(graph, legacy, lg);
  assert.deepEqual(def.state, { lastNodeId: 20, lastLinkId: 9 });
  assert.equal(def.links[0].target_slot, 1);
  assert.equal(inner.inputs[1].name, "text");
  assert.equal(inner.inputs[1].link, def.links[0].id);
  assert.deepEqual(inner.widgets_values, ["shared"]);
  assert.equal(inner.widgets_values_named, undefined);
});

test("the reply requires live text and wires on both copies", () => {
  const graph = workflow();
  const inputs = apply(graph);
  assert.deepEqual(legacyPromptInputReply([]), {});
  const root = {
    getNodeById: id => graph.nodes.find(n => n.id === id),
    links: new Map(graph.links.map(([id, origin_id, origin_slot, target_id, target_slot, type]) =>
      [id, { origin_id, origin_slot, target_id, target_slot, type }])),
  };
  for (const host of graph.nodes.slice(0, 2)) host.subgraph = graph.definitions.subgraphs[0];
  for (const n of graph.nodes.slice(2)) n.widgets = [{ name: "value", value: n.widgets_values[0] }];
  assert.equal(legacyPromptInputsMatch(inputs, root), true);
  graph.nodes[3].widgets[0].value = "one";
  assert.equal(legacyPromptInputsMatch(inputs, root), false);
  graph.nodes[3].widgets[0].value = "two";
  root.links.get(9).target_id = 1;
  assert.equal(legacyPromptInputsMatch(inputs, root), false);
  root.links.delete(9);
  assert.equal(legacyPromptInputsMatch(inputs, root), false);
});
