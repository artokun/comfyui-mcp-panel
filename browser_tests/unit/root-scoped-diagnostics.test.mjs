import test from "node:test";
import assert from "node:assert/strict";
import { diagnosticsForRoot } from "../../web/js/lib/root-diagnostics.js";
import { runProductionGraphGetErrors } from "./_graph-get-errors-harness.mjs";
import { runProductionValidationBanner } from "./_validation-banner-harness.mjs";
import { PANEL_SRC } from "./_panel-constants.mjs";

// Exercise the shipped store accessor with both upstream API generations.
const start = PANEL_SRC.indexOf("function getPiniaStore(id) {");
const end = PANEL_SRC.indexOf("/** Reach ComfyUI's subgraph widget-promotion store", start);
assert.ok(start >= 0 && end > start);
const makeAccessor = new Function("document", "app", "diagnosticsForRoot",
  PANEL_SRC.slice(start, end) + "\nreturn getPiniaStore;");
function accessor(stores, app) {
  const mount = { __vue_app__: { config: { globalProperties: { $pinia: { _s: stores } } } } };
  return makeAccessor({ getElementById: () => mount }, app, diagnosticsForRoot);
}

test("graph-scoped diagnostics use the live root, not a subgraph or stale active projection", () => {
  const calls = [];
  const app = { rootGraph: { id: "A" }, graph: { id: "inner" } };
  const get = accessor(new Map([
    ["executionError", {
      lastNodeErrors: { stale: true },
      nodeErrorsFor(id) { calls.push(id); return id === "A" ? { "1": { errors: ["A"] } } : null; },
      executionErrorFor(id) { return id === "A" ? { node_id: "1" } : null; },
    }],
    ["missingModel", { missingModelCandidatesFor: id => [{ name: id + ".safetensors" }] }],
    ["missingMedia", { missingMediaCandidatesFor: id => [{ name: id + ".png" }] }],
    ["missingNodesError", {
      missingNodesErrorFor: id => id === "A" ? { nodeTypes: ["MissingA"] } : null,
      hasMissingNodes: id => id === "A",
    }],
  ]), app);
  assert.deepEqual(get("executionError").lastNodeErrors, { "1": { errors: ["A"] } });
  assert.deepEqual(get("executionError").lastExecutionError, { node_id: "1" });
  assert.equal(get("missingModel").missingModelCandidates[0].name, "A.safetensors");
  assert.equal(get("missingMedia").missingMediaCandidates[0].name, "A.png");
  assert.equal(get("missingNodesError").missingNodeCount, 1);
  app.rootGraph = { id: "B" };
  assert.equal(get("executionError").lastNodeErrors, null);
  assert.equal(get("executionError").lastExecutionError, null);
  assert.equal(get("missingNodesError").hasMissingNodes, false);
  assert.equal(get("missingModel").missingModelCandidates[0].name, "B.safetensors");
  assert.ok(calls.every(id => id === "A" || id === "B"));
});

test("legacy stores and unrelated mutable stores retain identity", () => {
  const old = { lastNodeErrors: { "7": {} } };
  const promotion = { promote() {} };
  const get = accessor(new Map([["executionError", old], ["promotion", promotion]]), {});
  assert.equal(get("executionError"), old);
  assert.equal(get("promotion"), promotion);
});

test("missing root never queries graph-scoped stores or falls back to stale data", () => {
  const get = accessor(new Map([["executionError", {
    lastNodeErrors: { stale: true },
    nodeErrorsFor() { throw new Error("must not query"); },
  }]]), {});
  assert.equal(get("executionError").lastNodeErrors, null);
  assert.equal(get("executionError").rootScopedDiagnostics, true);
});

test("scoped validation and runtime diagnostics never mix in an unrelated workflow with the same node ID", async () => {
  const node = { id: 2, type: "Current", inputs: [] };
  const graph = { id: "B", _nodes: [node], getNodeById: id => +id === 2 ? node : null };
  let live = null;
  const getPiniaStore = accessor(new Map([["executionError", {
    nodeErrorsFor: () => live,
    executionErrorFor() { throw new Error("store unavailable"); },
  }]]), { rootGraph: graph });
  const input = {
    graph,
    rootGraph: graph,
    getPiniaStore,
    lastNodeErrors: { 2: { class_type: "Current", errors: [{ message: "workflow A" }] } },
    lastExecFailure: { node_id: "2", node_type: "Current", exception_message: "workflow A" },
  };
  const result = await runProductionGraphGetErrors(input);
  assert.equal(result.errored_count, 0);
  assert.equal(result.last_execution_error, null);
  assert.doesNotMatch(String(await runProductionValidationBanner(input)), /workflow A/);
  live = { 2: { class_type: "Current", errors: [{ message: "workflow B" }] } };
  assert.deepEqual((await runProductionGraphGetErrors(input)).node_errors, live);
  assert.match(await runProductionValidationBanner(input), /workflow B/);
});
