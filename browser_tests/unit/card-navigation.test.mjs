import test from "node:test";
import assert from "node:assert/strict";
import { validateA2UISpec } from "../../web/js/cmcp-a2ui.js";
import { createCardNavigator, inlineNodeParts, validNavigationAction } from "../../web/js/lib/card-navigation.js";

function card(action, extra = {}) {
  return { root: "go", components: [{ id: "go", type: "Button", label: "Show", action, ...extra }] };
}

test("an action never falls through to a normal reply, including on a malformed card", () => {
  const original = card({ kind: "center_on_node", node_id: 3, select: true });
  const v = validateA2UISpec(original);
  assert.equal(v.ok, true);
  assert.equal(v.spec.components[0].type, "comfy:navigate");
  assert.equal(original.components[0].type, "Button");
  assert.equal(validateA2UISpec(v.spec).ok, true);
  for (const action of [
    null, {}, "fit", { kind: "graph_run" }, { kind: "graph_remove_node", node_id: 13 },
    { kind: "fit", url: "https://example.com" }, { kind: "center_on_node", select: true },
    { kind: "zoom", scale: 0.05 }, { kind: "zoom", scale: 5 }, { kind: "zoom", scale: "1" },
    { kind: "select_nodes", node_ids: [] }, { kind: "select_nodes", node_ids: Array(31).fill(1) },
    { kind: "enter_subgraph", node_id: "1:-1" }, { kind: "center_on_node", node_id: 1.5 },
  ]) {
    assert.equal(validateA2UISpec(card(action)).ok, false);
  }
  for (const type of ["Button", "comfy:navigate"]) {
    for (const extra of [{ reply: "reply" }, { submit: false }, { submit: true }]) {
      assert.equal(validateA2UISpec(card({ kind: "fit" }, { type, ...extra })).ok, false);
    }
  }
  assert.equal(validNavigationAction({ kind: "zoom", scale: Infinity }), false);
});

test("inline node references preserve the surrounding text and never parse URLs or markup", () => {
  const text = "Try [13](node:13), [inside](node:12:3) or [named](node:my_input).";
  const parts = inlineNodeParts(text);
  assert.deepEqual(parts.filter(x => typeof x !== "string").map(x => x.action.node_id), ["13", "12:3", "my_input"]);
  assert.equal(parts.map(x => x.label ?? x).join(""), "Try 13, inside or named.");
  assert.equal(inlineNodeParts("[ignored](node:1/2) [ignored](https://example.com) <a>"), null);
  assert.equal(inlineNodeParts("[<img src=x>](node:13)")[0].label, "<img src=x>");
});

test("only the original live card can navigate, even when a node id is reused", () => {
  const calls = [];
  const nodes = new Map([["13", "one"], ["14", "two"]]);
  const view = { graph: "root", workflow: "a", nodeIdentity: id => nodes.get(String(id)) };
  const bind = createCardNavigator(() => view, {
    graph_canvas: args => calls.push(args),
    graph_select_nodes: args => calls.push(args),
    graph_enter_subgraph: args => calls.push(args),
  });
  const rec = {};
  const center = { kind: "center_on_node", node_id: 13, select: true, scale: 1 };
  const jump = bind(rec, false, center);
  jump();
  bind(rec, true, center)();
  assert.deepEqual(calls, [
    { action: "center_on_node", node_id: 13, scale: 1 }, { node_ids: [13] },
    { action: "center_on_node", node_id: 13, scale: 1 }, { node_ids: [13] },
  ]);
  assert.equal(bind({}, true, center), null, "a persisted record cannot bind to today's workflow");
  const select = bind(rec, false, { kind: "select_nodes", node_ids: [13, 14] });
  const enter = bind(rec, false, { kind: "enter_subgraph", node_id: 13 });
  const fit = bind(rec, false, { kind: "fit" });
  fit();
  assert.deepEqual(calls.pop(), { action: "fit", animate: false });
  view.workflow = "b";
  assert.throws(jump);
  assert.throws(fit);
  view.workflow = "a";
  view.graph = "nested";
  assert.throws(enter);
  view.graph = "root";
  nodes.delete("14");
  assert.throws(select, "no partial selection");
  nodes.set("13", "replacement");
  assert.throws(jump);
  assert.equal(bind(rec, true, center), null);
  assert.equal(calls.length, 4);
});
