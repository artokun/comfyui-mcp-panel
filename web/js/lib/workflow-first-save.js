import { rawWorkflowObject } from "./workflow-chat-identity.js";
import { trackerGraphLoading, unchangedCaptureMatches } from "./change-tracker-snapshot.js";

// A temporary workflow keeps its populated graph through a first save. Modern
// saveAs allocates a new graph id for a copy, but a populated LGraph cannot
// change its id. Keep the original on this one proven, unsaved succession.
export function retainFirstSaveGraphId(svc, source, copy) {
  try {
    const from = rawWorkflowObject(source);
    const to = rawWorkflowObject(copy);
    const root = from?.graph;
    const original = from?.changeTracker?.activeState;
    const state = to?.changeTracker?.activeState;
    const id = root?.id;
    const stamp = original?.extra?.comfyui_mcp?.workflow_uuid;
    if (!from || !to || from === to || from.isTemporary !== true || from.isPersisted === true ||
        to.isPersisted === true || typeof from.releaseGraph !== "function" ||
        typeof to.adoptGraph !== "function" || (to.graph && to.graph !== root) ||
        rawWorkflowObject(svc.activeWorkflow) !== to ||
        typeof id !== "string" || !id || id === "00000000-0000-0000-0000-000000000000" ||
        original?.id !== id || !stamp || stamp !== state?.extra?.comfyui_mcp?.workflow_uuid ||
        stamp !== root?.extra?.comfyui_mcp?.workflow_uuid || !state.id || state === original ||
        !Array.isArray(svc.openWorkflows) || svc.openWorkflows.some(w => {
          const record = rawWorkflowObject(w);
          return record !== from && record !== to && (record?.graph?.id === id || record?.activeState?.id === id);
        })) return false;
    state.id = id;
    return state.id === id;
  } catch {
    return false;
  }
}

function idle(tracker) {
  return tracker?.changeCount === 0 && tracker._restoringState === false &&
    trackerGraphLoading(tracker) === false && !tracker.preview;
}

function writable(object, ...fields) {
  return fields.every(key => Object.getOwnPropertyDescriptor(object, key)?.writable === true);
}

// ComfyUI 1.61 keeps a private canvas-owner pointer to the source tracker.
// When a later edit vetoed the normal clean rebind, that tracker is still the
// only one allowed to capture the adopted graph. Move it with the graph only
// after proven succession. Nothing here paints, writes a file, or closes a tab.
export function recoverFirstSaveEdit(source, saved, app, uuid, snapshot) {
  try {
    const from = rawWorkflowObject(source);
    const to = rawWorkflowObject(saved);
    const svc = app.extensionManager.workflow;
    const root = app.rootGraph;
    const owner = from?.changeTracker;
    const next = to?.changeTracker;
    if (!uuid || !from || !to || from === to || !root || !owner || !next || owner === next ||
        owner.constructor !== next.constructor || typeof owner.captureCanvasState !== "function" ||
        !writable(from, "changeTracker") || !writable(to, "changeTracker") ||
        !writable(owner, "workflow", "initialState", "activeState")) return false;
    // Serialization invokes extensions. Repeat the live checks afterwards.
    const ownsRoot = () =>
      app.rootGraph === root && app.canvas?.graph === root && app.graph === root &&
      from.graph === root && to.graph === root && rawWorkflowObject(svc.activeWorkflow) === to &&
      Array.isArray(svc.openWorkflows) && !svc.openWorkflows.some(w => rawWorkflowObject(w) === from) &&
      from.isTemporary === true && to.isPersisted === true && to.isModified === false &&
      from.changeTracker === owner && to.changeTracker === next && next.activeState === snapshot &&
      rawWorkflowObject(owner.workflow) === from && rawWorkflowObject(next.workflow) === to &&
      idle(owner) && idle(next) && !!root.id && root.id === snapshot?.id &&
      root.id === owner.activeState?.id && root.id === next.initialState?.id &&
      root.extra?.comfyui_mcp?.workflow_uuid === uuid &&
      snapshot.extra?.comfyui_mcp?.workflow_uuid === uuid &&
      owner.activeState.extra?.comfyui_mcp?.workflow_uuid === uuid;
    if (!ownsRoot()) return false;
    const Tracker = owner.constructor;
    const live = JSON.parse(JSON.stringify(root.serialize()));
    if (!Array.isArray(live.nodes) || Tracker.graphEqual(owner.activeState, snapshot) !== true ||
        Tracker.graphEqual(snapshot, live) !== false || !ownsRoot()) return false;
    // Keep the existing undo stack. The first write is the saved baseline,
    // and the native capture appends the newer edit as an unsaved change.
    const original = { workflow: owner.workflow, initialState: owner.initialState, activeState: owner.activeState };
    let captured = false;
    try {
      from.changeTracker = null;
      owner.workflow = to;
      owner.initialState = next.initialState;
      owner.activeState = snapshot;
      to.changeTracker = owner;
      owner.captureCanvasState();
      captured = owner.activeState !== snapshot && to.isModified === true &&
        unchangedCaptureMatches(owner, root, owner.activeState);
      return captured;
    } finally {
      if (!captured && to.changeTracker === owner && owner.workflow === to) {
        to.changeTracker = next;
        Object.assign(owner, original);
        from.changeTracker = owner;
      }
    }
  } catch {
    return false;
  }
}
