import { test } from "node:test";
import assert from "node:assert/strict";
import { commandEditsGraph, describeChange, diffTurn, marksFor } from "../../web/js/lib/turn-changes.js";

const node = (id, more = {}) => ({ id, type: "KSampler", ...more });
const g = (nodes, links = [], subgraphs) => ({ nodes, links, ...(subgraphs ? { definitions: { subgraphs } } : {}) });
const widgets = (...names) => ({ widgets: names.map((name) => ({ name })) });
const kinds = (list) => list.map((c) => c.kind);

test("a changed value carries its widget name, old value and new value", () => {
  const [c, ...rest] = diffTurn(g([node(1, { widgets_values: [20, 8] })]), g([node(1, { widgets_values: [28, 8] })]), () =>
    widgets("steps", "cfg"));
  assert.equal(rest.length, 0);
  assert.deepEqual([c.widget, c.from, c.to], ["steps", 20, 28]);
  assert.equal(describeChange(c), "KSampler: steps 20 → 28");
});

test("widget values saved by name are compared by name", () => {
  const out = diffTurn(g([node(1, { widgets_values: { fps: 8 } })]), g([node(1, { widgets_values: { fps: 24 } })]));
  assert.deepEqual(out.map((c) => c.widget), ["fps"]);
});

test("moves, resizes and recolors are not changes", () => {
  assert.deepEqual(diffTurn(g([node(1, { pos: [0, 0] })]), g([node(1, { pos: [90, 9], size: [1, 1], color: "#222" })])), []);
});

test("a seed ComfyUI re-rolls is left out, and a fixed one is reported", () => {
  const live = (mode) => () => ({
    widgets: [
      { name: "seed", type: "number", value: 2 },
      { name: "control_after_generate", type: "combo", value: mode, options: { serialize: false, canvasOnly: true, values: ["fixed", "increment", "decrement", "randomize"] } },
    ],
  });
  const run = (mode) =>
    diffTurn(g([node(1, { widgets_values: [1, mode] })]), g([node(1, { widgets_values: [2, mode] })]), live(mode)).length;
  assert.equal(run("randomize"), 0);
  assert.equal(run("fixed"), 1);
});

test("a credential never reaches the card or the canvas", () => {
  const [c] = diffTurn(g([node(1, { widgets_values: ["old-secret"] })]), g([node(1, { widgets_values: ["new-secret"] })]), () =>
    widgets("api_key"));
  assert.doesNotMatch(describeChange(c), /secret/);
  const live = { ...widgets("api_key") };
  live.widgets[0].value = "new-secret";
  const lines = [...marksFor([c], { getNodeById: () => live }).values()].flat().join();
  assert.match(lines, /REDACTED/);
  assert.doesNotMatch(lines, /secret/);
});

test("moving a wire is one change, and a new node's own wires are not listed", () => {
  const before = g([node(1), node(2), node(3)], [[1, 1, 0, 3, 0, "MODEL"]]);
  assert.deepEqual(kinds(diffTurn(before, g([node(1), node(2), node(3)], [[9, 2, 0, 3, 0, "MODEL"]]))), ["connected"]);
  assert.deepEqual(kinds(diffTurn(before, g([node(1), node(2), node(3), node(4)], [[9, 4, 0, 3, 0, "MODEL"]]))), ["added"]);
  assert.deepEqual(kinds(diffTurn(before, g([node(2), node(3)]))), ["removed"]);
  assert.deepEqual(kinds(diffTurn(before, g([node(1), node(2), node(3)]))), ["disconnected"]);
});

test("a wire names the input it goes to", () => {
  const nodes = [node(1, { title: "Prompt" }), node(2, { inputs: [{ name: "model" }, { name: "positive" }] })];
  const [c] = diffTurn(g(nodes), g(nodes, [[1, 1, 0, 2, 1, "CONDITIONING"]]));
  assert.equal(describeChange(c), "Connected Prompt to KSampler › positive");
});

test("renumbered links with the same ends are not a change", () => {
  const nodes = [node(1), node(2)];
  assert.deepEqual(diffTurn(g(nodes, [[1, 1, 0, 2, 0, "X"]]), g(nodes, [[77, 1, 0, 2, 0, "X"]])), []);
});

test("a change inside a subgraph marks the node that holds it", () => {
  const sub = (steps) => [{ id: "sub-1", nodes: [node(5, { widgets_values: [steps] })], links: [] }];
  const holder = { id: 1, type: "sub-1" };
  const out = diffTurn(g([holder], [], sub(20)), g([holder], [], sub(30)), () => widgets("steps"));
  assert.deepEqual([out.length, out[0].graphId], [1, "sub-1"]);
  assert.deepEqual([...marksFor(out, { nodes: [holder], getNodeById: () => null }).keys()], [holder]);
});

test("a mark goes away once the value is no longer the agent's", () => {
  const live = { widgets: [{ name: "steps", value: 28 }] };
  const c = { kind: "value", graphId: null, nodeId: 1, widget: "steps", from: 20, to: 28, raw: 28 };
  const graph = { getNodeById: () => live };
  assert.equal(marksFor([c], graph).size, 1);
  live.widgets[0].value = 20;
  assert.equal(marksFor([c], graph).size, 0);
});

test("looking at the graph is not editing it", () => {
  assert.equal(commandEditsGraph("graph_outline"), false);
  assert.equal(commandEditsGraph("graph_run"), false);
  assert.equal(commandEditsGraph("graph_set_widget"), true);
  assert.equal(commandEditsGraph("workflow_save"), false);
});
