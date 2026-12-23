import { test } from "node:test";
import assert from "node:assert/strict";
import { commandEditsGraph, describeChange, diffTurn, marksFor, showTurnMarks, withRolledSeeds } from "../../web/js/lib/turn-changes.js";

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

test("everything about how the graph is laid out is one plain line", () => {
  const same = { pos: [0, 0], size: [9, 9] };
  const before = { ...g([node(1, same), node(2, same)]), groups: [{ title: "A", bounding: [0, 0, 9, 9] }], reroutes: [{ id: 1, pos: [5, 5], linkIds: [1] }] };
  const edits = {
    move: { nodes: [node(1, { ...same, pos: [90, 9] }), node(2, same)] },
    resize: { nodes: [node(1, { ...same, size: [1, 1] }), node(2, same)] },
    recolor: { nodes: [node(1, { ...same, color: "#222" }), node(2, same)] },
    collapse: { nodes: [node(1, { ...same, flags: { collapsed: true } }), node(2, same)] },
    group: { groups: [{ title: "B", bounding: [0, 0, 9, 9] }] },
    ungroup: { groups: [] },
    reroute: { reroutes: [{ id: 1, pos: [6, 5], linkIds: [1] }] },
  };
  for (const [name, edit] of Object.entries(edits)) {
    const out = diffTurn(before, { ...before, ...edit });
    assert.deepEqual(out.map(describeChange), ["Layout changed"], name);
    assert.equal(marksFor(out, { getNodeById: () => null }).size, 0);
  }
  const all = diffTurn(before, { ...before, ...edits.move, ...edits.ungroup });
  assert.equal(all.length, 1);
});

test("a change with no words of its own still counts", () => {
  const before = { ...g([node(1, { properties: { a: 1 }, widgets_values: [{ lora: "x", on: true }, 5] })]), extra: { linearData: 1 } };
  const edits = {
    property: g([node(1, { properties: { a: 2 }, widgets_values: [{ lora: "x", on: true }, 5] })]),
    "table widget": g([node(1, { properties: { a: 1 }, widgets_values: [{ lora: "x", on: false }, 5] })]),
    "unnamed widget": g([node(1, { properties: { a: 1 }, widgets_values: [{ lora: "x", on: true }, 6] })]),
    "values gone": g([node(1, { properties: { a: 1 } })]),
  };
  for (const [name, after] of Object.entries(edits))
    assert.deepEqual(diffTurn(before, { extra: before.extra, ...after }).map(describeChange), ["Other changes"], name);
  assert.deepEqual(kinds(diffTurn(before, { ...before, extra: { linearData: 2 } })), ["other"]);
});

test("the view, counters, drawing order and link numbers are not changes", () => {
  const before = { ...g([node(1, { order: 0, flags: {} }), node(2, { order: 1, inputs: [{ name: "a", link: 1 }] })], [[1, 1, 0, 2, 0, "X"]]), last_link_id: 1, extra: { ds: { scale: 1 } } };
  const after = { ...g([node(2, { order: 0, inputs: [{ name: "a", link: 9 }] }), node(1, { order: 1, flags: { collapsed: false } })], [[9, 1, 0, 2, 0, "X"]]), last_link_id: 9, extra: { ds: { scale: 2 }, frontendVersion: "2" } };
  assert.deepEqual(diffTurn(before, after), []);
});

test("a wire led through another reroute dot is a layout change, in either saved form", () => {
  const nodes = [node(1), node(2)], links = [[1, 1, 0, 2, 0, "X"]];
  const old = (id) => ({ ...g(nodes, links), extra: { linkExtensions: [{ id: 1, parentId: id }], reroutes: [{ id: 1, pos: [0, 0] }, { id: 2, pos: [5, 5] }] } });
  assert.deepEqual(kinds(diffTurn(old(1), old(2))), ["layout"]);
  const sub = (id) => g(nodes, [], [{ id: "s", nodes, links: [{ id: 1, origin_id: 1, origin_slot: 0, target_id: 2, target_slot: 0, parentId: id }] }]);
  assert.deepEqual(kinds(diffTurn(sub(1), sub(2))), ["layout"]);
});

test("a seed ComfyUI re-rolls is left out, and a fixed one is reported", () => {
  const live = (mode) => () => ({
    widgets: [
      { name: "seed", type: "number", value: 2 },
      { name: "control_after_generate", type: "combo", value: mode, options: { serialize: false, canvasOnly: true, values: ["fixed", "increment", "decrement", "randomize"] } },
    ],
  });
  const at = (seed, mode) => g([node(1, { widgets_values: [seed, mode] })]);
  const seen = (mode, typed, asQueued = 1) => {
    const base = withRolledSeeds(at(1, mode), at(asQueued, mode), at(2, mode), live(mode)); // a run was queued here
    return diffTurn(base, at(typed, mode), live(mode)).length;
  };
  assert.equal(seen("randomize", 2), 0);
  assert.equal(seen("fixed", 2), 1);
  assert.equal(seen("randomize", 4242), 1); // typed after the run
  for (const mode of ["randomize", "increment", "decrement"]) assert.equal(seen(mode, 2, 4242), 1, mode); // typed before it
  assert.equal(diffTurn(at(1, "randomize"), at(2, "randomize"), live("randomize")).length, 1); // nothing ran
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

test("a wire at the edge of a subgraph counts, and so does a loose wire", () => {
  const wire = (id, origin_id, target_id, target_slot = 0) => ({ id, origin_id, origin_slot: 0, target_id, target_slot });
  const sub = (links, more) => g([node(1)], [], [{ id: "s", nodes: [node(5), node(6)], links, ...more }]);
  for (const [name, a, b] of [
    ["output moved", [wire(1, 5, -20)], [wire(2, 6, -20)]],
    ["output removed", [wire(1, 5, -20)], []],
    ["input added", [], [wire(1, -10, 5)]],
    ["input instead of a node", [wire(1, 6, 5)], [wire(2, -10, 5)]],
  ]) assert.deepEqual(kinds(diffTurn(sub(a), sub(b))), ["other"], name);
  assert.deepEqual(diffTurn(sub([wire(1, 5, -20)]), sub([wire(9, 5, -20)])), []);
  assert.deepEqual(kinds(diffTurn(sub([], { floatingLinks: [wire(1, -1, 5)] }), sub([], { floatingLinks: [wire(1, -1, 6)] }))), ["other"]);
  assert.deepEqual(kinds(diffTurn(sub([]), sub([], { extra: { BlueprintDescription: "mine" } }))), ["other"]);
});

test("a node property may be called link, and false is not the same as unset", () => {
  const p = (properties) => g([node(1, { properties })]);
  for (const [a, b] of [[{ link: "a" }, { link: "b" }], [{ links: [1] }, { links: [2] }], [{ x: null }, { x: false }]])
    assert.deepEqual(kinds(diffTurn(p(a), p(b))), ["other"]);
});

test("a label stays on its own node, at every zoom, and leaves a small node's title readable", () => {
  const upper = { id: 1, pos: [0, 30], size: [140, 46], flags: {} };
  const lower = { id: 2, pos: [0, 136], size: [270, 106], flags: {} };
  const graph = { _nodes: [upper, lower], getNodeById: (id) => graph._nodes.find((n) => n.id === id) };
  for (const scale of [1, 0.4414, 0.31]) {
    const boxes = [];
    let font = 0, filled = null;
    const ctx = new Proxy({
      set font(v) { font = parseFloat(v.split(" ")[1]); },
      measureText: (t) => ({ width: t.length * font * 0.55 }),
      roundRect: (...r) => { filled = r; },
      fill: () => boxes.push(filled),
    }, { get: (t, k) => t[k] ?? (() => {}), set: (t, k, v) => { t[k] = v; return true; } });
    const canvas = { graph, ds: { scale } };
    showTurnMarks(canvas, [1, 2].map((nodeId) => ({ kind: "added", graphId: null, nodeId })), () => true);
    canvas.onDrawForeground(ctx);
    assert.equal(boxes.length, 2, `both labels at ${scale}`);
    boxes.forEach(([x, y, w, h], i) => {
      const n = graph._nodes[i];
      assert.ok(x >= 30 && x + w <= n.size[0], `inside the width at ${scale}`);
      assert.ok(y >= n.pos[1] - 30 && y + h <= n.pos[1], `on the title bar at ${scale}`);
    });
    assert.ok(boxes[0][2] <= 140 * 0.45, `the small node keeps its title at ${scale}: ${boxes[0][2]}`);
  }
});
