import test from "node:test";
import assert from "node:assert/strict";
import { makeCommandBudget } from "../../web/js/lib/command-budget.js";
import { confirmAddedNode, sameGraphMutationContext } from "../../web/js/lib/graph-mutation-context.js";

function context(overrides = {}) {
  return {
    app: {},
    graph: {},
    rootGraph: {},
    canvas: {},
    workflow: {},
    ...overrides,
  };
}

test("an async graph preflight may commit only to its original graph context", () => {
  const original = context();
  assert.equal(sameGraphMutationContext(original, original), true);
  assert.equal(sameGraphMutationContext(original, { ...original, graph: {} }), false);
  assert.equal(sameGraphMutationContext(original, { ...original, rootGraph: {} }), false);
  assert.equal(sameGraphMutationContext(original, { ...original, workflow: {} }), false);
});

test("the caller can treat a raw workflow and its proxy as the same owner", () => {
  const raw = {};
  const proxy = { __v_raw: raw };
  const original = context({ workflow: raw });
  const after = { ...original, workflow: proxy };
  assert.equal(sameGraphMutationContext(original, after, (a, b) => a === b?.__v_raw), true);
});

test("#2286: a spent budget never turns into an unbounded post-add wait", async () => {
  const node = { id: 1 };
  const graph = { _nodes: [node] };
  let checks = 0;
  const budget = makeCommandBudget(5, () => checks ? 10 : 0);
  await assert.rejects(confirmAddedNode(graph, node, () => {
    checks++;
    return { graph: {} };
  }, budget), /outcome unknown/);
  assert.equal(checks, 1);
  await assert.rejects(confirmAddedNode(graph, node, () => {
    checks++;
    return { graph };
  }, budget), /outcome unknown/);
  assert.equal(checks, 1);
});

test("#2286: a qualified id round-trips through the live list and LiteGraph lookup", async () => {
  const node = { id: "123:45" };
  const graph = { _nodes: [node], getNodeById: (id) => id === node.id ? node : null };
  await confirmAddedNode(graph, node, () => ({ graph }), makeCommandBudget(1000));
});
