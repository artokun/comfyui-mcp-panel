/**
 * panel#2139 / panel#2284 — the EXPLICIT recovery for a stranded ChangeTracker
 * transaction: `panel_save_workflow({close_stranded_transaction: true})`.
 *
 * Driven over a tracker that reproduces upstream's transaction semantics
 * (comfyui-frontend 1.49.6 `changeTracker.ts`): `beforeChange` increments,
 * `afterChange` decrements and captures on reaching 0, and `captureCanvasState`
 * returns silently while the depth is > 0. The properties pinned here are the ones
 * the maintainer's rig measurements made load-bearing: the clamp must let ONE capture
 * land, must never drive the depth negative when the stranded transaction (or any
 * transaction that was genuinely open) closes later, and must refuse — touching
 * nothing — on a depth that is zero, negative, or unreadable.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  STRANDED_TRANSACTION_STATUS,
  captureBlockers,
  closeStrandedChangeTransaction,
  inspectChangeTransaction,
  strandedTransactionDisclosure,
  strandedTransactionRefusalError,
} from "../../web/js/lib/stranded-transaction.js";
import {
  SAVE_PATH_GUARD_REASON,
  workflowSaveRefusalError,
} from "../../web/js/lib/save-path-guard.js";

const PANEL_JS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "web", "js", "comfyui-mcp-panel.js");

function makeTracker(canvas) {
  class ChangeTracker {
    static isLoadingGraph = false;
    constructor() {
      this.changeCount = 0;
      this._restoringState = false;
      this.activeState = JSON.parse(JSON.stringify(canvas));
      this.undoQueue = [];
      this.captures = 0;
    }
    beforeChange() {
      this.changeCount++;
    }
    afterChange() {
      if (!--this.changeCount) this.checkState();
    }
    captureCanvasState() {
      if (this.changeCount > 0 || this._restoringState || ChangeTracker.isLoadingGraph) return;
      this.captures++;
      const current = JSON.parse(JSON.stringify(canvas));
      if (JSON.stringify(current) === JSON.stringify(this.activeState)) return;
      this.undoQueue.push(this.activeState);
      this.activeState = current;
    }
    checkState() {
      this.captureCanvasState();
    }
  }
  return new ChangeTracker();
}

/** The stranded shape: a transaction opened, edits made, and its afterChange never ran. */
function strandedFixture() {
  const canvas = { nodes: [{ id: 1 }, { id: 2 }] };
  const tracker = makeTracker(canvas);
  tracker.beforeChange(); // never closed
  canvas.nodes.push({ id: 3 }); // the unsaved edit
  tracker.captureCanvasState(); // a nudge / prepareForSave — swallowed
  return { canvas, tracker };
}

test("#2139 baseline: inside a stranded transaction the snapshot cannot follow the canvas", () => {
  const { tracker } = strandedFixture();
  assert.equal(tracker.changeCount, 1);
  assert.equal(tracker.activeState.nodes.length, 2, "save would serialize the stale 2-node snapshot");
  // A nudge opens and closes its own pair: depth returns to 1, never 0 (measured).
  tracker.beforeChange();
  tracker.afterChange();
  assert.equal(tracker.changeCount, 1);
  assert.equal(tracker.activeState.nodes.length, 2);
});

test("#2139 close: clamps to 0, captures the LIVE canvas once, and reports the depth", () => {
  const { tracker } = strandedFixture();
  const outcome = closeStrandedChangeTransaction(tracker, {
    capture: () => {
      tracker.captureCanvasState();
      return { verdict: "captured" };
    },
  });
  assert.equal(outcome.status, STRANDED_TRANSACTION_STATUS.CLOSED);
  assert.equal(outcome.depth, 1);
  assert.equal(outcome.capture.verdict, "captured");
  assert.equal(tracker.changeCount, 0);
  assert.equal(tracker.activeState.nodes.length, 3, "the snapshot now holds the edit — nothing discarded");
  assert.equal(tracker.undoQueue.length, 1, "one undo entry, as measured");
  const disclosure = strandedTransactionDisclosure(outcome);
  assert.equal(disclosure.closed, true);
  assert.equal(disclosure.depth, 1);
  assert.match(disclosure.note, /close_stranded_transaction/);
});

test("#2139 balance: a LATE close of the stranded transaction cannot drive the depth negative", () => {
  const { canvas, tracker } = strandedFixture();
  closeStrandedChangeTransaction(tracker, { capture: () => tracker.captureCanvasState() });
  // The stranded transaction finally closes (or a user drag that was mid-transaction).
  canvas.nodes.push({ id: 4 });
  tracker.afterChange();
  assert.equal(tracker.changeCount, 0, "absorbed, not -1 (negative disables undo/modified tracking)");
  assert.equal(tracker.activeState.nodes.length, 4, "and it still captured, as its own afterChange would");
  assert.equal(
    Object.prototype.hasOwnProperty.call(tracker, "afterChange"),
    false,
    "the shim removes itself once the clamped depth is paid back",
  );
  // From here on upstream semantics are untouched.
  tracker.beforeChange();
  canvas.nodes.push({ id: 5 });
  tracker.afterChange();
  assert.equal(tracker.changeCount, 0);
  assert.equal(tracker.activeState.nodes.length, 5);
});

test("#2139 balance: transactions opened AFTER the clamp pair normally and are never absorbed", () => {
  const { canvas, tracker } = strandedFixture();
  closeStrandedChangeTransaction(tracker, { capture: () => tracker.captureCanvasState() });
  tracker.beforeChange();
  canvas.nodes.push({ id: 4 });
  assert.equal(tracker.changeCount, 1);
  tracker.afterChange();
  assert.equal(tracker.changeCount, 0, "a fresh pair closes through the ORIGINAL afterChange");
  assert.equal(tracker.activeState.nodes.length, 4);
  assert.equal(Object.prototype.hasOwnProperty.call(tracker, "afterChange"), true, "debt still owed");
  // Interleaved: a new pair is open when the stranded one finally closes.
  tracker.beforeChange();
  tracker.afterChange(); // count 1 -> 0 through the original (not absorbed: count was > 0)
  tracker.afterChange(); // the stranded close arrives at 0 -> absorbed
  assert.equal(tracker.changeCount, 0);
});

test("#2139 a deeper stranding is clamped and absorbed level by level", () => {
  const canvas = { nodes: [{ id: 1 }] };
  const tracker = makeTracker(canvas);
  tracker.beforeChange();
  tracker.beforeChange();
  canvas.nodes.push({ id: 2 });
  const outcome = closeStrandedChangeTransaction(tracker, { capture: () => tracker.captureCanvasState() });
  assert.equal(outcome.depth, 2);
  tracker.afterChange();
  tracker.afterChange();
  assert.equal(tracker.changeCount, 0);
  tracker.afterChange(); // a THIRD, unrelated stray afterChange is not ours to absorb
  assert.equal(tracker.changeCount, -1, "only the clamped depth is balanced — nothing more is hidden");
});

test("#2139 refuses, touching nothing, when there is no stranded transaction to close", () => {
  const canvas = { nodes: [{ id: 1 }] };
  const clean = makeTracker(canvas);
  let captured = false;
  const capture = () => {
    captured = true;
  };
  assert.equal(closeStrandedChangeTransaction(clean, { capture }).status, STRANDED_TRANSACTION_STATUS.NOT_STRANDED);

  const negative = makeTracker(canvas);
  negative.changeCount = -1;
  const corrupt = closeStrandedChangeTransaction(negative, { capture });
  assert.equal(corrupt.status, STRANDED_TRANSACTION_STATUS.CORRUPT);
  assert.equal(negative.changeCount, -1, "a negative depth is reported, never 'fixed'");
  assert.match(strandedTransactionRefusalError(corrupt).message, /NEGATIVE \(-1\)[\s\S]*NOTHING was written/);

  const restoring = makeTracker(canvas);
  restoring.beforeChange();
  restoring._restoringState = true;
  assert.equal(closeStrandedChangeTransaction(restoring, { capture }).status, STRANDED_TRANSACTION_STATUS.BUSY);
  assert.equal(restoring.changeCount, 1);

  for (const odd of [{}, { changeCount: "1" }, { changeCount: 1.5 }, null]) {
    assert.equal(inspectChangeTransaction(odd).status, STRANDED_TRANSACTION_STATUS.UNRECOGNIZED);
  }
  assert.equal(captured, false, "no refusal path ran a capture");
  for (const t of [clean, negative, restoring]) {
    assert.equal(Object.prototype.hasOwnProperty.call(t, "afterChange"), false, "no shim installed");
  }
});

test("#2139/#2284 the default STALE_SNAPSHOT refusal names the explicit way out", () => {
  const msg = workflowSaveRefusalError({
    allow: false,
    reason: SAVE_PATH_GUARD_REASON.STALE_SNAPSHOT,
    destinationPath: "workflows/big.json",
  }).message;
  assert.match(msg, /panel_save_workflow\(\{close_stranded_transaction: true\}\)/);
  assert.match(msg, /discards nothing/);
  assert.match(msg, /NOTHING was\s+written/, "the default still refuses");
});

test("#2139 wiring: both save handlers run the opt-in BEFORE the save, and only on a proven-stale stranded tracker", () => {
  const src = readFileSync(PANEL_JS, "utf8");
  const helperAt = src.indexOf("async function closeStrandedTransactionForSave(requested)");
  assert.ok(helperAt > 0, "helper exists");
  const helper = src.slice(helperAt, src.indexOf("\nfunction installSavePathGuard(", helperAt));
  assert.match(helper, /if \(requested !== true\) return null;/, "opt-in only — never automatic");
  const staleCheck = helper.indexOf("saveWouldPersistStaleSnapshot(wf, tracker.activeState)");
  const close = helper.indexOf("closeStrandedChangeTransaction(tracker");
  assert.ok(staleCheck > 0 && close > staleCheck, "closes only after the save is proven to be refused stale");
  assert.match(helper, /verdict !== "captured"[\s\S]*throw strandedTransactionRefusalError/);

  for (const sig of ["async workflow_save({ name, rid } = {})", "async workflow_save_as({ name, rid })"]) {
    const at = src.indexOf(sig);
    const body = src.slice(at, src.indexOf("runBoundedWorkflowSave(", at));
    assert.match(body, /closeStrandedTransactionForSave\(arguments\[0\]\?\.close_stranded_transaction\)/, sig);
    const reply = src.slice(at, src.indexOf("\n  },", at));
    assert.match(reply, /stranded_transaction: stranded/, `${sig} discloses what it closed`);
  }
});

test("still-stale: captureBlockers names only the early returns observably holding", () => {
  const t = makeTracker({ nodes: [] });
  assert.deepEqual(captureBlockers(t, { graphPresent: true }), []);
  t.changeCount = 2;
  t._restoringState = true;
  t.constructor.isLoadingGraph = true;
  try {
    assert.deepEqual(captureBlockers(t, { graphPresent: false }), [
      "no_graph",
      "open_transaction:2",
      "undo_restoring",
      "graph_loading",
    ]);
  } finally {
    t.constructor.isLoadingGraph = false;
  }
});

test("still-stale: depth 0 says the flag cannot help and does not recommend it again", () => {
  const msg = strandedTransactionRefusalError({
    status: STRANDED_TRANSACTION_STATUS.STILL_STALE,
    closedDepth: 0,
    blockers: [],
  }).message;
  assert.match(msg, /no open change transaction to close \(depth 0\)/);
  assert.match(msg, /isActiveTracker/);
  assert.match(msg, /Do not retry this flag/);
  assert.match(msg, /NOTHING was written/);
  assert.doesNotMatch(msg, /close_stranded_transaction: true/);
});

test("still-stale: after a close, names the measured stuck flag", () => {
  const msg = strandedTransactionRefusalError({
    status: STRANDED_TRANSACTION_STATUS.STILL_STALE,
    closedDepth: 1,
    blockers: ["graph_loading"],
  }).message;
  assert.match(msg, /1 level\(s\) deep was closed/);
  assert.match(msg, /MEASURED: a graph load is still flagged in progress/);
});

test("still-stale wiring: depth 0 and post-capture both re-check staleness instead of passing through", () => {
  const src = readFileSync(PANEL_JS, "utf8");
  const helperAt = src.indexOf("async function closeStrandedTransactionForSave(requested)");
  const helper = src.slice(helperAt, src.indexOf("\nfunction installSavePathGuard(", helperAt));
  const notStranded = helper.slice(helper.indexOf("NOT_STRANDED"), helper.indexOf('seen.status !== "stranded"'));
  assert.match(notStranded, /saveWouldPersistStaleSnapshot[\s\S]*STILL_STALE/, "depth 0 + stale refuses with STILL_STALE");
  const afterCapture = helper.slice(helper.indexOf('verdict !== "captured"'));
  assert.match(afterCapture, /saveWouldPersistStaleSnapshot\(wf, tracker\.activeState\)[\s\S]*STILL_STALE[\s\S]*strandedTransactionDisclosure/);
});

test("#2353 do not force-close a modern workflow's transaction during a load or preview", () => {
  for (const [flag, reason] of [["isLoadingGraph", "graph_loading"], ["preview", "preview"]]) {
    const tracker = makeTracker({ nodes: [] });
    tracker.beforeChange();
    tracker[flag] = true;
    assert.deepEqual(captureBlockers(tracker, { graphPresent: true }), ["open_transaction:1", reason]);
    assert.equal(inspectChangeTransaction(tracker).status, STRANDED_TRANSACTION_STATUS.BUSY);
    assert.equal(tracker.changeCount, 1);
  }
});

for (const depth of [0, 2]) {
  test(`#2383 depth ${depth} checks canvas ownership before and after asynchronous capture`, async () => {
    const src = readFileSync(PANEL_JS, "utf8");
    const start = src.indexOf("async function closeStrandedTransactionForSave(requested)");
    const body = src.slice(start, src.indexOf("\nfunction installSavePathGuard(", start));
    for (const change of ["foreign", "tab", "tracker", "graph", "owner", "idle"]) {
      const root = {};
      const app = { graph: root };
      const tracker = makeTracker({ nodes: [] });
      tracker.changeCount = depth;
      const wf = { changeTracker: tracker, graph: root, uuid: "first" };
      let active = wf;
      let calls = 0;
      const deps = {
        app, window: { comfyAPI: { app: { app } } },
        activeWorkflowRef: () => active,
        sameWorkflowObject: (a, b) => a === b,
        workflowObjectUuid: (w) => w.uuid,
        describeLiveCanvasBinding: () => change === "foreign" ? "foreign" : "bound",
        saveWouldPersistStaleSnapshot: (_w, state) => state.nodes.length !== 1,
        captureBlockers, closeStrandedChangeTransaction, inspectChangeTransaction,
        strandedTransactionDisclosure, strandedTransactionRefusalError, STRANDED_TRANSACTION_STATUS,
        withTimeout: (p) => p,
        captureCanvasIntoTracker: () => {
          calls++;
          return { verdict: "pending", settled: Promise.resolve().then(() => {
            tracker.activeState = { nodes: [{ id: 1 }] };
            if (change === "tab") active = { ...wf };
            if (change === "tracker") wf.changeTracker = { ...tracker };
            if (change === "graph") app.graph = {};
            if (change === "owner") wf.uuid = "other";
            return "captured";
          }) };
        },
      };
      const recover = new Function(...Object.keys(deps),
        `${body}\nreturn closeStrandedTransactionForSave;`)(...Object.values(deps));
      if (change === "idle") {
        const disclosure = await recover(true);
        assert.equal(Boolean(disclosure), depth > 0);
      } else {
        await assert.rejects(recover(true), /nothing was written/i, change);
      }
      assert.equal(calls, change === "foreign" ? 0 : 1);
      if (change === "foreign") assert.equal(tracker.changeCount, depth);
    }
  });
}
