// comfyui-mcp-panel#2285 — demote → write the inner widget → promote again (the
// documented workaround) left the LTX-2.3 subgraph's outer `prompt` control reading
// `value` / `value_5`: demote removed the subgraph input together with its outer
// label, and promote relabelled the new input from the inner slot, which has none.
// The shipped promote/demote functions are driven below, not a copy.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const panelSrc = readFileSync(new URL("../../web/js/comfyui-mcp-panel.js", import.meta.url), "utf8");
const helpersSrc = panelSrc.slice(
  panelSrc.indexOf("function getPiniaStore("),
  panelSrc.indexOf("function describeActiveGraph("),
);
const { promoteWidgetByLink, demoteWidgetByLink } = new Function(
  `${helpersSrc}\n return { promoteWidgetByLink, demoteWidgetByLink };`,
)();

/** A subgraph with one inner PrimitiveStringMultiline (id 3, widget `value`) and
 *  the host node that exposes its inputs. connect/getLink are wired so the shipped
 *  findPromotedHostInput can trace a host input back to the inner widget. */
function rig() {
  const inner = {
    id: 3,
    type: "PrimitiveStringMultiline",
    inputs: [{ name: "value", type: "STRING", widget: { name: "value" } }],
    widgets: [{ name: "value", type: "customtext", value: "old" }],
    getSlotFromWidget(widget) {
      return this.inputs.find((i) => i.widget?.name === widget.name) ?? null;
    },
  };
  const links = new Map();
  let nextLink = 1;
  const host = { id: 10, inputs: [], invalidatePromotedViews() {} };
  const subgraph = {
    inputs: [],
    getLink: (id) => links.get(id) ?? null,
    getNodeById: (id) => (Number(id) === 3 ? inner : null),
    addInput(name, type) {
      const input = {
        name,
        type,
        label: undefined,
        linkIds: [],
        connect() {
          const id = nextLink++;
          links.set(id, { id, origin_id: -10, origin_slot: 0, target_id: 3, target_slot: 0 });
          input.linkIds.push(id);
          return { id };
        },
      };
      subgraph.inputs.push(input);
      host.inputs.push({ name, type, label: undefined, link: null, _subgraphSlot: input });
      return input;
    },
    removeInput(input) {
      for (const id of input.linkIds) links.delete(id);
      subgraph.inputs = subgraph.inputs.filter((i) => i !== input);
      host.inputs = host.inputs.filter((i) => i._subgraphSlot !== input);
    },
  };
  host.subgraph = subgraph;
  return { host, inner, subgraph };
}

test("#2285 demote then promote keeps the outer label the user saw", () => {
  const { host, inner, subgraph } = rig();
  promoteWidgetByLink(host, inner, inner.widgets[0]);
  // The workflow's outer label, as the LTX-2.3 subgraph ships it.
  host.inputs[0].label = "prompt";
  host.inputs[0]._subgraphSlot.label = "prompt";

  const demoted = demoteWidgetByLink(host, { sourceNodeId: "3", sourceWidgetName: "value" });
  assert.equal(demoted.changed, true);
  assert.equal(host.inputs.length, 0, "the unlinked promotion is removed by the demote");

  const promoted = promoteWidgetByLink(host, inner, inner.widgets[0]);
  assert.equal(promoted.changed, true);
  assert.equal(host.inputs[0].label, "prompt", "host input keeps its outer label");
  assert.equal(subgraph.inputs[0].label, "prompt", "subgraph input keeps its outer label");
  assert.equal(Object.keys(subgraph).includes("_mcpDemotedLabels"), false, "the memo is not serialized");
  assert.equal(subgraph._mcpDemotedLabels.size, 0, "the remembered label is consumed");
});

test("#2285 a widget that never had an outer label still takes the inner slot's label", () => {
  const { host, inner } = rig();
  inner.inputs[0].label = "Text";
  promoteWidgetByLink(host, inner, inner.widgets[0]);
  assert.equal(host.inputs[0].label, "Text");
  demoteWidgetByLink(host, { sourceNodeId: "3", sourceWidgetName: "value" });
  inner.inputs[0].label = undefined;
  promoteWidgetByLink(host, inner, inner.widgets[0]);
  // The remembered label is the one the host showed at demote time.
  assert.equal(host.inputs[0].label, "Text");
});

test("#2285 a remembered label belongs to its own widget only", () => {
  const { host, inner } = rig();
  promoteWidgetByLink(host, inner, inner.widgets[0]);
  host.inputs[0].label = "prompt";
  demoteWidgetByLink(host, { sourceNodeId: "3", sourceWidgetName: "value" });
  inner.id = 4; // a different inner node with the same widget name
  promoteWidgetByLink(host, inner, inner.widgets[0]);
  assert.equal(host.inputs[0].label, undefined);
});
