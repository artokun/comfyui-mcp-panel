import { sameWorkflowObject } from "./workflow-chat-identity.js";

// Two no-op round trips differ under graphEqual. 1.43 hydrates an omitted
// widget list as [], and 1.61 can stamp the tab path after first save when the
// file only contains the uuid. Match that representation without adopting any
// imported values, foreign paths, or metadata from the other graph.
function loadedShape(saved, current, path) {
  let state = saved;
  const before = saved.extra?.comfyui_mcp;
  const after = current.extra?.comfyui_mcp;
  if (path && before?.workflow_path === path && after && after.workflow_path === undefined &&
      before.workflow_uuid && before.workflow_uuid === after.workflow_uuid) {
    const meta = { ...before };
    delete meta.workflow_path;
    state = { ...saved, extra: { ...saved.extra, comfyui_mcp: meta } };
  }
  for (let i = 0; i < saved.nodes.length; i++) {
    const node = saved.nodes[i];
    const live = current.nodes[i];
    if (!node || node.widgets_values !== undefined || !Array.isArray(live?.widgets_values) ||
        live.widgets_values.length || live.id !== node.id || live.type !== node.type) continue;
    if (state.nodes === saved.nodes) state = { ...state, nodes: saved.nodes.slice() };
    state.nodes[i] = { ...node, widgets_values: [] };
  }
  return state;
}

/**
 * Both ComfyUI loaders call changeTracker.reset(importedGraph). That's right
 * for opening a file, but graph_load replaces the contents of an existing tab
 * without writing its file. Comparing against the import would let a normal
 * close discard it, even after the canvas was captured again.
 *
 * Keep the pre-import saved snapshot by reference, as the frontend does for
 * draft restores. Don't reset the live state or dispatch a second graphChanged
 * (which could auto-queue the graph). A save, rename or tab change wins.
 */
export function captureImportBaseline(workflow) {
  const state = workflow?.changeTracker?.initialState;
  if (!Array.isArray(state?.nodes)) return;
  const { path, originalContent } = workflow;
  return (active) => {
    if (!sameWorkflowObject(workflow, active) ||
        active.path !== path || active.originalContent !== originalContent) return;
    const tracker = active.changeTracker;
    if (!tracker || tracker.initialState === state || !Array.isArray(tracker.activeState?.nodes)) return;
    const baseline = loadedShape(state, tracker.activeState, path);
    tracker.initialState = baseline;
    let clean = false;
    try {
      clean = tracker.constructor?.graphEqual?.(baseline, tracker.activeState) === true;
    } catch {
      // An unavailable comparator must not leave an imported graph silently discardable.
    }
    active.isModified = !clean;
  };
}
