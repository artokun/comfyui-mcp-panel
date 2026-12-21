import { trackerGraphLoading } from "./change-tracker-snapshot.js";

// panel#2139 / panel#2284 — the EXPLICIT, opt-in way out of a stranded ChangeTracker
// transaction.
//
// The deadlock: ComfyUI's ChangeTracker counts open change transactions in
// `changeCount` (`beforeChange` increments, `afterChange` decrements and captures at
// 0), and `captureCanvasState()` returns silently while that count is > 0. When an
// `afterChange` never arrives (measured after panel_unexpose_subgraph_output and on large
// canvases), the snapshot never follows the canvas again: every save is refused
// STALE_SNAPSHOT by the save-path guard, a nudge opens and closes its OWN pair so the
// depth returns to the stranded value, and the only exits that remained replace the
// canvas (reload / re-open), which is the one move that loses the work.
//
// What this does, only when the caller explicitly asks (panel_save_workflow
// `close_stranded_transaction: true`) AND the transaction is observed stuck:
//
//   1. CLAMP the depth to 0, so the capture upstream suppresses can run;
//   2. BALANCE the clamp: an instance-level `afterChange` shim absorbs exactly the
//      `depth` decrements the clamp pre-applied. If the stranded transaction (or a
//      panel command / user drag that was genuinely mid-transaction) closes later,
//      its `afterChange` lands on 0, is absorbed instead of driving the count
//      negative — the state the maintainer measured as permanently disabling undo
//      and modified tracking — and still captures. Transactions opened AFTER the
//      clamp pair normally and are never absorbed;
//   3. CAPTURE the live canvas into the snapshot (the caller's capture helper),
//      which is a normal captureCanvasState: the edits on the canvas are what is
//      saved, nothing is discarded, and it adds one undo entry.
//
// It never runs on its own and never on a count that is not positively > 0:
//   * changeCount === 0  → "not_stranded": the refusal has a different cause;
//   * changeCount  <  0  → "corrupt": already below zero, reported, never touched;
//   * unreadable/non-numeric → "unrecognized": a frontend shape this was not
//     validated against;
//   * undo restoring / graph loading → "busy": transient windows, not a stranded
//     transaction — retry the save in a moment.
//
// Dependency-light so it is unit-testable with a plain tracker fixture.

export const STRANDED_TRANSACTION_STATUS = Object.freeze({
  CLOSED: "closed",
  NOT_STRANDED: "not_stranded",
  CORRUPT: "corrupt",
  UNRECOGNIZED: "unrecognized",
  BUSY: "busy",
  // The opt-in ran (or found nothing to close) and the save would STILL write a
  // snapshot behind the canvas. Reported with the measured capture blockers instead
  // of falling through to the default refusal, which recommends this very flag.
  STILL_STALE: "still_stale",
});

/**
 * Which of upstream's `captureCanvasState` early returns are observably holding now.
 * Read-only. `graphPresent` is the caller's read of `app.graph`. The fifth early
 * return, `!isActiveTracker(this)`, reads a store this panel cannot reach, so it is
 * never listed as cleared: an empty list means "none of the observable ones".
 */
export function captureBlockers(tracker, { graphPresent } = {}) {
  const out = [];
  try {
    if (graphPresent === false) out.push("no_graph");
    const depth = tracker?.changeCount;
    if (typeof depth === "number" && depth > 0) out.push(`open_transaction:${depth}`);
    if (tracker?._restoringState) out.push("undo_restoring");
    if (trackerGraphLoading(tracker)) out.push("graph_loading");
    if (tracker?.preview) out.push("preview");
  } catch {
    out.push("unreadable");
  }
  return out;
}

const SHIM_MARK = Symbol.for("comfyui-mcp-panel.strandedTransactionShim");

/**
 * Read-only: is this tracker inside an open change transaction right now, and can it
 * be safely clamped? Never mutates.
 */
export function inspectChangeTransaction(tracker) {
  let depth;
  try {
    depth = tracker?.changeCount;
  } catch {
    return { status: STRANDED_TRANSACTION_STATUS.UNRECOGNIZED };
  }
  if (typeof depth !== "number" || !Number.isFinite(depth) || !Number.isInteger(depth)) {
    return { status: STRANDED_TRANSACTION_STATUS.UNRECOGNIZED };
  }
  if (depth < 0) return { status: STRANDED_TRANSACTION_STATUS.CORRUPT, depth };
  if (depth === 0) return { status: STRANDED_TRANSACTION_STATUS.NOT_STRANDED, depth };
  try {
    if (tracker._restoringState || tracker.preview || trackerGraphLoading(tracker)) {
      return { status: STRANDED_TRANSACTION_STATUS.BUSY, depth };
    }
  } catch {
    return { status: STRANDED_TRANSACTION_STATUS.UNRECOGNIZED };
  }
  if (typeof tracker.afterChange !== "function") {
    return { status: STRANDED_TRANSACTION_STATUS.UNRECOGNIZED };
  }
  return { status: "stranded", depth };
}

/**
 * Close a stranded transaction in the clamped, balanced way described above, then
 * run `capture()` (the caller's ChangeTracker capture, e.g. captureCanvasIntoTracker).
 * Returns `{ status, depth?, capture? }`; `capture` is whatever `capture()` returned.
 * Only status "closed" changed anything.
 */
export function closeStrandedChangeTransaction(tracker, { capture } = {}) {
  const seen = inspectChangeTransaction(tracker);
  if (seen.status !== "stranded") return seen;
  const depth = seen.depth;
  installAfterChangeAbsorber(tracker, depth);
  tracker.changeCount = 0;
  let captured;
  try {
    captured = typeof capture === "function" ? capture() : undefined;
  } catch (err) {
    captured = { verdict: "failed", error: String(err?.message ?? err) };
  }
  return { status: STRANDED_TRANSACTION_STATUS.CLOSED, depth, capture: captured };
}

function installAfterChangeAbsorber(tracker, depth) {
  const existing = Object.prototype.hasOwnProperty.call(tracker, "afterChange")
    ? tracker.afterChange
    : null;
  if (existing && existing[SHIM_MARK]) {
    // A second close on the same tracker: extend the debt the live shim absorbs.
    existing[SHIM_MARK].owed += depth;
    return;
  }
  const original = tracker.afterChange;
  const state = { owed: depth };
  const shim = function afterChange(...args) {
    let count;
    try {
      count = this.changeCount;
    } catch {
      count = undefined;
    }
    if (state.owed > 0 && typeof count === "number" && count <= 0) {
      // One of the transactions the clamp closed early has now closed for real.
      // Absorb its decrement and capture, which is what its own afterChange would
      // have done on reaching 0.
      state.owed -= 1;
      if (state.owed === 0) restore(this);
      const cap = this.captureCanvasState ?? this.checkState;
      if (typeof cap === "function") {
        try {
          cap.call(this);
        } catch {
          /* a failed capture must not break the caller's afterChange */
        }
      }
      return undefined;
    }
    return original.apply(this, args);
  };
  shim[SHIM_MARK] = state;
  const restore = (self) => {
    try {
      if (existing) self.afterChange = existing;
      else delete self.afterChange;
    } catch {
      /* leave the shim; it passes through once owed is 0 */
    }
  };
  tracker.afterChange = shim;
}

/** Disclosure for the save reply when the opt-in actually closed something. */
export function strandedTransactionDisclosure(outcome) {
  if (outcome?.status !== STRANDED_TRANSACTION_STATUS.CLOSED) return null;
  return {
    closed: true,
    depth: outcome.depth,
    note:
      `A ChangeTracker transaction ${outcome.depth} level(s) deep was open and never closed, ` +
      `so ComfyUI could not refresh the snapshot it saves. As requested ` +
      `(close_stranded_transaction), it was closed and the LIVE canvas was captured before ` +
      `saving — the file has what the canvas shows, and one undo entry was added. If that ` +
      `transaction closes later its close is absorbed, so the depth cannot go negative.`,
  };
}

/** Refusal when the opt-in was asked for but could not be applied safely. */
export function strandedTransactionRefusalError(outcome) {
  const status = outcome?.status;
  const depth = outcome?.depth;
  if (status === STRANDED_TRANSACTION_STATUS.STILL_STALE) {
    return new Error(stillStaleMessage(outcome));
  }
  const why =
    status === STRANDED_TRANSACTION_STATUS.CORRUPT
      ? `the ChangeTracker's transaction depth is already NEGATIVE (${depth}), which is ` +
        `corruption, not a stranded transaction — closing it would make it worse`
      : status === STRANDED_TRANSACTION_STATUS.BUSY
        ? `ComfyUI is restoring an undo or loading a graph right now (a transient window, not ` +
          `a stranded transaction) — retry the save in a moment`
        : status === STRANDED_TRANSACTION_STATUS.UNRECOGNIZED
          ? `this frontend's ChangeTracker does not expose a readable transaction depth, so a ` +
            `stranded transaction cannot be proven or closed safely`
          : `the capture after closing the transaction did not land (${outcome?.capture?.verdict ?? "unknown"})`;
  return new Error(
    `close_stranded_transaction did NOT save: ${why}. NOTHING was written and the canvas is ` +
      `intact. Keep the tab open; do not re-open the workflow from disk (panel#2139).`,
  );
}

const BLOCKER_TEXT = {
  no_graph: "app.graph is absent",
  undo_restoring: "an undo/redo restore is still flagged in progress (_restoringState)",
  graph_loading: "a graph load is still flagged in progress (isLoadingGraph)",
  preview: "the workflow is in preview mode",
  unreadable: "the tracker's flags could not be read",
};

function stillStaleMessage({ closedDepth = 0, blockers = [] } = {}) {
  const what =
    closedDepth > 0
      ? `a stranded transaction ${closedDepth} level(s) deep was closed and the capture ran, but ` +
        `the snapshot is STILL behind the live canvas`
      : `there was no open change transaction to close (depth 0), so the stranded-transaction ` +
        `cause is ruled out — this flag cannot help here`;
  const named = blockers
    .filter((b) => !b.startsWith("open_transaction:"))
    .map((b) => BLOCKER_TEXT[b] ?? b);
  const cause = named.length
    ? `MEASURED: ${named.join("; ")}. While that holds ComfyUI skips every capture, so no save ` +
      `can include the canvas's changes; wait and retry, and if it persists that flag is stuck.`
    : `None of the observable capture blockers holds (no open transaction, no undo restore, no ` +
      `graph load, app.graph present). What remains is upstream's isActiveTracker check, which ` +
      `this panel cannot read, or a live canvas that is not this workflow's graph at all — the ` +
      `same disagreement a [root-shape-mismatch] refusal reports.`;
  return (
    `close_stranded_transaction did NOT save: ${what}. ${cause} NOTHING was written and the ` +
    `canvas is intact. Do not retry this flag. Keep the tab open, copy the work out (select ` +
    `all, copy), and do not re-open the workflow from disk or close the tab — both replace the ` +
    `only copy of those changes (panel#2139).`
  );
}
