import test from "node:test";
import assert from "node:assert/strict";
import { apiImportProvesTarget } from "../../web/js/lib/graph-binding.js";

function fixture() {
  const node = { id: "7", type: "EmptyImage", widgets_values: [64] };
  const snapshot = { id: "a", nodes: [node], links: [] };
  const prior = { nodes: [] };
  const sibling = { isModified: true, changeTracker: { activeState: prior } };
  return {
    rootGraph: { _nodes: [node], serialize: () => snapshot },
    apiData: { 7: { class_type: "EmptyImage", inputs: { width: 64 } } },
    state: structuredClone(snapshot),
    before: { uuid: "owner", state: {}, nodes: new Set(), otherStates: new Map([[sibling, prior]]) },
    others: [sibling],
  };
}

test("an API import can bind beside a different dirty workflow with an unchanged snapshot", () => {
  assert.equal(apiImportProvesTarget(fixture()), true);
});

for (const [reason, alter] of [
  ["stale tracker", (f) => { f.before.state = f.state; }],
  ["old node objects", (f) => f.before.nodes.add(f.rootGraph._nodes[0])],
  ["different import", (f) => { f.apiData[7].class_type = "PreviewImage"; }],
  ["partial import", (f) => { f.apiData[8] = f.apiData[7]; }],
  ["duplicate id", (f) => { f.apiData[8] = f.apiData[7]; f.rootGraph._nodes.push({ ...f.rootGraph._nodes[0] }); }],
  ["wrong widgets", (f) => { f.state.nodes[0].widgets_values[0] = 128; }],
  ["different graph id", (f) => { f.state.id = "b"; }],
  ["foreign stamp", (f) => { f.state.extra = { comfyui_mcp: { workflow_uuid: "other" } }; }],
  ["another tab changed", (f) => { f.others[0].changeTracker.activeState = { nodes: [] }; }],
  ["another tab closed", (f) => { f.others = []; }],
  ["unreadable tabs", (f) => { f.others = null; }],
  ["unreadable root", (f) => { f.rootGraph.serialize = () => { throw new Error("unavailable"); }; }],
]) {
  test("API import proof refuses " + reason, () => {
    const f = fixture();
    alter(f);
    assert.equal(apiImportProvesTarget(f), false);
  });
}

for (const dirty of [false, true]) {
  test("API import proof refuses an identical " + (dirty ? "dirty" : "clean") + " sibling", () => {
    const f = fixture();
    const sibling = f.others[0];
    sibling.isModified = dirty;
    sibling.changeTracker.activeState = structuredClone(f.state);
    f.before.otherStates.set(sibling, sibling.changeTracker.activeState);
    assert.equal(apiImportProvesTarget(f), false);
  });
}
