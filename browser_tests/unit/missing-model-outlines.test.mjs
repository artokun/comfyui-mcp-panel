import test from "node:test";
import assert from "node:assert/strict";
import { findNodeByScopedId, nodeRedFlagIsStale } from "../../web/js/lib/asset-staleness.js";
import { PANEL_SRC } from "./_panel-constants.mjs";

const body = PANEL_SRC.match(/function watchMissingModelOutlines\(\) \{[\s\S]*?\n\}/)?.[0];
assert.ok(body);
function fixture() {
  const file = "H3/model.safetensors";
  const widget = { name: "lora_name", value: file, options: { values: [] } };
  const node = { id: 5, has_errors: true, widgets: [widget] };
  const graph = { getNodeById: (id) => String(id) === "5" ? node : null };
  const root = { getNodeById: (id) => String(id) === "7" ? { subgraph: graph } : null };
  const errors = {};
  const remaining = { models: [], media: [], nodeTypes: [], nodeCount: 0 };
  const before = { models: [{ node_id: "7:5", widget: widget.name, file }] };
  const deps = {
    getGraphCtx: () => ({ rootGraph: root }),
    getPiniaStore: () => errors,
    collectMissingAssets: (trusted) => trusted ? remaining : before,
    nodeDefsRefreshConfirmed: true, nodeDefRefreshInFlight: null, comfyBackendSocketDown: false,
    lastExecFailure: null, app: {}, findNodeByScopedId, nodeRedFlagIsStale,
  };
  const watch = () => new Function(...Object.keys(deps), "return (" + body + ")()")(...Object.values(deps));
  return { file, widget, node, graph, root, errors, remaining, deps, watch };
}

test("#1649: a newly available choice clears the loader inside the matching subgraph", () => {
  const f = fixture();
  const finish = f.watch();
  assert.equal(f.node.has_errors, true);
  f.widget.options.values = [f.file];
  finish();
  assert.equal(f.node.has_errors, false);
});

test("#1649: a stale or incomplete refresh leaves the outline intact", () => {
  for (const change of [
    (f) => { f.deps.nodeDefsRefreshConfirmed = false; },
    (f) => { f.deps.nodeDefRefreshInFlight = Promise.resolve(); },
    (f) => { f.deps.comfyBackendSocketDown = true; },
    (f) => { f.deps.lastExecFailure = { node_id: "7:5" }; },
    (f) => { f.errors.lastExecutionError = { node_id: "7:5" }; },
    (f) => { f.errors.lastNodeErrors = { "7:5": { errors: [{}] } }; },
    (f) => { f.remaining.media.push({ node_id: "7:5" }); },
    (f) => { f.remaining.models.push({ node_id: "7:5" }); },
    (f) => { f.remaining.nodeTypes.push("UnavailableLoader"); },
  ]) {
    const f = fixture();
    change(f);
    const finish = f.watch();
    f.widget.options.values = [f.file];
    finish();
    assert.equal(f.node.has_errors, true, String(change));
  }
});

test("#1649: require the original loader and widget, and new evidence of resolution", () => {
  for (const change of [
    (f) => { f.graph.getNodeById = () => ({ ...f.node }); },
    (f) => { f.node.widgets = [{ ...f.widget }]; },
    (f) => { f.widget.value = "other.safetensors"; },
    (f) => { f.widget.options.values = ["other.safetensors"]; },
    (f) => { f.widget.options.values = f.original; f.original.push(f.file); },
  ]) {
    const f = fixture();
    f.original = f.widget.options.values;
    const finish = f.watch();
    f.widget.options.values = [f.file];
    change(f);
    finish();
    assert.equal(f.node.has_errors, true, String(change));
  }
  const f = fixture();
  f.widget.options.values = [f.file];
  assert.equal(f.watch(), null, "preserve an unrelated outline on an already listed file");
});
