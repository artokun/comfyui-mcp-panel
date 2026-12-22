import test from "node:test";
import assert from "node:assert/strict";
import { captureImportBaseline } from "../../web/js/lib/import-baseline.js";

const saved = { nodes: [{ id: 1, type: "PreviewImage" }] };
const imported = { nodes: [{ id: 2, type: "EmptyImage" }] };

class Tracker {
  constructor(state) {
    this.initialState = structuredClone(state);
    this.activeState = state;
  }
  static graphEqual(a, b) {
    // Ignore the view transform like ComfyUI.
    return JSON.stringify([a.nodes, a.extra?.comfyui_mcp]) === JSON.stringify([b.nodes, b.extra?.comfyui_mcp]);
  }
}
const tab = () => ({
  path: "workflows/example.json",
  originalContent: JSON.stringify(saved),
  isModified: false,
  changeTracker: new Tracker(saved),
});

test("restore the saved baseline after multiple imports without disturbing edits or undo", () => {
  const w = tab();
  const initial = w.changeTracker.initialState;
  for (const next of [imported, { nodes: [] }]) {
    const restore = captureImportBaseline(w);
    w.changeTracker = new Tracker(next);
    const history = w.changeTracker.undoQueue = [saved];
    restore(w);
    assert.equal(w.isModified, true);
    assert.equal(w.changeTracker.initialState, initial);
    assert.equal(w.changeTracker.activeState, next);
    assert.equal(w.changeTracker.undoQueue, history);
  }
  const restore = captureImportBaseline(w);
  w.changeTracker = new Tracker({ ...saved, extra: { ds: { scale: 2 } } });
  restore(w);
  assert.equal(w.isModified, false, "importing the saved graph restores clean status");
});

test("ignore a declined import and preserve the current dirty status", () => {
  const w = tab();
  w.isModified = true;
  captureImportBaseline(w)(w);
  assert.equal(w.isModified, true);
  assert.equal(captureImportBaseline(null), undefined);
  assert.equal(captureImportBaseline({ changeTracker: {} }), undefined);
});

for (const action of ["switch", "rename", "save"]) {
  test("a concurrent " + action + " wins over import bookkeeping", () => {
    const w = tab();
    const restore = captureImportBaseline(w);
    const active = action === "switch" ? tab() : w;
    if (action === "rename") w.path = "workflows/renamed.json";
    if (action === "save") w.originalContent = JSON.stringify(imported);
    const tracker = active.changeTracker = new Tracker(imported);
    const initial = tracker.initialState;
    restore(active);
    assert.equal(tracker.initialState, initial);
    assert.equal(w.isModified, false);
    assert.equal(active.isModified, false);
  });
}

test("protect a changed draft even if the frontend has no graph comparator", () => {
  const w = tab();
  w.originalContent = null;
  const restore = captureImportBaseline(w);
  w.changeTracker = { initialState: imported, activeState: imported };
  restore(w);
  assert.equal(w.isModified, true);
  assert.deepEqual(w.changeTracker.initialState, saved);
});

test("ignore only the tab's own optional path and missing empty widget list", () => {
  for (const [extra, values, modified] of [
    [{ workflow_uuid: "same" }, [], false],
    [{ workflow_uuid: "other" }, [], true],
    [{ workflow_uuid: "same", workflow_path: "workflows/other.json" }, [], true],
    [{ workflow_uuid: "same" }, [0], true],
  ]) {
    const w = tab();
    const meta = { workflow_uuid: "same", workflow_path: w.path };
    const original = { ...saved, extra: { comfyui_mcp: meta } };
    w.changeTracker = new Tracker(original);
    const prior = w.changeTracker.initialState;
    const restore = captureImportBaseline(w);
    w.changeTracker = new Tracker({
      nodes: [{ ...saved.nodes[0], widgets_values: values }],
      extra: { comfyui_mcp: extra },
    });
    restore(w);
    assert.equal(w.isModified, modified);
    assert.deepEqual(prior, original, "never edit the original saved graph");
    assert.equal(Tracker.graphEqual(w.changeTracker.initialState, w.changeTracker.activeState), !modified);
  }
});
