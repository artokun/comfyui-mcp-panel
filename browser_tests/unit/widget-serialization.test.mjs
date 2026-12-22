// Tests the production write path, including its acknowledgement boundary.
import test from "node:test";
import assert from "node:assert/strict";
import { runSetWidget } from "../../web/js/lib/set-widget.js";
import { checkWidgetSerialization } from "../../web/js/lib/widget-serialization.js";

function fixture() {
  const events = [];
  const widget = {
    name: "text", type: "text", value: "before",
    callback() { events.push("edit"); },
    serializeValue(node, index) {
      events.push("prompt");
      return node.widgets[index].value;
    },
  };
  const node = {
    id: 4, type: "CLIPTextEncode", widgets: [widget],
    serialize() {
      events.push("workflow");
      return { widgets_values: [widget.value] };
    },
  };
  const registry = { CLIPTextEncode: {} };
  const edit = async (options = {}) => runSetWidget(node, "text", "after", {
    registry, getFreshObjectInfo: async () => registry,
    awaitFrontendWidgetFlush: async () => {},
    verifySerialization: true,
    ...options,
  });
  return { node, widget, edit, events };
}

test("verification observes two independent serializers without repeating the edit", async () => {
  const { node, widget, edit, events } = fixture();
  node.serialize = () => ({ widgets_values: ["before"], widgets_values_named: { text: "before" } });
  widget.serializeValue = async () => "before";
  const result = await edit();
  assert.equal(result.applied, true);
  assert.equal(widget.value, "after");
  assert.deepEqual(events, ["edit"]);
  assert.equal(result.set.serialization.workflow, "previous");
  assert.equal(result.set.serialization.prompt, "previous");
  assert.equal(result.set.serialization.status, "diverged");
  assert.match(result.set.serialization.note, /do not repeat/i);
});

test("ordinary writes never invoke extension serialization hooks", async () => {
  const { edit, events } = fixture();
  const result = await edit({ verifySerialization: false });
  assert.equal("serialization" in result.set, false);
  assert.deepEqual(events, ["edit"]);
});

test("the check reads just the target node and widget, using the correct indices", async () => {
  const { node, edit, events } = fixture();
  node.widgets.unshift({ name: "decoration", serialize: false, value: "before" });
  const receipt = (await edit()).set.serialization;
  assert.deepEqual(events, ["edit", "workflow", "prompt"]);
  assert.equal(receipt.workflow, "matched");
  assert.equal(receipt.prompt, "matched");
  assert.equal(receipt.status, "matched");
});

test("transformations and contradictory workflow fields stay visible without leaking values", async () => {
  const { node, widget, edit } = fixture();
  node.serialize = () => ({ widgets_values: ["after"], widgets_values_named: { text: "before" } });
  widget.serializeValue = () => "computed private output";
  const report = (await edit()).set.serialization;
  assert.equal(report.workflow, "conflict");
  assert.equal(report.prompt, "different");
  assert.doesNotMatch(JSON.stringify(report), /computed private output/);
});

test("missing workflow slots and excluded or linked prompt inputs stay distinct", async () => {
  for (const mode of ["linked", "omitted"]) {
    const { node, widget, edit, events } = fixture();
    node.serialize = () => ({});
    if (mode === "linked") node.inputs = [{ name: "text", link: 0 }];
    else widget.options = { serialize: false };
    const report = (await edit()).set.serialization;
    assert.equal(report.workflow, "omitted");
    assert.equal(report.prompt, mode);
    assert.deepEqual(events, ["edit"]);
  }
});

test("unavailable or slow extension hooks do not turn a committed edit into a timeout", async () => {
  const { node, widget, edit, events } = fixture();
  node.serialize = () => { throw new Error("sensitive"); };
  widget.serializeValue = () => new Promise(() => {});
  const result = await edit();
  assert.equal(result.applied, true);
  assert.deepEqual(events, ["edit"]);
  assert.equal(result.set.serialization.workflow, "unknown");
  assert.equal(result.set.serialization.prompt, "unknown");
  assert.doesNotMatch(JSON.stringify(result), /sensitive/);
});

test("a changed target invalidates the check and prevents a second extension call", async () => {
  const { node, edit, events } = fixture();
  node.serialize = () => {
    node.widgets = [{ ...node.widgets[0] }];
    return { widgets_values: ["after"] };
  };
  const result = await edit();
  assert.equal(result.applied, true);
  assert.equal(result.set.serialization.status, "unverified");
  assert.deepEqual(events, ["edit"]);
});

test("duplicate, promoted and composite receipts do not authorize extension hooks", async () => {
  for (const extra of [{ widget_occurrence: { index: 0 } }, { promoted_from: {} }, { value: { data: [] } }]) {
    const { node, widget, events } = fixture();
    const set = { node_id: 4, widget: widget.name, value: widget.value, ...extra };
    const report = await checkWidgetSerialization(node, widget, set, () => {});
    assert.equal(report.status, "unverified");
    assert.deepEqual(events, []);
  }
});

test("the node must still belong to the same graph after an async prompt hook", async () => {
  const { node, widget, edit } = fixture();
  node.graph = { getNodeById: () => node };
  widget.serializeValue = async () => {
    await Promise.resolve();
    node.graph = null;
    return "after";
  };
  const result = await edit();
  assert.equal(result.applied, true);
  assert.equal(result.set.serialization.status, "unverified");
});

test("preserves scalar types and rejects projections from the wrong node", async () => {
  for (const value of [false, 0, ""]) {
    const { node, widget } = fixture();
    widget.value = value;
    node.serialize = () => ({ id: 77, widgets_values: [value] });
    const set = { node_id: 4, widget: widget.name, value };
    const report = await checkWidgetSerialization(node, widget, set, () => {});
    assert.equal(report.workflow, "unknown");
    assert.equal(report.prompt, "matched");
    assert.equal(report.status, "incomplete");
  }
});
