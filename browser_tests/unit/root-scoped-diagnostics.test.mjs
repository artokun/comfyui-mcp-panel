import test from "node:test";
import assert from "node:assert/strict";
import { PANEL_SRC } from "./_panel-constants.mjs";

// Exercise the shipped store accessor with both upstream API generations.
const start = PANEL_SRC.indexOf("function getPiniaStore(id) {");
const end = PANEL_SRC.indexOf("/** Reach ComfyUI's subgraph widget-promotion store", start);
assert.ok(start >= 0 && end > start);
const makeAccessor = new Function("document", "app",
  PANEL_SRC.slice(start, end) + "\nreturn getPiniaStore;");
function accessor(stores, app) {
  const mount = { __vue_app__: { config: { globalProperties: { $pinia: { _s: stores } } } } };
  return makeAccessor({ getElementById: () => mount }, app);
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
