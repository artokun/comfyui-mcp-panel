import { test } from "node:test";
import assert from "node:assert/strict";
import {
  apiImportProvesTarget,
  describeGraphStateDifference,
  graphRootMatchesState,
  graphRootReproducesStateContent,
} from "../../web/js/lib/graph-binding.js";

function workflow() {
  return {
    nodes: [
      { id: 1, type: "EmptyImage", outputs: [{ name: "IMAGE", type: "IMAGE", links: [71, 72] }],
        widgets_values: [64, 64, 1], properties: { authored: true } },
      { id: 2, type: "Any Switch (rgthree)", inputs: [
        { name: "any_01", type: "IMAGE", link: 71 },
        { name: "any_02", type: "IMAGE", link: 72 },
        { name: "any_03", type: "IMAGE", link: null },
      ] },
    ],
    links: [[71, 1, 0, 2, 0, "IMAGE"], [72, 1, 0, 2, 1, "IMAGE"]],
    groups: [],
  };
}

function imported(state, actual, sibling) {
  const others = sibling ? [{ changeTracker: { activeState: sibling } }] : [];
  return apiImportProvesTarget({
    rootGraph: { _nodes: actual.nodes, serialize: () => actual },
    state,
    before: { nodes: new Set(), state: {}, otherStates: new Map(others.map(w => [w, sibling])) },
    apiData: Object.fromEntries(state.nodes.map(n => [n.id, { class_type: n.type }])),
    others,
  });
}

test("an API import can reorder the root link table only", () => {
  const state = workflow();
  const actual = structuredClone(state);
  actual.links.reverse();
  const before = structuredClone(actual);
  assert.equal(imported(state, actual), true);
  assert.equal(imported(actual, state), true);
  assert.deepEqual(actual, before);
  assert.deepEqual(state, workflow());
  // A sibling with the same graph in either order still blocks the proof.
  assert.equal(imported(state, actual, structuredClone(state)), false);
  assert.equal(imported(state, state, structuredClone(actual)), false);
  // API imports get no workflow_open allowances for slot or widget changes.
  actual.nodes[0].outputs[0].dir = 4;
  assert.equal(imported(state, actual), false);
});

test("reordered API links cannot hide rewiring, changed content or invalid references", () => {
  for (const modify of [
    graph => { graph.links[0][4] = 0; },
    graph => { graph.links[1][5] = "VIDEO"; },
    graph => { graph.links[1][0] = graph.links[0][0]; },
    graph => { graph.nodes[0].outputs[0].links.reverse(); },
    graph => { graph.nodes[0].widgets_values[0] = 96; },
    graph => { graph.nodes[1].inputs[1].link = null; },
    graph => { graph.links.pop(); },
  ]) {
    const state = workflow();
    const actual = structuredClone(state);
    actual.links.reverse();
    modify(actual);
    assert.equal(imported(state, actual), false);
  }
  const broken = workflow();
  broken.nodes[1].inputs[0].link = null;
  const actual = structuredClone(broken);
  actual.links.reverse();
  assert.equal(imported(broken, actual), false);
});

const proof = (state, actual, watched) => graphRootReproducesStateContent({
  state, rootGraph: { serialize: () => actual }, loadRanToCompletion: watched,
});

test("#2501 an observed open can reorder intact link tuples and rebuild default slot directions", () => {
  const state = workflow();
  const actual = structuredClone(state);
  actual.links.reverse();
  const rootGraph = { serialize: () => actual };
  for (const mode of ["links", "directions"]) {
    if (mode === "directions") {
      actual.nodes[1].inputs[2].dir = 3;
      actual.nodes[0].outputs[0].dir = 4;
    }
    const snapshot = structuredClone(actual);
    const result = proof(state, actual, true);
    assert.equal(result.linksReordered, true);
    assert.equal(result.normalizedOnly, true);
    assert.equal(result.exact, false);
    assert.equal(graphRootMatchesState({ rootGraph, state }), false);
    assert.ok(describeGraphStateDifference({ rootGraph, state }).surfaces.includes("links"));
    assert.deepEqual(state, workflow());
    assert.deepEqual(actual, snapshot);
    for (const watched of [false, null, undefined, "true"]) {
      const rejected = proof(state, actual, watched);
      assert.equal(rejected.proven || rejected.presentationOnly || rejected.normalizedOnly, false);
    }
  }
});

test("a PreviewImage without widgets can omit its empty values when links reorder", () => {
  const state = workflow();
  state.nodes.push({ id: 3, type: "PreviewImage", widgets_values: [], widgets_values_named: {} });
  const actual = structuredClone(state);
  actual.links.reverse();
  delete actual.nodes[2].widgets_values;
  delete actual.nodes[2].widgets_values_named;
  assert.equal(proof(state, actual, true).linksReordered, true);
  assert.equal(proof(actual, state, true).linksReordered, true);
  assert.equal(proof(state, actual, false).normalizedOnly, false);
  assert.equal(graphRootMatchesState({ state, rootGraph: { serialize: () => actual } }), false);
  // Frontend 1.43.18 writes the empty array without the named map.
  delete state.nodes[2].widgets_values_named;
  assert.equal(proof(state, actual, true).linksReordered, true);
  assert.equal(proof(actual, state, true).linksReordered, true);
  assert.equal(proof(state, actual, false).normalizedOnly, false);
  assert.equal(imported(state, actual), false);
  for (const patch of [{ widgets_values: [0] }, { widgets_values_named: { preview: false } },
    { widgets_values_named: [] }, { widgets_values_named: null }, { widgets_values: null }, { mode: 4 }]) {
    const changed = structuredClone(state);
    Object.assign(changed.nodes[2], patch);
    assert.equal(proof(changed, actual, true).normalizedOnly, false);
  }
  state.nodes[2].type = actual.nodes[2].type = "OtherPreview";
  assert.equal(proof(state, actual, true).normalizedOnly, false);
});

for (const [name, edit] of Object.entries({
  endpoint: g => { g.links[0][3] = 1; },
  slot: g => { g.links[0][4] = 0; },
  "changed ID": g => { g.links[0][0] = 75; },
  "duplicate ID": g => { g.links[0][0] = 71; },
  "link type": g => { g.links[0][5] = "MASK"; },
  "input link": g => { g.nodes[1].inputs[1].link = null; },
  "output link order": g => { g.nodes[0].outputs[0].links.reverse(); },
  "wildcard slot": g => { g.nodes[1].inputs[0].type = "*"; },
  "changed slot direction": g => { g.nodes[1].inputs[0].dir = 4; },
  "renamed slot": g => { g.nodes[1].inputs[1].name = "other"; },
  widget: g => { g.nodes[0].widgets_values[0] = 80; },
  properties: g => { g.nodes[0].properties.authored = false; },
  mode: g => { g.nodes[0].mode = 4; },
  "missing link": g => { g.links.pop(); },
  "extra node": g => { g.nodes.push({ id: 3, type: "EmptyImage" }); },
  "new group": g => { g.groups.push({ title: "new" }); },
  "new reroute": g => { g.reroutes = [{ id: 3 }]; },
  "extra link attributes": g => { g.links[0].push({ config: "different" }); },
})) {
  test("#2501 a reordered table cannot hide a different " + name, () => {
    const state = workflow();
    const actual = structuredClone(state);
    actual.links.reverse();
    edit(actual);
    const result = proof(state, actual, true);
    assert.equal(result.proven || result.presentationOnly || result.normalizedOnly, false);
  });
}

test("#2501 no proof from malformed, duplicated, unsupported or dangling links", () => {
  for (const edit of [
    g => { g.links[1][0] = 71; },
    g => { g.links[1][2] = -1; },
    g => { g.links[0].push(null); },
    g => { g.links[0][5] = {}; },
    g => { g.links[0][3] = 10; },
    g => { g.links[1][4] = 0; },
    g => { g.nodes[0].outputs[0].links = [71]; },
    g => { g.nodes[1].inputs[0].link = 123; },
    g => { g.nodes[0].id = "1"; },
  ]) {
    const state = workflow();
    edit(state);
    const actual = structuredClone(state);
    actual.links.reverse();
    const result = proof(state, actual, true);
    assert.equal(result.proven || result.presentationOnly || result.normalizedOnly, false);
  }
});
