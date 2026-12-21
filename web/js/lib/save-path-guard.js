// #1667 P0 — DATA LOSS: a stale-canvas tab persisted the WRONG graph over a live file.
//
// The reported loss: a tab whose canvas held workflow A's graph (mounted there by the
// crossed-identity failure tracked as #1639) was persisted by the FRONTEND's own save
// path — autosave / Ctrl+S / the reconnect-restore flow — over an unrelated workflow's
// .json on disk. No panel command was involved, so the panel's own save fence (#708
// wrong-canvas guard, which gates panel_save_workflow) never saw the write. The file's
// original 31-node graph was destroyed.
//
// The evidence the file itself kept: the recovered graph's `extra.comfyui_mcp` block
// carried a `workflow_path` naming a THIRD workflow — the stamp and the destination
// disagreed, and nothing checked that before writing.
//
// So the save funnel is now guarded: before a workflow is persisted IN PLACE over an
// existing file, the identity stamp embedded in the very state about to be serialized
// (`changeTracker.activeState.extra.comfyui_mcp.workflow_path`) is compared against the
// destination path. A stamp that positively names a DIFFERENT, still-existing workflow
// is proof the content is foreign to the file it is about to overwrite, and the write
// is REFUSED — fail closed, nothing on disk is touched.
//
// WHAT THIS DOES NOT DECIDE (deliberately — a guard that refuses on a guess is a
// wrong-graph refusal of its own):
//
//   * No stamp, or no path field in it → allowed. The stamp is written by the panel's
//     own load/open wrappers; a canvas that never carried one proves nothing in either
//     direction, and blocking every unstamped save would break ordinary ComfyUI use
//     for exactly the users the fork failed to install for.
//   * Stamped path equals the destination → allowed (that is the common, healthy case).
//   * Stamped path differs but no longer names a live workflow record → allowed. That
//     is what RENAME residue looks like: the file moved, the in-memory stamp still
//     names the old path, and the canvas genuinely belongs to the destination.
//   * The destination is a never-persisted (temporary) record → allowed. No existing
//     file is overwritten, so there is nothing to destroy; this is also what keeps a
//     legitimate Save-As copy — which inherits the source's stamp — saveable.
//
// The one deliberate false positive: a file the USER duplicated on disk and opened
// under the copy's name carries the source's stamp, so its first in-place save is
// refused. That refusal is recoverable (the message names the re-bind that heals it);
// the overwrite it exists to prevent is not.
//
// panel#1563/#1564 — the SECOND way this same funnel loses a graph, and it needs no
// crossed identity at all: the state it serializes can simply be BEHIND the canvas.
//
// `ComfyWorkflow.save()` writes `JSON.stringify(this.activeState)` — the ChangeTracker
// snapshot, never the live root — and `workflowService.saveWorkflow` refreshes that
// snapshot first by calling `changeTracker.prepareForSave()` → `captureCanvasState()`.
// That capture returns EARLY AND SILENTLY while a graph is loading, while an undo is
// restoring, or inside an open change transaction. When it does, the save proceeds on
// the stale snapshot and the file loses whatever the canvas gained since.
//
// MEASURED on the live rig (ComfyUI 0.33.2, comfyui-frontend 1.49.6, one suppression
// window held open): panel_create_group added group 2 to the canvas, the following
// panel_graph_outline was refused `[root-shape-mismatch] ... both the workflow and the
// live canvas report 6 node(s), but the canvas does not reproduce the workflow's own
// state`, panel_save_workflow answered `{"saved": true}`, and the file on disk came
// back with ONE group. Reported success, work gone — the same shape as #1667, reached
// without any identity crossing.
//
// So the guard also refuses a write whose state is PROVABLY stale, on two conjuncts,
// both required:
//
//   * upstream POSITIVELY says no pre-save capture happened — either it names a
//     suppression window it is inside right now (its own `changeCount` /
//     `_restoringState` / `isLoadingGraph` conditions), or its OWN comparator
//     (`ChangeTracker.graphEqual`, the test `captureCanvasState` uses to decide
//     whether to replace `activeState`) still reports a difference after a refresh
//     was requested — and
//   * the live root does not reproduce the state about to be written.
//
// Neither alone: a suppressed capture on a canvas that already equals the snapshot
// loses nothing, and a content difference alone cannot be told from ordinary tracker
// lag on a frontend whose fields this panel does not recognise. Requiring both keeps
// an unknown frontend on today's behaviour instead of refusing every save on it.
//
// panel#2133 — the second reading of the first conjunct is why "no capture happened"
// is no longer the same sentence as "a suppression window is open NOW". The shipped
// frontend (1.49.6) has FIVE early returns in `captureCanvasState`, not three:
// `!app.graph` and `!isActiveTracker(this)` are invisible to the flag model, and
// `prepareForSave()` is itself only `isActiveTracker(this) && captureCanvasState()`,
// so the refresh can be a complete no-op with nothing to observe. A capture swallowed
// a moment earlier also leaves every flag back to false by write time. Both shapes
// reported `saved:true` over a file missing three nodes and a group.
//
// Dependency-light: path normalization is imported; the store reads stay in the caller.
// Unit-testable with plain fixtures.

import { normalizedWorkflowPath, sameWorkflowObject } from "./workflow-chat-identity.js";

/**
 * mcp#2914. The native store copies the source JSON verbatim except for a
 * fresh graph id. Give that new, unloaded record its own panel identity before
 * openWorkflow reads it. Never infer ownership from the active path at save
 * time. An in-place write may still be a stale canvas from another tab.
 *
 * Returns the identity to cache on the copy only. No disk writes, path aliases
 * or source edits. A temporary source is a first save and keeps its identity.
 */
export function stampNativeSaveAsCopy(source, copy, destinationPath, newUuid = () => crypto.randomUUID()) {
  try {
    if (!source || !copy || sameWorkflowObject(source, copy)) return null;
    if (source.isPersisted !== true || source.isTemporary === true) return null;
    if (copy.isTemporary !== true || copy.isPersisted !== false || copy.changeTracker) return null;
    const dest = normalizedWorkflowPath(destinationPath);
    const from = normalizedWorkflowPath(source.path);
    if (!dest || !from || dest === from || copy.path !== destinationPath) return null;
    const content = copy.content;
    if (typeof content !== "string" || content !== copy.originalContent) return null;
    const state = JSON.parse(content);
    const meta = state?.extra?.comfyui_mcp;
    if (!meta || typeof meta.workflow_uuid !== "string" || !meta.workflow_uuid) return null;
    const original = source.activeState;
    if (!Array.isArray(original?.nodes) || typeof state.id !== "string" || !state.id || state.id === original.id) {
      return null;
    }
    // Prove this is the clone the store just made. Compare before touching
    // either field and preserve every other property, including extension data.
    if (JSON.stringify({ ...state, id: original.id }) !== JSON.stringify(original)) return null;
    const uuid = newUuid();
    if (typeof uuid !== "string" || !uuid || uuid === meta.workflow_uuid) return null;
    meta.workflow_path = destinationPath;
    meta.workflow_uuid = uuid;
    const stamped = JSON.stringify(state);
    try {
      copy.content = stamped;
      copy.originalContent = stamped;
      if (copy.content === stamped && copy.originalContent === stamped) return uuid;
    } catch {
      // Unknown or read-only store. Restore any partial assignment below.
    }
    try { copy.content = content; } catch {}
    try { copy.originalContent = content; } catch {}
  } catch {
    // Unsupported record shape. The ordinary save guard still applies.
  }
  return null;
}

export const SAVE_PATH_GUARD_REASON = Object.freeze({
  STAMPED_PATH_FOREIGN: "stamped_path_foreign",
  STALE_SNAPSHOT: "stale_snapshot",
});

/**
 * Decide whether an in-place workflow save may proceed.
 *
 * @param {object} input
 * @param {string|null|undefined} input.destinationPath path the save will write to
 *   (the workflow record's own `path`).
 * @param {boolean} [input.destinationPersisted] true when the destination is an
 *   existing, non-temporary record — i.e. the write OVERWRITES an on-disk file.
 *   Absent/false → nothing to destroy → allow.
 * @param {string|null|undefined} input.stampedPath the `workflow_path` stamped in the
 *   state about to be serialized, or null when absent/unreadable.
 * @param {boolean} [input.stampedPathOwnedByOther] true when the workflow store still
 *   has a record at `stampedPath` that is NOT the workflow being saved.
 * @param {boolean} [input.snapshotIsStale] panel#1563 — true only when the caller has
 *   BOTH observations: upstream positively reports the pre-save capture was skipped,
 *   AND the live root of this (active) workflow does not reproduce the state about to
 *   be serialized. Absent/false → allow, exactly as before.
 * @returns {{allow: true} | {allow: false, reason: string, destinationPath: string, stampedPath?: string}}
 */
export function decideWorkflowSaveVerdict({
  destinationPath,
  destinationPersisted = false,
  stampedPath = null,
  stampedPathOwnedByOther = false,
  snapshotIsStale = false,
} = {}) {
  // panel#1563 — ordered FIRST, and deliberately NOT gated on `destinationPersisted`.
  // Overwriting an existing file with a stale snapshot destroys the old content, but a
  // FIRST save that writes a stale snapshot is the same lost work reported as success:
  // the user is told their canvas is on disk when part of it is not. Both refuse.
  if (snapshotIsStale) {
    return {
      allow: false,
      reason: SAVE_PATH_GUARD_REASON.STALE_SNAPSHOT,
      destinationPath,
    };
  }
  if (!destinationPersisted) return { allow: true };
  const dest = normalizedWorkflowPath(destinationPath);
  const stamped = normalizedWorkflowPath(stampedPath);
  if (!dest || !stamped || dest === stamped) return { allow: true };
  if (!stampedPathOwnedByOther) return { allow: true };
  return {
    allow: false,
    reason: SAVE_PATH_GUARD_REASON.STAMPED_PATH_FOREIGN,
    destinationPath,
    stampedPath,
  };
}

/**
 * #2194 — restamp a leftover nested `workflow_path` when graph identity is THIS
 * tab's, so save does not require `panel_open_workflow` (whose restore can leave
 * ImpactSwitch nodes at construction defaults).
 *
 * Fail closed unless both uuids are non-empty strings and equal: a missing or
 * disagreeing identity is the #1667 foreign-canvas case and must not overwrite.
 *
 * Mutates `state.extra.comfyui_mcp.workflow_path` only. Returns true when the
 * stamp now names the destination.
 */
export function rebindForeignStampIfIdentityMatches({
  state,
  destinationPath,
  destinationUuid,
} = {}) {
  if (typeof destinationUuid !== "string" || !destinationUuid) return false;
  if (typeof destinationPath !== "string" || !destinationPath) return false;
  const extra = state?.extra?.comfyui_mcp;
  const stampedUuid = extra?.workflow_uuid;
  if (typeof stampedUuid !== "string" || !stampedUuid) return false;
  if (stampedUuid !== destinationUuid) return false;
  if (!extra || typeof extra !== "object" || Array.isArray(extra)) return false;
  extra.workflow_path = destinationPath;
  return true;
}

/**
 * The refusal a blocked save throws. States what was compared, what was NOT written,
 * both readings of the evidence (stale canvas vs deliberate copy), and the recovery.
 * Deliberately does not claim which reading is true — the panel cannot tell them apart;
 * it can only refuse to guess with the user's file.
 */
export function workflowSaveRefusalError(verdict) {
  const dest = typeof verdict?.destinationPath === "string" && verdict.destinationPath
    ? verdict.destinationPath
    : "this workflow's file";
  if (verdict?.reason === SAVE_PATH_GUARD_REASON.STALE_SNAPSHOT) {
    return new Error(
      `REFUSED to save: the state this save would write to "${dest}" is BEHIND the live ` +
        `canvas, so the file would be missing changes the canvas already has. ComfyUI saves ` +
        `the ChangeTracker snapshot rather than the graph on screen, and it refreshes that ` +
        `snapshot first — but that refresh is silently skipped while a workflow is loading, ` +
        `while an undo is restoring, inside an open change transaction, and whenever the ` +
        `tracker is not the active workflow's, and one of those swallowed it. NOTHING was ` +
        `written; the canvas is intact. RECOVERY, in order — each one re-runs the capture ` +
        `WITHOUT touching the canvas, so none of them can lose the changes: wait a moment and ` +
        `save again; then nudge the canvas so ComfyUI captures it — any panel graph mutation, ` +
        `or a click/drag on the canvas, refreshes the snapshot — and save again. ` +
        `IF NEITHER WORKS, the cause is an open change transaction that was never closed, and ` +
        `NEITHER STEP CAN CLEAR IT (measured): a nudge opens and closes its own pair, so the ` +
        `depth returns to 1 rather than 0, and each nudge widens the gap. The in-place way ` +
        `out is EXPLICIT: panel_save_workflow({close_stranded_transaction: true}) closes that ` +
        `transaction (clamped, so a late close cannot drive it negative), captures the LIVE ` +
        `canvas into the snapshot, and saves it — it discards nothing, and it refuses without ` +
        `writing if the transaction depth is unreadable or already negative. Do NOT fall back to ` +
        `ComfyUI's own Save either — upstream writes the SNAPSHOT too ` +
        `(\`content = JSON.stringify(activeState)\`) and, unlike this guard, does it silently, ` +
        `so it would persist exactly the stale state refused here. Your changes live in the ` +
        `GRAPH: anything reading the graph (copy/paste, this panel's graph reads) still sees ` +
        `them; only snapshot readers do not. Keep the tab open and copy the work out. Do NOT ` +
        `close the tab, and do NOT re-open the workflow from disk: both replace the canvas ` +
        `that holds the only copy of those changes (panel#1563, panel#2133, panel#2139).`,
    );
  }
  const stamped = typeof verdict?.stampedPath === "string" && verdict.stampedPath
    ? verdict.stampedPath
    : "a different workflow";
  return new Error(
    `REFUSED to save: the canvas about to overwrite "${dest}" is stamped as belonging to ` +
      `"${stamped}" (extra.comfyui_mcp.workflow_path), which is a different workflow that ` +
      `still exists. Writing it would replace that file's content with a graph that does not ` +
      `belong to it — this is the #1667 stale-canvas data-loss guard, and NOTHING was written. ` +
      `If you deliberately copied this workflow, keep this tab open and use File > Save As ` +
      `with a new, unused name to preserve your edits. Check the copy before closing this tab. ` +
      `The canvas may be stale. Do not overwrite the original or reload unsaved edits. ` +
      `The panel can repair a matching UUID by restamping extra.comfyui_mcp.workflow_path. ` +
      `For mismatched identities, fail closed. Only use panel_open_workflow after protecting your edits.`,
  );
}
