import { diagnosticsForRoot } from "../../web/js/lib/root-diagnostics.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as promptInputs from "../../web/js/lib/legacy-prompt-inputs.js";
import { fileURLToPath } from "node:url";

import {
  appliedTmpOpenShouldFailClosed,
  isUnsavedTmpOpenSelector,
  settleOpenedWorkflowActive,
  settleOwnedOpenedTmpRoutingKey,
  settleOwnedOpenedWorkflowActive,
} from "../../web/js/lib/settle-open-active.js";
import { settleOpenedWorkflowReadable } from "../../web/js/lib/settle-open-readable.js";
import {
  graphMutationReconnectGate,
  workflowOpenReadinessRefusalError,
  readWorkflowOpenReadinessRefusal,
} from "../../web/js/lib/reconnect-recovery.js";
import { activeWorkflowPossiblyStale } from "../../web/js/lib/reconnect-staleness.js";
import { classifyPinnedTarget } from "../../web/js/lib/workflow-chat-identity.js";
import {
  decideLiveCanvasCapture,
  installActivePointerWatch,
  POINTER_WATCH_UNAVAILABLE_NOTICE,
} from "../../web/js/lib/live-canvas-capture-gate.js";
import {
  graphCommandBindingBar,
  graphRootMatchesState,
  graphRootStructureExtendsActiveWorkflow,
  graphRootWorkflowUuidMatches,
  graphRootWorkflowUuidMismatches,
  resolveGraphBindingVerdict,
} from "../../web/js/lib/graph-binding.js";
import {
  classifyOpenSwitchFailure,
  openSwitchFailureMessage,
} from "../../web/js/lib/open-switch-failure.js";

const PANEL_JS = fileURLToPath(new URL("../../web/js/comfyui-mcp-panel.js", import.meta.url));
const SRC = readFileSync(PANEL_JS, "utf8").replace(/\r\n/g, "\n");

const sameWorkflowObject = (a, b) => a === b;

// Evaluate the REAL inline ownership/generation block from the panel. The lifecycle
// test below drives the same guard, generation advance, proof invalidation, and
// downstream gates that production callers use; it is not a second implementation.
const RELOAD_GUARD_SOURCE = SRC.match(
  /let workflowReloadGuard = null;[\s\S]*?function activeWorkflowReloadGuard\(\) \{[\s\S]*?\n\}/,
);
assert.ok(RELOAD_GUARD_SOURCE, "could not locate the production reload guard block");

function realReloadGuard({ now, reconnectEpoch = 4 } = {}) {
  const factory = new Function(
    "Date",
    "backendReconnectEpoch",
    "activeWorkflowResyncEpoch",
    "postReconnectBindingProofEpoch",
    `${RELOAD_GUARD_SOURCE[0]}\nreturn { acquireWorkflowReloadGuard, releaseWorkflowReloadGuard, ` +
      `beginWorkflowReloadStep, endWorkflowReloadStep, ownsWorkflowReloadGuard, ` +
      `activeWorkflowReloadGuard, nextWorkflowBindingGeneration, invalidateWorkflowBindingProof, ` +
      `stampProof: (epoch) => { activeWorkflowResyncEpoch = epoch; postReconnectBindingProofEpoch = epoch; }, ` +
      `proofs: () => ({ activeWorkflowResyncEpoch, postReconnectBindingProofEpoch }) };`,
  );
  return factory(
    { now: () => now.t },
    reconnectEpoch,
    reconnectEpoch,
    reconnectEpoch,
  );
}

function balancedFrom(src, marker, openAt = null) {
  const start = src.indexOf(marker);
  assert.notEqual(start, -1, `missing marker: ${marker}`);
  const open = openAt ?? src.indexOf("{", start + marker.length);
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "/" && src[i + 1] === "/") {
      i = src.indexOf("\n", i + 2);
      if (i < 0) break;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i = src.indexOf("*/", i + 2);
      if (i < 0) break;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      for (i += 1; i < src.length; i += 1) {
        if (src[i] === "\\") {
          i += 1;
          continue;
        }
        if (src[i] === quote) break;
      }
      continue;
    }
    if (ch === "{") depth += 1;
    if (ch === "}" && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`unterminated block: ${marker}`);
}

const PINIA_STORE_HELPER_SOURCE = balancedFrom(SRC, "function getPiniaStore(id)");
const LIVE_CANVAS_BINDING_SOURCE = balancedFrom(SRC, "function describeLiveCanvasBinding(wf)");

function productionDescribeLiveCanvasBinding(environment) {
  const factory = new Function(
    "app",
    "workflowObjectUuid",
    "workflowStableUuid",
    "graphRootWorkflowUuidMatches",
    "graphRootWorkflowUuidMismatches",
    "workflowOwnsRootUuidTag",
    "WORKFLOW_META_NAMESPACE",
    "WORKFLOW_UUID_FIELD",
    `${LIVE_CANVAS_BINDING_SOURCE}\nreturn describeLiveCanvasBinding;`,
  );
  return factory(
    environment.app,
    environment.workflowObjectUuid,
    environment.workflowStableUuid,
    environment.graphRootWorkflowUuidMatches ?? graphRootWorkflowUuidMatches,
    environment.graphRootWorkflowUuidMismatches ?? graphRootWorkflowUuidMismatches,
    environment.workflowOwnsRootUuidTag,
    environment.WORKFLOW_META_NAMESPACE,
    environment.WORKFLOW_UUID_FIELD,
  );
}

// Execute a shipped executor body with the shipped reload guard and proof helper.
// The frontend-facing services are supplied by each lifecycle test, but the operation
// and its ownership/generation implementation are not re-created in the test.
function productionExecutor(methodName, environment) {
  const signature = `async ${methodName}({`;
  const sigStart = SRC.indexOf(signature);
  assert.notEqual(sigStart, -1, `${methodName} not found`);
  const bodyBrace = SRC.indexOf(") {", sigStart) + 1;
  const methodSource = balancedFrom(SRC, signature, bodyBrace).replace(
    new RegExp(`^async ${methodName}\\(`),
    `async function ${methodName}(`,
  );
  const factory = new Function(
    "sandbox",
    `with (sandbox) {\n${RELOAD_GUARD_SOURCE[0]}\n${PINIA_STORE_HELPER_SOURCE}\n${methodSource}\n` +
      `return { method: ${methodName}, guard: () => activeWorkflowReloadGuard(), ` +
      `proofs: () => ({ active: activeWorkflowResyncEpoch, post: postReconnectBindingProofEpoch }) };\n}`,
  );
  // Shipped #1911 helpers are the default so a production open eval drives the
  // same gate the panel imports. A test may still override them.
  const sandbox = {
    ...promptInputs,
    decideLiveCanvasCapture,
    installActivePointerWatch,
    POINTER_WATCH_UNAVAILABLE_NOTICE,
    workflowOpenReadinessRefusalError,
    readWorkflowOpenReadinessRefusal,
    // #2158 — the shipped switch-failure classifier. A `new Function` scope has no module
    // bindings, so an import the executor body now references is an undefined identifier
    // here; without these the native-failure path throws a TypeError out of its own catch
    // and the open walks on down the success path.
    diagnosticsForRoot,
    classifyOpenSwitchFailure,
    openSwitchFailureMessage,
    graphRootMatchesState,
    graphRootWorkflowUuidMatches,
    graphRootWorkflowUuidMismatches,
    describeLiveCanvasBinding: productionDescribeLiveCanvasBinding(environment),
    isUnsavedTmpOpenSelector,
    appliedTmpOpenShouldFailClosed,
    settleOwnedOpenedTmpRoutingKey,
    readExistingWorkflowTabId: (wf) => (wf?.path ? `wf:${wf.path}` : null),
    ...environment,
  };
  const scope = new Proxy(sandbox, {
    has: () => true,
    get(target, key) {
      if (key === Symbol.unscopables) return undefined;
      return Object.prototype.hasOwnProperty.call(target, key) ? target[key] : globalThis[key];
    },
  });
  return factory(scope);
}

function productionReadableOpenEnvironment({
  readableAfterRetry,
  readableButMismatched = false,
  mismatchOnlyFirstLoad = false,
}) {
  const previous = { path: "workflows/previous.json" };
  const target = {
    path: "workflows/target.json",
    filename: "target.json",
    isModified: false,
    activeState: {
      nodes: [{ id: 1, type: "KSampler", widgets_values: ["target-value"] }],
      links: [],
      groups: [],
      last_node_id: 1,
      extra: { comfyui_mcp: { workflow_uuid: "c2512bcc-6a89-4b9f-a58c-ff48a2eb7e95" } },
    },
  };
  const root = { _nodes: [], extra: {} };
  const uuid = "c2512bcc-6a89-4b9f-a58c-ff48a2eb7e95";
  let active = previous;
  let loads = 0;
  let outlines = 0;
  let contentProofs = 0;
  const app = {
    rootGraph: root,
    graph: root,
    canvas: {},
    loadGraphData: async (state) => {
      loads += 1;
      root.extra = state.extra;
      const mismatched = readableButMismatched && (!mismatchOnlyFirstLoad || loads === 1);
      root._nodes = [
        {
          id: 1,
          type: "KSampler",
          widgets_values: [mismatched ? "stale-value" : "target-value"],
        },
      ];
    },
    extensionManager: {
      workflow: {
        openWorkflows: [target],
        workflows: [],
        getWorkflowByPath: () => target,
        openWorkflow: async () => {
          active = target;
        },
      },
    },
  };
  const status = { PROVEN: "proven", CONTENT_UNVERIFIED: "content-unverified", UNPROVEN: "unproven" };
  return {
    target,
    counters: () => ({ loads, outlines, contentProofs }),
    environment: {
      backendReconnectEpoch: 4,
      activeWorkflowResyncEpoch: 4,
      postReconnectBindingProofEpoch: 4,
      app,
      activeWorkflowRef: () => active,
      sameWorkflowObject: (a, b) => a === b,
      workflowTabId: (workflow) => `wf:${workflow.path}`,
      WORKFLOW_META_NAMESPACE: "comfyui_mcp",
      WORKFLOW_UUID_FIELD: "workflow_uuid",
      WORKFLOW_PATH_FIELD: "workflow_path",
      OPEN_PROOF_FIELD: "open_proof",
      workflowObjectUuid: () => uuid,
      workflowStableUuid: () => uuid,
      workflowOwnsRootUuidTag: () => false,
      workflowUuidOwner: () => null,
      getWorkflowTitle: () => "Target",
      waitForReconnectHandshakeBeforeOpen: async () => {},
      comfyBackendIsDown: () => false,
      postReconnectBindingSettleWindow: () => false,
      nodeDefRefreshInFlight: null,
      flushSourceCanvasBeforeSwitch: async () => {},
      claimActiveWorkflowMove: () => {},
      acquireCanvasInteractionLock: () => null,
      releaseCanvasInteractionLock: () => {},
      MOVE_CAUSES: { OPEN_EXECUTOR: "workflow_open" },
      settleOpenedWorkflowTarget: async () => ({ target, loaded: false }),
      workflowRecordMatchesSelector: () => true,
      installNodeConfigureIsolation: () => ({ failures: [], restore: () => {} }),
      installGraphConfigureWatch: () => ({ restore: () => {} }),
      loadRestoreCompleted: () => true,
      retryNodeRestores: async () => ({ restored: [], failed: [], recovered: [] }),
      liteGraphGlobal: () => null,
      getGraphCtx: () => ({ graph: root, rootGraph: root }),
      describeLiveCanvasBinding: () => "unknown",
      applySavedNodePresentation: () => {},
      applySavedSubgraphHostWidgets: () => {},
      decideOpenStaleness: () => ({ stale: false, reload: false }),
      describeRepaintSourceBinding: () => "unknown",
      graphRootCarriesOpenProof: () => true,
      graphRootWorkflowUuidMatches: () => true,
      graphRootReproducesStateContent: ({ rootGraph, state }) => {
        contentProofs += 1;
        const liveValue = rootGraph?._nodes?.[0]?.widgets_values?.[0];
        const requestedValue = state?.nodes?.[0]?.widgets_values?.[0];
        return {
          proven: loads > 1 && liveValue === requestedValue,
          presentationOnly: false,
          normalizedOnly: false,
        };
      },
      describeGraphStateDifference: () => ({ comparable: true, surfaces: ["nodes"], accountedSurfaces: [], nodeDifference: null }),
      openContentDifferenceIsDefinitionsOnly: () => false,
      resolveOpenRebindVerdict: ({ contentMatches }) =>
        contentMatches ? { status: status.PROVEN } : { status: status.CONTENT_UNVERIFIED },
      describeOpenRebindOutcome: () => "content could not be verified",
      OPEN_REBIND_STATUS: status,
      GRAPH_TOOL_EXECUTORS: {
        graph_outline: () => {
          outlines += 1;
          return readableButMismatched || (readableAfterRetry && loads > 1)
            ? { node_count: 1, outline: "1 KSampler", detail_level: "full" }
            : null;
        },
      },
      settleOpenedWorkflowReadable,
      settleOwnedOpenedWorkflowActive,
      noteOpenAttempt: () => ({ seq: 1 }),
      backendSocketReplyFields: () => ({}),
      activeWorkflowUuidForOpenReply: () => uuid,
      describeOpenActiveBinding: () => ({ active_matches_target: true }),
      canvasFileDivergenceNote: () => null,
      failOpenRebindUnknown: (error) => error,
      coerceMessageText: (value) => String(value),
    },
  };
}

function workflowPiniaDocument(workflowStore) {
  return {
    getElementById: () => ({
      __vue_app__: { config: { globalProperties: { $pinia: { _s: new Map([["workflow", workflowStore]]) } } } },
    }),
    querySelector: () => null,
  };
}

function fakeClock() {
  let time = 0;
  return {
    now: () => time,
    wait: async (ms) => {
      time += ms;
    },
  };
}

test("#887 production sequence rejects a delayed active-canvas reversion", async () => {
  const previous = { path: "workflows/previous.json" };
  const target = { path: "workflows/target.json" };
  let active = target;
  const probes = [];
  const clock = fakeClock();

  // This models the event that arrives after the store's synchronous active read but
  // before the command releases its open guard. The probe is the production caller's
  // actual read/comparison sequence, not a pure comparison-helper assertion.
  const result = await settleOpenedWorkflowActive({
    target,
    readActive: () => {
      probes.push(active);
      return active;
    },
    sameWorkflowObject,
    wait: async (ms) => {
      active = previous;
      await clock.wait(ms);
    },
    now: clock.now,
    budgetMs: 30,
    pollMs: 10,
    stableMs: 10,
  });

  assert.equal(result.status, "different");
  assert.equal(result.active, previous);
  assert.ok(probes.length >= 2, "the active binding was re-probed after the event-loop turn");
});

test("#887 delayed target activation is accepted only after a stable probe window", async () => {
  const previous = { path: "workflows/previous.json" };
  const target = { path: "workflows/target.json" };
  let active = previous;
  const clock = fakeClock();

  const result = await settleOpenedWorkflowActive({
    target,
    readActive: () => active,
    sameWorkflowObject,
    wait: async (ms) => {
      await clock.wait(ms);
      if (clock.now() >= 10) active = target;
    },
    now: clock.now,
    budgetMs: 50,
    pollMs: 5,
    stableMs: 10,
  });

  assert.equal(result.status, "settled");
  assert.equal(result.active, target);
});

test("#887 unreadable active state stays unknown", async () => {
  const clock = fakeClock();
  const target = { path: "workflows/target.json" };
  const result = await settleOpenedWorkflowActive({
    target,
    readActive: () => null,
    sameWorkflowObject,
    wait: clock.wait,
    now: clock.now,
    budgetMs: 10,
    pollMs: 5,
    stableMs: 0,
  });

  assert.equal(result.status, "unknown");
});

test("#1898 settles a readable outline after one normalization retry", async () => {
  const target = { path: "workflows/target.json" };
  let settleCalls = 0;
  let outlineCalls = 0;
  let retries = 0;

  const result = await settleOpenedWorkflowReadable({
    settleActive: async () => {
      settleCalls += 1;
      return { status: "settled", active: target };
    },
    readGraphOutline: async () => {
      outlineCalls += 1;
      return outlineCalls === 1 ? null : { node_count: 1, outline: "1 KSampler", detail_level: "full" };
    },
    retryNormalization: async () => {
      retries += 1;
      return true;
    },
  });

  assert.equal(result.status, "settled-readable");
  assert.equal(result.retried, true);
  assert.equal(retries, 1, "normalization is retried once");
  assert.equal(outlineCalls, 2, "the readable graph is re-probed after retry");
  assert.equal(settleCalls, 4, "identity is settled before retry and after the final probe");
});

test("#1898 retries when a readable outline still lacks the final content proof", async () => {
  const target = { path: "workflows/target.json" };
  let outlineCalls = 0;
  let settleCalls = 0;
  let retries = 0;

  const result = await settleOpenedWorkflowReadable({
    settleActive: async () => {
      settleCalls += 1;
      return { status: "settled", active: target };
    },
    readGraphOutline: async () => {
      outlineCalls += 1;
      return { node_count: 8, outline: "8 nodes", detail_level: "full" };
    },
    shouldRetryNormalization: () => true,
    retryNormalization: async () => {
      retries += 1;
      return true;
    },
  });

  assert.equal(result.status, "settled-readable");
  assert.equal(result.retried, true);
  assert.equal(retries, 1, "a readable but unproven graph gets one bounded retry");
  assert.equal(outlineCalls, 2, "the graph is re-probed after the retry");
  assert.equal(settleCalls, 4, "identity is settled before and after the retry, then at return");
});

test("#1898 a readable outline does not retry when the caller declines", async () => {
  const target = { path: "workflows/target.json" };
  let retries = 0;
  let outlineCalls = 0;

  const result = await settleOpenedWorkflowReadable({
    settleActive: async () => ({ status: "settled", active: target }),
    readGraphOutline: async () => {
      outlineCalls += 1;
      return { node_count: 8, outline: "8 nodes", detail_level: "full" };
    },
    shouldRetryNormalization: () => false,
    retryNormalization: async () => {
      retries += 1;
      return true;
    },
  });

  assert.equal(result.status, "settled-readable");
  assert.equal(result.retried, false);
  assert.equal(retries, 0, "leftover-source or already-proven content must not reload");
  assert.equal(outlineCalls, 1, "a declined retry keeps the first readable probe");
});

test("#1898 keeps an unreadable or unproven graph outcome unknown", async () => {
  const target = { path: "workflows/target.json" };
  let retries = 0;
  const result = await settleOpenedWorkflowReadable({
    settleActive: async () => ({ status: "settled", active: target }),
    readGraphOutline: async () => null,
    retryNormalization: async () => {
      retries += 1;
      return true;
    },
  });

  assert.equal(result.status, "unknown");
  assert.equal(retries, 1, "an unreadable graph gets only the bounded retry");

  let identityRetries = 0;
  const identityUnknown = await settleOpenedWorkflowReadable({
    settleActive: async () => ({ status: "unknown", reason: "active workflow was unreadable" }),
    readGraphOutline: async () => ({ node_count: 1, outline: "1 KSampler", detail_level: "full" }),
    retryNormalization: async () => {
      identityRetries += 1;
      return true;
    },
  });
  assert.equal(identityUnknown.status, "unknown");
  assert.equal(identityRetries, 0, "an unreadable identity never authorizes normalization");
});

test("#887 a superseding open cannot turn an old settle result into success", async () => {
  const clock = fakeClock();
  const target = { path: "workflows/target.json" };
  let owns = true;
  let ended = 0;
  const result = await settleOwnedOpenedWorkflowActive({
    target,
    readActive: () => target,
    sameWorkflowObject,
    beginStep: () => true,
    ownsStep: () => owns,
    endStep: () => {
      ended += 1;
    },
    wait: async (ms) => {
      owns = false;
      await clock.wait(ms);
    },
    now: clock.now,
    budgetMs: 20,
    pollMs: 10,
    stableMs: 10,
  });

  assert.equal(result.status, "superseded");
  assert.equal(ended, 1, "the owned step always runs its cleanup");

  const notStarted = await settleOwnedOpenedWorkflowActive({
    target,
    readActive: () => target,
    sameWorkflowObject,
    beginStep: () => false,
    ownsStep: () => true,
    endStep: () => {
      ended += 1;
    },
    wait: clock.wait,
    now: clock.now,
    budgetMs: 10,
    pollMs: 5,
    stableMs: 0,
  });
  assert.equal(notStarted.status, "superseded");
  assert.equal(ended, 1, "a step that never acquired ownership has no cleanup to release");
});

test("#887 production lifecycle fences workflow_open/new supersession before immediate consumers", () => {
  const now = { t: 1_000_000 };
  const reconnectEpoch = 4;
  const guard = realReloadGuard({ now, reconnectEpoch });

  // The old open owns an awaited switch/probe. A newer workflow_new cannot replace
  // that live owner, because allowing both loads to settle would make their order
  // nondeterministic on the canvas.
  const oldOpenToken = guard.acquireWorkflowReloadGuard("workflow_open:old.json");
  const oldOpenGeneration = guard.nextWorkflowBindingGeneration();
  assert.equal(guard.beginWorkflowReloadStep(oldOpenToken), true);
  assert.equal(
    guard.acquireWorkflowReloadGuard("workflow_new"),
    null,
    "workflow_new must refuse while the open's mutating step is still in flight",
  );
  guard.endWorkflowReloadStep(oldOpenToken);
  guard.releaseWorkflowReloadGuard(oldOpenToken);

  // The new-tab operation then becomes the current binding generation and proves
  // itself. A late failure from the older open must not retire that proof.
  const newToken = guard.acquireWorkflowReloadGuard("workflow_new");
  const newGeneration = guard.nextWorkflowBindingGeneration();
  assert.equal(guard.beginWorkflowReloadStep(newToken), true);
  guard.stampProof(reconnectEpoch);
  guard.endWorkflowReloadStep(newToken);
  guard.releaseWorkflowReloadGuard(newToken);
  assert.equal(guard.invalidateWorkflowBindingProof(oldOpenGeneration), false);
  assert.deepEqual(guard.proofs(), {
    activeWorkflowResyncEpoch: reconnectEpoch,
    postReconnectBindingProofEpoch: reconnectEpoch,
  });

  // Conversely, a failure belonging to the current generation retires both proofs
  // before the same immediate workflow_list/pin/current-mode consumers run.
  assert.equal(guard.invalidateWorkflowBindingProof(newGeneration), true);
  const proof = guard.proofs();
  const activeConfirmed = !activeWorkflowPossiblyStale({
    reconnectEpoch,
    resyncEpoch: proof.activeWorkflowResyncEpoch,
    reconnectedAt: 100,
    now: 150,
  });
  const bindingSettleWindow = activeWorkflowPossiblyStale({
    reconnectEpoch,
    resyncEpoch: proof.activeWorkflowResyncEpoch,
    reconnectedAt: 100,
    now: 150,
  });
  assert.equal(activeConfirmed, false, "workflow_list must not trust retired active proof");
  assert.equal(classifyPinnedTarget("workflows/new.json", ["workflows/old.json"]), "mismatch");
  assert.equal(
    graphMutationReconnectGate({ cmd: "graph_set_widget", bindingSettleWindow })?.code,
    "post-reconnect-settling",
    "current-mode mutation must remain fail-closed until a fresh proof exists",
  );
});

test("#887 production workflow_open native failure retires proof before its negative reply", async () => {
  const previous = { path: "workflows/previous.json" };
  const target = { path: "workflows/target.json", filename: "target.json", isModified: false };
  const nativeError = new Error("native switch rejected after partial work");
  const journal = [];
  const panel = productionExecutor("workflow_open", {
    backendReconnectEpoch: 4,
    activeWorkflowResyncEpoch: 4,
    postReconnectBindingProofEpoch: 4,
    app: {
      canvas: {},
      extensionManager: {
        workflow: {
          openWorkflows: [target],
          workflows: [],
          getWorkflowByPath: () => target,
          openWorkflow: async () => {
            throw nativeError;
          },
        },
      },
    },
    activeWorkflowRef: () => previous,
    // #2158 — the executor now MEASURES the pointer in its native-failure catch, so this
    // scenario needs a real comparator. Without one the measurement degrades to
    // "not observable" and the clean negative this test exists to pin is unreachable.
    sameWorkflowObject,
    workflowTabId: (workflow) => `wf:${workflow.path}`,
    workflowStableUuid: () => "c2512bcc-6a89-4b9f-a58c-ff48a2eb7e95",
    noteOpenAttempt: (entry) => {
      journal.push(entry);
      return { seq: journal.length };
    },
    coerceMessageText: (value) => String(value),
    getWorkflowTitle: () => "Previous",
    waitForReconnectHandshakeBeforeOpen: async () => {},
    comfyBackendIsDown: () => false,
    postReconnectBindingSettleWindow: () => false,
    nodeDefRefreshInFlight: null,
    flushSourceCanvasBeforeSwitch: async () => {},
    claimActiveWorkflowMove: () => {},
    acquireCanvasInteractionLock: () => ({ token: 1 }),
    releaseCanvasInteractionLock: () => {},
    MOVE_CAUSES: { OPEN_EXECUTOR: "workflow_open" },
  });

  // #2158 — the rejection now CARRIES the original rather than BEING it. The raw browser
  // string was what the report could not act on, so the thrown error is the classified
  // one and the cause chain keeps the original for anyone who wants it verbatim.
  const failure = await panel.method({ path: target.path, rid: "native-failure" }).then(
    () => assert.fail("a native switch failure must reject"),
    (err) => err,
  );
  assert.equal(failure.cause, nativeError, "the original error is preserved as the cause");
  assert.match(failure.message, /native switch rejected after partial work/, "and quoted verbatim");
  assert.deepEqual(panel.proofs(), {
    active: 3,
    post: 3,
  });
  assert.equal(panel.guard(), null, "native failure must release the production reload guard");
  // The pointer never left `previous` in this scenario, and the executor MEASURED that,
  // so the clean negative this test exists to pin still holds — it is now earned rather
  // than asserted.
  assert.equal(journal.at(-1)?.applied, false, "the native failure remains a clean negative reply");
  assert.match(journal.at(-1)?.error ?? "", /native switch rejected/);
  // #2158 — and the receipt now names WHICH workflow it is about. The orchestrator's
  // correlator rejects a receipt whose resolved path does not match the request before it
  // reads `applied` at all, so a null here made the verdict above unreachable.
  assert.equal(journal.at(-1)?.resolved?.path, target.path);
  assert.equal(journal.at(-1)?.resolved?.routing_key, `wf:${target.path}`);
});

test("#2158 production workflow_open MEASURES a transport failure instead of asserting a negative", async () => {
  // The reported failure, executed: switching between two saved workflows when the
  // frontend's `/userdata` read throws the browser's transport error.
  const previous = { path: "workflows/VR180 Restoration - 1s Trim Proof.json" };
  const target = {
    path: "workflows/VR180 SeedVR2 Benchmark Runner.json",
    filename: "VR180 SeedVR2 Benchmark Runner.json",
    isModified: false,
  };
  // Firefox's wording, which is what the reporter saw.
  const nativeError = new Error("NetworkError when attempting to fetch resource.");
  const journal = [];
  // The store pushes the path into its open-tab list BEFORE the read that throws, so the
  // tab really is listed afterwards. That is the residue the old message denied.
  const openWorkflows = [];
  const panel = productionExecutor("workflow_open", {
    backendReconnectEpoch: 4,
    activeWorkflowResyncEpoch: 4,
    postReconnectBindingProofEpoch: 4,
    app: {
      canvas: {},
      extensionManager: {
        workflow: {
          openWorkflows,
          workflows: [target],
          getWorkflowByPath: () => target,
          openWorkflow: async () => {
            openWorkflows.push(target); // the store's pre-read mutation
            throw nativeError; // ...and then the fetch fails
          },
        },
      },
    },
    activeWorkflowRef: () => previous, // the pointer never moves
    sameWorkflowObject,
    workflowTabId: (workflow) => `wf:${workflow.path}`,
    workflowStableUuid: () => "c2512bcc-6a89-4b9f-a58c-ff48a2eb7e95",
    noteOpenAttempt: (entry) => {
      journal.push(entry);
      return { seq: journal.length };
    },
    coerceMessageText: (value) => String(value),
    getWorkflowTitle: () => "Proof",
    waitForReconnectHandshakeBeforeOpen: async () => {},
    comfyBackendIsDown: () => false,
    postReconnectBindingSettleWindow: () => false,
    nodeDefRefreshInFlight: null,
    flushSourceCanvasBeforeSwitch: async () => {},
    claimActiveWorkflowMove: () => {},
    acquireCanvasInteractionLock: () => ({ token: 1 }),
    releaseCanvasInteractionLock: () => {},
    MOVE_CAUSES: { OPEN_EXECUTOR: "workflow_open" },
  });

  const failure = await panel.method({ path: target.path, rid: "transport-failure" }).then(
    () => assert.fail("a transport failure must reject"),
    (err) => err,
  );

  // 1. The symptom: the bare browser string now arrives classified and routed.
  assert.match(failure.message, /NetworkError when attempting to fetch resource/, "verbatim");
  assert.match(failure.message, /TRANSPORT failure/);
  assert.match(failure.message, /GET \/userdata/);
  assert.match(failure.message, /no HTTP status or response body to report/);
  assert.match(failure.message, /VR180 SeedVR2 Benchmark Runner\.json/);

  // 2. The measurement, which is the part that used to be an assertion.
  assert.match(failure.message, /MEASURED, NOT ASSUMED/);
  assert.match(failure.message, /the switch did not happen/);
  assert.match(failure.message, /VR180 Restoration - 1s Trim Proof\.json/, "names the workflow still active");
  assert.match(failure.message, /re-issuing panel_open_workflow is safe/);

  // 3. The residue the old "nothing was applied" denied — OBSERVED here, because the
  //    fake store performs the same pre-read push the real one does.
  assert.ok(openWorkflows.includes(target), "the store really did list the tab before throwing");
  assert.match(failure.message, /now listed among the open workflow tabs/);

  // 4. The receipt keeps the accurate clean negative, so the orchestrator still tells the
  //    caller it is safe to retry — earned from the pointer read, not hardcoded.
  assert.equal(journal.at(-1)?.applied, false);
  assert.equal(journal.at(-1)?.resolved?.path, target.path);
});

test("#2158 production workflow_open still REJECTS when its own diagnosis throws", async () => {
  // The hazard the extraction harness surfaced. Diagnosis runs inside a catch block, and
  // a throw raised there lands in this executor's OUTER handler — which reads it as a
  // disk-read warning, leaves `openFailed` null, and lets the open continue down its
  // SUCCESS path. A workflow switch that threw would be reported as one that worked.
  const previous = { path: "workflows/previous.json" };
  const target = { path: "workflows/target.json", filename: "target.json", isModified: false };
  const nativeError = new Error("NetworkError when attempting to fetch resource.");
  const journal = [];
  const panel = productionExecutor("workflow_open", {
    backendReconnectEpoch: 4,
    activeWorkflowResyncEpoch: 4,
    postReconnectBindingProofEpoch: 4,
    app: {
      canvas: {},
      extensionManager: {
        workflow: {
          openWorkflows: [target],
          workflows: [],
          getWorkflowByPath: () => target,
          openWorkflow: async () => {
            throw nativeError;
          },
        },
      },
    },
    activeWorkflowRef: () => previous,
    sameWorkflowObject,
    // The diagnosis itself is broken. Whatever else happens, the FAILURE must survive.
    openSwitchFailureMessage: () => {
      throw new TypeError("openSwitchFailureMessage is not a function");
    },
    workflowTabId: (workflow) => `wf:${workflow.path}`,
    workflowStableUuid: () => "c2512bcc-6a89-4b9f-a58c-ff48a2eb7e95",
    noteOpenAttempt: (entry) => {
      journal.push(entry);
      return { seq: journal.length };
    },
    coerceMessageText: (value) => String(value),
    getWorkflowTitle: () => "Previous",
    waitForReconnectHandshakeBeforeOpen: async () => {},
    comfyBackendIsDown: () => false,
    postReconnectBindingSettleWindow: () => false,
    nodeDefRefreshInFlight: null,
    flushSourceCanvasBeforeSwitch: async () => {},
    claimActiveWorkflowMove: () => {},
    acquireCanvasInteractionLock: () => ({ token: 1 }),
    releaseCanvasInteractionLock: () => {},
    MOVE_CAUSES: { OPEN_EXECUTOR: "workflow_open" },
  });

  const failure = await panel.method({ path: target.path, rid: "diagnosis-throws" }).then(
    (ok) => assert.fail(`a failed switch must never resolve as success: ${JSON.stringify(ok)}`),
    (err) => err,
  );
  // The raw failure is kept rather than lost — degraded, but never silently successful.
  assert.equal(failure, nativeError);
  assert.match(journal.at(-1)?.error ?? "", /NetworkError/);
  assert.equal(panel.guard(), null, "and the reload guard is still released");
});

test("#2158 production workflow_open refuses the clean negative when the pointer DID move", async () => {
  // The hazard the hardcoded `false` was hiding. `openWorkflow` assigns
  // `activeWorkflow.value` and only THEN writes `comfyApp.canvas.bg_tint`, so a throw
  // after the pointer moved is reachable — and "confirmed not applied, safe to retry" is
  // then a claim about a canvas that has already become the target's.
  const previous = { path: "workflows/previous.json" };
  const target = { path: "workflows/target.json", filename: "target.json", isModified: false };
  const nativeError = new Error("Cannot set properties of null (setting 'bg_tint')");
  const journal = [];
  let active = previous;
  const panel = productionExecutor("workflow_open", {
    backendReconnectEpoch: 4,
    activeWorkflowResyncEpoch: 4,
    postReconnectBindingProofEpoch: 4,
    app: {
      canvas: {},
      extensionManager: {
        workflow: {
          openWorkflows: [target],
          workflows: [],
          getWorkflowByPath: () => target,
          openWorkflow: async () => {
            active = target; // the pointer moved...
            throw nativeError; // ...and the very next line threw
          },
        },
      },
    },
    activeWorkflowRef: () => active,
    sameWorkflowObject,
    workflowTabId: (workflow) => `wf:${workflow.path}`,
    workflowStableUuid: () => "c2512bcc-6a89-4b9f-a58c-ff48a2eb7e95",
    noteOpenAttempt: (entry) => {
      journal.push(entry);
      return { seq: journal.length };
    },
    coerceMessageText: (value) => String(value),
    getWorkflowTitle: () => "Previous",
    waitForReconnectHandshakeBeforeOpen: async () => {},
    comfyBackendIsDown: () => false,
    postReconnectBindingSettleWindow: () => false,
    nodeDefRefreshInFlight: null,
    flushSourceCanvasBeforeSwitch: async () => {},
    claimActiveWorkflowMove: () => {},
    acquireCanvasInteractionLock: () => ({ token: 1 }),
    releaseCanvasInteractionLock: () => {},
    MOVE_CAUSES: { OPEN_EXECUTOR: "workflow_open" },
  });

  const failure = await panel.method({ path: target.path, rid: "moved-pointer" }).then(
    () => assert.fail("the failure must still reject"),
    (err) => err,
  );

  // The verdict degrades, so the orchestrator says "inspect before retrying" instead of
  // "confirmed not applied".
  assert.equal(journal.at(-1)?.applied, "unknown", "a moved pointer is never a clean negative");
  assert.match(failure.message, /the active workflow IS now "workflows\/target\.json"/);
  assert.match(failure.message, /Re-read the graph/);
  assert.doesNotMatch(failure.message, /the switch did not happen/);
});

test("#1898 production workflow_open accepts a settled readable outline after normalization races", async () => {
  const { target, counters, environment } = productionReadableOpenEnvironment({ readableAfterRetry: true });
  const panel = productionExecutor("workflow_open", environment);

  const result = await panel.method({ path: target.path, rid: "readable-race" });

  assert.equal(result.opened.path, target.path);
  assert.equal(result.workflow_uuid, "c2512bcc-6a89-4b9f-a58c-ff48a2eb7e95");
  assert.deepEqual(
    counters(),
    { loads: 2, outlines: 2, contentProofs: 2 },
    "the production handler retries once, re-probes, and re-verifies graph content",
  );
  assert.equal(panel.guard(), null, "the readable outcome releases the production reload guard");
});

test("#1898 production workflow_open retries a readable graph whose content is still normalizing", async () => {
  const { target, counters, environment } = productionReadableOpenEnvironment({
    readableAfterRetry: false,
    readableButMismatched: true,
    mismatchOnlyFirstLoad: true,
  });
  const panel = productionExecutor("workflow_open", environment);

  const result = await panel.method({ path: target.path, rid: "readable-content-race" });

  assert.equal(result.opened.path, target.path);
  assert.deepEqual(
    counters(),
    { loads: 2, outlines: 2, contentProofs: 2 },
    "a readable first outline still gets one bounded content-normalization retry",
  );
  assert.equal(panel.guard(), null, "the recovered outcome releases the production reload guard");
});

test("#1898 production workflow_open keeps a readable but mismatched graph unknown", async () => {
  const { target, counters, environment } = productionReadableOpenEnvironment({
    readableAfterRetry: false,
    readableButMismatched: true,
  });
  const panel = productionExecutor("workflow_open", environment);

  await assert.rejects(panel.method({ path: target.path, rid: "mismatched-readable-race" }), /content could not be verified/);
  assert.deepEqual(
    counters(),
    { loads: 2, outlines: 2, contentProofs: 2 },
    "a persistent mismatch remains unknown after the one bounded normalization retry",
  );
  assert.equal(panel.guard(), null, "the unknown outcome releases the production reload guard");
});

test("#1639 production workflow_open does not capture a stale previous canvas into a bare target tab", async () => {
  const uuid = "c2512bcc-6a89-4b9f-a58c-ff48a2eb7e95";
  const previous = { path: "workflows/previous.json" };
  const previousState = {
    nodes: [{ id: 1, type: "KSampler", widgets_values: ["previous-value"] }],
    links: [],
    groups: [],
    extra: { comfyui_mcp: { workflow_uuid: uuid } },
  };
  const targetState = {
    nodes: [{ id: 1, type: "KSampler", widgets_values: ["target-value"] }],
    links: [],
    groups: [],
    extra: { comfyui_mcp: { workflow_uuid: uuid } },
  };
  let active = previous;
  let captured = 0;
  let loadedValue;
  const root = {
    _nodes: [{ id: 1, type: "KSampler", widgets_values: ["previous-value"] }],
    extra: { comfyui_mcp: { workflow_uuid: uuid } },
  };
  const target = {
    path: "workflows/target.json",
    filename: "target.json",
    isModified: false,
    changeTracker: {
      activeState: structuredClone(targetState),
      checkState() {
        captured += 1;
        this.activeState = structuredClone(previousState);
      },
    },
  };
  const app = {
    rootGraph: root,
    graph: root,
    canvas: { graph: root },
    loadGraphData: async (state) => {
      loadedValue = state?.nodes?.[0]?.widgets_values?.[0];
      root.extra = state.extra;
      root._nodes = state.nodes.map((node) => ({ ...node }));
    },
    extensionManager: {
      workflow: {
        openWorkflows: [target],
        workflows: [],
        getWorkflowByPath: () => target,
        openWorkflow: async () => {
          active = target;
        },
      },
    },
  };
  const status = { PROVEN: "proven", CONTENT_UNVERIFIED: "content-unverified", UNPROVEN: "unproven" };
  const panel = productionExecutor("workflow_open", {
    backendReconnectEpoch: 4,
    activeWorkflowResyncEpoch: 4,
    postReconnectBindingProofEpoch: 4,
    app,
    activeWorkflowRef: () => active,
    sameWorkflowObject: (a, b) => a === b,
    workflowTabId: (workflow) => `wf:${workflow.path}`,
    WORKFLOW_META_NAMESPACE: "comfyui_mcp",
    WORKFLOW_UUID_FIELD: "workflow_uuid",
    WORKFLOW_PATH_FIELD: "workflow_path",
    OPEN_PROOF_FIELD: "open_proof",
    workflowObjectUuid: () => uuid,
    workflowStableUuid: () => uuid,
    workflowOwnsRootUuidTag: () => false,
    workflowUuidOwner: () => null,
    getWorkflowTitle: () => "Target",
    waitForReconnectHandshakeBeforeOpen: async () => {},
    comfyBackendIsDown: () => false,
    postReconnectBindingSettleWindow: () => false,
    nodeDefRefreshInFlight: null,
    flushSourceCanvasBeforeSwitch: async () => {},
    claimActiveWorkflowMove: () => {},
    acquireCanvasInteractionLock: () => null,
    releaseCanvasInteractionLock: () => {},
    MOVE_CAUSES: { OPEN_EXECUTOR: "workflow_open" },
    settleOpenedWorkflowTarget: async () => ({ target, loaded: false }),
    workflowRecordMatchesSelector: () => true,
    installNodeConfigureIsolation: () => ({ failures: [], restore: () => {} }),
    installGraphConfigureWatch: () => ({ restore: () => {} }),
    loadRestoreCompleted: () => true,
    retryNodeRestores: async () => ({ restored: [], failed: [], recovered: [] }),
    liteGraphGlobal: () => null,
    getGraphCtx: () => ({ graph: root, rootGraph: root }),
    // This is the regression input: a stale root UUID is not proof that the visible
    // canvas belongs to the target, but the old capture gate treated it as enough.
    describeLiveCanvasBinding: () => "bound",
    applySavedNodePresentation: () => {},
    applySavedSubgraphHostWidgets: () => {},
    decideOpenStaleness: () => ({ stale: false, reload: false }),
    describeRepaintSourceBinding: () => "unknown",
    graphRootCarriesOpenProof: () => true,
    graphRootWorkflowUuidMatches: () => true,
    graphRootReproducesStateContent: ({ rootGraph, state }) => ({
      proven: rootGraph?._nodes?.[0]?.widgets_values?.[0] === state?.nodes?.[0]?.widgets_values?.[0],
      presentationOnly: false,
      normalizedOnly: false,
    }),
    describeGraphStateDifference: () => ({ comparable: true, surfaces: ["nodes"], accountedSurfaces: [], nodeDifference: null }),
    openContentDifferenceIsDefinitionsOnly: () => false,
    resolveOpenRebindVerdict: ({ contentMatches }) =>
      contentMatches ? { status: status.PROVEN } : { status: status.CONTENT_UNVERIFIED },
    describeOpenRebindOutcome: () => "content could not be verified",
    OPEN_REBIND_STATUS: status,
    GRAPH_TOOL_EXECUTORS: { graph_outline: () => ({ node_count: 1, outline: "1 KSampler", detail_level: "full" }) },
    settleOpenedWorkflowReadable,
    settleOwnedOpenedWorkflowActive,
    noteOpenAttempt: () => ({ seq: 1 }),
    backendSocketReplyFields: () => ({}),
    activeWorkflowUuidForOpenReply: () => uuid,
    describeOpenActiveBinding: () => ({ active_matches_target: true }),
    canvasFileDivergenceNote: () => null,
    failOpenRebindUnknown: (error) => error,
    coerceMessageText: (value) => String(value),
  });

  const result = await panel.method({ path: "target.json", rid: "bare-stale-canvas" });

  assert.equal(result.opened.path, target.path);
  assert.equal(loadedValue, "target-value", "the production repaint must use the target state, not the previous canvas");
  assert.equal(captured, 0, "a moved active pointer is not proof that the stale visible root belongs to the target");
  assert.equal(panel.guard(), null, "the production open releases its reload guard");
});

test("#1639 production workflow_open remembers switch-away-and-back during an early await", async () => {
  const { target, environment } = productionReadableOpenEnvironment({ readableAfterRetry: true });
  const other = { path: "workflows/other.json" };
  let active = target;
  let captures = 0;
  const subscribers = [];
  const notifyStoreMutation = () => {
    for (const subscriber of [...subscribers]) subscriber();
  };
  const workflowStore = {
    $subscribe: (subscriber) => {
      subscribers.push(subscriber);
      return () => {
        const index = subscribers.indexOf(subscriber);
        if (index >= 0) subscribers.splice(index, 1);
      };
    },
  };
  target.changeTracker = {
    activeState: target.activeState,
    checkState() {
      captures += 1;
    },
  };
  environment.document = workflowPiniaDocument(workflowStore);
  environment.activeWorkflowRef = () => active;
  environment.describeLiveCanvasBinding = () => "bound";
  environment.flushSourceCanvasBeforeSwitch = async () => {};
  environment.waitForReconnectHandshakeBeforeOpen = async () => {
    // This is before the reload guard and native open. The endpoint is restored
    // before the await returns, so only the operation-local epoch can remember it.
    active = other;
    notifyStoreMutation();
    await Promise.resolve();
    active = target;
    notifyStoreMutation();
  };
  environment.app.extensionManager.workflow.openWorkflow = async () => {
    active = target;
  };

  const panel = productionExecutor("workflow_open", environment);
  const result = await panel.method({ path: target.path, rid: "early-switch-away-back" });

  assert.equal(result.opened.path, target.path);
  assert.equal(captures, 0, "an early switch excursion invalidates the endpoint-only proof");
  assert.equal(subscribers.length, 0, "the synchronous pointer watch is cleaned up after the open");
  assert.equal(panel.guard(), null, "the production open releases its reload guard");
  assert.equal(active, target);
});

test("#1639 production workflow_open rejects a one-way external switch during source flush", async () => {
  const { target, environment } = productionReadableOpenEnvironment({ readableAfterRetry: true });
  let active = environment.activeWorkflowRef();
  let captures = 0;
  const subscribers = [];
  const notifyStoreMutation = () => {
    for (const subscriber of [...subscribers]) subscriber();
  };
  const workflowStore = {
    $subscribe: (subscriber) => {
      subscribers.push(subscriber);
      return () => {
        const index = subscribers.indexOf(subscriber);
        if (index >= 0) subscribers.splice(index, 1);
      };
    },
  };
  target.changeTracker = {
    activeState: target.activeState,
    checkState() {
      captures += 1;
    },
  };
  environment.document = workflowPiniaDocument(workflowStore);
  environment.activeWorkflowRef = () => active;
  environment.describeLiveCanvasBinding = () => "bound";
  environment.flushSourceCanvasBeforeSwitch = async () => {
    // The flush runs before the command stakes its native-move claim. This external
    // one-way move must never authorize a later bound capture.
    active = target;
    notifyStoreMutation();
    await Promise.resolve();
  };
  environment.app.extensionManager.workflow.openWorkflow = async () => {
    active = target;
  };

  const panel = productionExecutor("workflow_open", environment);
  const result = await panel.method({ path: target.path, rid: "flush-one-way-switch" });

  assert.equal(result.opened.path, target.path);
  assert.equal(captures, 0, "a pre-native external move cannot authorize bound capture");
  assert.equal(subscribers.length, 0, "the synchronous pointer watch is cleaned up after the open");
  assert.equal(panel.guard(), null, "the production open releases its reload guard");
  assert.equal(active, target);
});

test("#1639 production workflow_open preserves proven-bound capture after a legitimate tab move", async () => {
  const { target, environment } = productionReadableOpenEnvironment({ readableAfterRetry: true });
  const previous = { path: "workflows/previous.json" };
  let active = previous;
  let captures = 0;
  const subscribers = [];
  const workflowStore = {
    $subscribe: (subscriber) => {
      subscribers.push(subscriber);
      return () => {
        const index = subscribers.indexOf(subscriber);
        if (index >= 0) subscribers.splice(index, 1);
      };
    },
  };
  target.changeTracker = {
    activeState: target.activeState,
    checkState() {
      captures += 1;
    },
  };
  environment.document = workflowPiniaDocument(workflowStore);
  environment.activeWorkflowRef = () => active;
  environment.describeLiveCanvasBinding = () => "bound";
  environment.app.extensionManager.workflow.openWorkflow = async () => {
    active = target;
  };

  const panel = productionExecutor("workflow_open", environment);
  const result = await panel.method({ path: target.path, rid: "proven-bound-capture" });

  assert.equal(result.opened.path, target.path);
  assert.equal(captures, 1, "a proven-bound canvas still captures node-written values after a tab move");
  assert.equal(subscribers.length, 0, "the synchronous pointer watch is cleaned up after the open");
  assert.equal(panel.guard(), null, "the production open releases its reload guard");
});

test("#1215 production workflow_open does not capture a still-mounted previous canvas with an uncaptured SOURCE node addition", async () => {
  const sourceUuid = "source-c2512bcc-6a89-4b9f-a58c-ff48a2eb7e95";
  const targetUuid = "target-c2512bcc-6a89-4b9f-a58c-ff48a2eb7e95";
  const previousState = {
    nodes: [{ id: 1, type: "KSampler", widgets_values: ["previous-value"] }],
    links: [],
    groups: [],
    extra: { comfyui_mcp: { workflow_uuid: sourceUuid } },
  };
  const targetState = {
    nodes: [{ id: 1, type: "KSampler", widgets_values: ["target-value"] }],
    links: [],
    groups: [],
    extra: { comfyui_mcp: { workflow_uuid: targetUuid } },
  };
  let active;
  let captured = 0;
  let captureDecisionInput;
  let loadedValue;
  const subscribers = [];
  const workflowStore = {
    $subscribe: (subscriber) => {
      subscribers.push(subscriber);
      return () => {
        const index = subscribers.indexOf(subscriber);
        if (index >= 0) subscribers.splice(index, 1);
      };
    },
  };
  const root = {
    // The outgoing tab has a live, manually-added node that its tracker has not
    // captured yet. The exact #1951 source proof must therefore be false even
    // though this is still visibly the outgoing canvas.
    _nodes: [
      { id: 1, type: "KSampler", widgets_values: ["previous-value"] },
      { id: 566, type: "PreviewImage", widgets_values: [] },
    ],
    extra: { comfyui_mcp: { workflow_uuid: sourceUuid } },
  };
  root.serialize = () => ({
    nodes: root._nodes.map((node) => ({ ...node })),
    links: [],
    groups: [],
    extra: root.extra,
  });
  const previous = {
    path: "workflows/previous.json",
    changeTracker: { activeState: structuredClone(previousState) },
  };
  active = previous;
  const target = {
    path: "workflows/target.json",
    filename: "target.json",
    isModified: false,
    changeTracker: {
      activeState: structuredClone(targetState),
      checkState() {
        captured += 1;
        this.activeState = structuredClone(previousState);
      },
    },
  };
  const app = {
    rootGraph: root,
    graph: root,
    canvas: { graph: root },
    loadGraphData: async (state) => {
      loadedValue = state?.nodes?.[0]?.widgets_values?.[0];
      root.extra = state.extra;
      root._nodes = state.nodes.map((node) => ({ ...node }));
    },
    extensionManager: {
      workflow: {
        openWorkflows: [target],
        workflows: [],
        getWorkflowByPath: () => target,
        openWorkflow: async () => {
          active = target;
        },
      },
    },
  };
  const status = { PROVEN: "proven", CONTENT_UNVERIFIED: "content-unverified", UNPROVEN: "unproven" };
  const panel = productionExecutor("workflow_open", {
    backendReconnectEpoch: 4,
    activeWorkflowResyncEpoch: 4,
    postReconnectBindingProofEpoch: 4,
    app,
    document: workflowPiniaDocument(workflowStore),
    activeWorkflowRef: () => active,
    sameWorkflowObject: (a, b) => a === b,
    workflowTabId: (workflow) => `wf:${workflow.path}`,
    WORKFLOW_META_NAMESPACE: "comfyui_mcp",
    WORKFLOW_UUID_FIELD: "workflow_uuid",
    WORKFLOW_PATH_FIELD: "workflow_path",
    OPEN_PROOF_FIELD: "open_proof",
    workflowObjectUuid: (workflow) => (workflow === previous ? sourceUuid : targetUuid),
    workflowStableUuid: (workflow) => (workflow === previous ? sourceUuid : targetUuid),
    workflowOwnsRootUuidTag: () => false,
    workflowUuidOwner: () => null,
    getWorkflowTitle: () => "Target",
    waitForReconnectHandshakeBeforeOpen: async () => {},
    comfyBackendIsDown: () => false,
    postReconnectBindingSettleWindow: () => false,
    nodeDefRefreshInFlight: null,
    flushSourceCanvasBeforeSwitch: async () => {},
    claimActiveWorkflowMove: () => {},
    acquireCanvasInteractionLock: () => null,
    releaseCanvasInteractionLock: () => {},
    MOVE_CAUSES: { OPEN_EXECUTOR: "workflow_open" },
    settleOpenedWorkflowTarget: async () => ({ target, loaded: false }),
    workflowRecordMatchesSelector: () => true,
    installNodeConfigureIsolation: () => ({ failures: [], restore: () => {} }),
    installGraphConfigureWatch: () => ({ restore: () => {} }),
    loadRestoreCompleted: () => true,
    retryNodeRestores: async () => ({ restored: [], failed: [], recovered: [] }),
    liteGraphGlobal: () => null,
    getGraphCtx: () => ({ graph: root, rootGraph: root }),
    decideLiveCanvasCapture: (input) => {
      captureDecisionInput = input;
      return decideLiveCanvasCapture(input);
    },
    applySavedNodePresentation: () => {},
    applySavedSubgraphHostWidgets: () => {},
    decideOpenStaleness: () => ({ stale: false, reload: false }),
    describeRepaintSourceBinding: () => "unknown",
    graphRootCarriesOpenProof: () => true,
    graphRootWorkflowUuidMatches: ({ rootGraph, activeWorkflowUuid }) =>
      rootGraph?.extra?.comfyui_mcp?.workflow_uuid === activeWorkflowUuid,
    graphRootReproducesStateContent: ({ rootGraph, state }) => ({
      proven:
        rootGraph?._nodes?.length === state?.nodes?.length &&
        rootGraph?._nodes?.[0]?.widgets_values?.[0] === state?.nodes?.[0]?.widgets_values?.[0],
      presentationOnly: false,
      normalizedOnly: false,
    }),
    graphRootStructureExtendsActiveWorkflow,
    describeGraphStateDifference: () => ({ comparable: true, surfaces: ["nodes"], accountedSurfaces: [], nodeDifference: null }),
    openContentDifferenceIsDefinitionsOnly: () => false,
    resolveOpenRebindVerdict: ({ contentMatches }) =>
      contentMatches ? { status: status.PROVEN } : { status: status.CONTENT_UNVERIFIED },
    describeOpenRebindOutcome: () => "content could not be verified",
    OPEN_REBIND_STATUS: status,
    GRAPH_TOOL_EXECUTORS: { graph_outline: () => ({ node_count: 1, outline: "1 KSampler", detail_level: "full" }) },
    settleOpenedWorkflowReadable,
    settleOwnedOpenedWorkflowActive,
    noteOpenAttempt: () => ({ seq: 1 }),
    backendSocketReplyFields: () => ({}),
    activeWorkflowUuidForOpenReply: () => targetUuid,
    describeOpenActiveBinding: () => ({ active_matches_target: true }),
    canvasFileDivergenceNote: () => null,
    failOpenRebindUnknown: (error) => error,
    coerceMessageText: (value) => String(value),
  });

  const result = await panel.method({ path: "target.json", rid: "still-mounted-source" });

  assert.equal(result.opened.path, target.path);
  assert.equal(captureDecisionInput.captureSourceProof, false, "the production TARGET classifier must see SOURCE's root as foreign");
  assert.equal(captureDecisionInput.sourceCanvasStillMounted, true, "the production SOURCE classifier must reach the capture decision");
  assert.equal(captureDecisionInput.sourceCanvasStillMounted && captureDecisionInput.pointerMovedThisOpen, true);
  assert.equal(captured, 0, "a source edit that the tracker missed is not proof the visible root belongs to TARGET");
  assert.equal(loadedValue, "target-value", "the repaint must use TARGET's tracker, not the previous canvas");
  assert.equal(root._nodes[0].widgets_values[0], "target-value");
  assert.equal(root._nodes.some((node) => node.id === 566), false, "the previous tab's added node must not reach TARGET");
  assert.equal(panel.guard(), null, "the production open releases its reload guard");
});

test("#1215 production workflow_open does not treat a TARGET graph containing SOURCE plus an added node as SOURCE", async () => {
  const sourceUuid = "source-9a9b1c2d-6a89-4b9f-a58c-ff48a2eb7e95";
  const targetUuid = "target-9a9b1c2d-6a89-4b9f-a58c-ff48a2eb7e95";
  const sourceState = {
    nodes: [{ id: 1, type: "KSampler", widgets_values: ["previous-value"] }],
    links: [],
    groups: [],
    extra: { comfyui_mcp: { workflow_uuid: sourceUuid } },
  };
  const targetState = {
    nodes: [
      { id: 1, type: "KSampler", widgets_values: ["target-value"] },
      { id: 566, type: "PreviewImage", widgets_values: [] },
    ],
    links: [],
    groups: [],
    extra: { comfyui_mcp: { workflow_uuid: targetUuid } },
  };
  let active;
  let captures = 0;
  let captureDecisionInput;
  let loadedValue;
  const subscribers = [];
  const workflowStore = {
    $subscribe: (subscriber) => {
      subscribers.push(subscriber);
      return () => {
        const index = subscribers.indexOf(subscriber);
        if (index >= 0) subscribers.splice(index, 1);
      };
    },
  };
  const root = {
    // This is a valid TARGET graph: it contains all SOURCE nodes and one additional
    // node, but its target identity must prevent the SOURCE-containment heuristic.
    _nodes: targetState.nodes.map((node) => ({ ...node })),
    extra: targetState.extra,
  };
  root.serialize = () => ({
    nodes: root._nodes.map((node) => ({ ...node })),
    links: [],
    groups: [],
    extra: root.extra,
  });
  const previous = {
    path: "workflows/previous.json",
    changeTracker: { activeState: structuredClone(sourceState) },
  };
  const target = {
    path: "workflows/target-with-addition.json",
    filename: "target-with-addition.json",
    isModified: false,
    changeTracker: {
      activeState: structuredClone(targetState),
      checkState() {
        captures += 1;
        this.activeState = structuredClone(targetState);
      },
    },
  };
  active = previous;
  const app = {
    rootGraph: root,
    graph: root,
    canvas: { graph: root },
    loadGraphData: async (state) => {
      loadedValue = state?.nodes?.[0]?.widgets_values?.[0];
      root.extra = state.extra;
      root._nodes = state.nodes.map((node) => ({ ...node }));
      // A completed TARGET restore can normalize a widget while retaining its
      // valid node set. This must not be called leftover SOURCE state.
      root._nodes[0].widgets_values[0] = "frontend-normalized";
    },
    extensionManager: {
      workflow: {
        openWorkflows: [target],
        workflows: [],
        getWorkflowByPath: () => target,
        openWorkflow: async () => {
          active = target;
        },
      },
    },
  };
  const status = { PROVEN: "proven", CONTENT_UNVERIFIED: "content-unverified", UNPROVEN: "unproven" };
  const panel = productionExecutor("workflow_open", {
    backendReconnectEpoch: 4,
    activeWorkflowResyncEpoch: 4,
    postReconnectBindingProofEpoch: 4,
    app,
    document: workflowPiniaDocument(workflowStore),
    activeWorkflowRef: () => active,
    sameWorkflowObject: (a, b) => a === b,
    workflowTabId: (workflow) => `wf:${workflow.path}`,
    WORKFLOW_META_NAMESPACE: "comfyui_mcp",
    WORKFLOW_UUID_FIELD: "workflow_uuid",
    WORKFLOW_PATH_FIELD: "workflow_path",
    OPEN_PROOF_FIELD: "open_proof",
    workflowObjectUuid: (workflow) => (workflow === previous ? sourceUuid : targetUuid),
    workflowStableUuid: (workflow) => (workflow === previous ? sourceUuid : targetUuid),
    workflowOwnsRootUuidTag: () => false,
    workflowUuidOwner: () => null,
    getWorkflowTitle: () => "Target with addition",
    waitForReconnectHandshakeBeforeOpen: async () => {},
    comfyBackendIsDown: () => false,
    postReconnectBindingSettleWindow: () => false,
    nodeDefRefreshInFlight: null,
    flushSourceCanvasBeforeSwitch: async () => {},
    claimActiveWorkflowMove: () => {},
    acquireCanvasInteractionLock: () => null,
    releaseCanvasInteractionLock: () => {},
    MOVE_CAUSES: { OPEN_EXECUTOR: "workflow_open" },
    settleOpenedWorkflowTarget: async () => ({ target, loaded: false }),
    workflowRecordMatchesSelector: () => true,
    installNodeConfigureIsolation: () => ({ failures: [], restore: () => {} }),
    installGraphConfigureWatch: () => ({ restore: () => {} }),
    loadRestoreCompleted: () => true,
    retryNodeRestores: async () => ({ restored: [], failed: [], recovered: [] }),
    liteGraphGlobal: () => null,
    getGraphCtx: () => ({ graph: root, rootGraph: root }),
    decideLiveCanvasCapture: (input) => {
      captureDecisionInput = input;
      return decideLiveCanvasCapture(input);
    },
    applySavedNodePresentation: () => {},
    applySavedSubgraphHostWidgets: () => {},
    decideOpenStaleness: () => ({ stale: false, reload: false }),
    describeRepaintSourceBinding: () => "unknown",
    graphRootCarriesOpenProof: () => true,
    graphRootWorkflowUuidMatches: ({ rootGraph, activeWorkflowUuid }) =>
      rootGraph?.extra?.comfyui_mcp?.workflow_uuid === activeWorkflowUuid,
    graphRootReproducesStateContent: ({ rootGraph, state }) => {
      const sameShape = rootGraph?._nodes?.length === state?.nodes?.length;
      const sameWidget = rootGraph?._nodes?.[0]?.widgets_values?.[0] === state?.nodes?.[0]?.widgets_values?.[0];
      const exact = sameShape && sameWidget;
      return {
        proven: exact,
        presentationOnly: false,
        normalizedOnly: sameShape && !sameWidget,
        normalizedFields: sameShape && !sameWidget ? ["widgets_values"] : [],
      };
    },
    graphRootStructureExtendsActiveWorkflow,
    describeGraphStateDifference: () => ({ comparable: true, surfaces: ["nodes"], accountedSurfaces: [], nodeDifference: null }),
    openContentDifferenceIsDefinitionsOnly: () => false,
    resolveOpenRebindVerdict: ({ contentMatches }) =>
      contentMatches ? { status: status.PROVEN } : { status: status.CONTENT_UNVERIFIED },
    describeOpenRebindOutcome: () => "content could not be verified",
    OPEN_REBIND_STATUS: status,
    GRAPH_TOOL_EXECUTORS: { graph_outline: () => ({ node_count: 2, outline: "1 KSampler, 566 PreviewImage", detail_level: "full" }) },
    settleOpenedWorkflowReadable,
    settleOwnedOpenedWorkflowActive,
    noteOpenAttempt: () => ({ seq: 1 }),
    backendSocketReplyFields: () => ({}),
    activeWorkflowUuidForOpenReply: () => targetUuid,
    describeOpenActiveBinding: () => ({ active_matches_target: true }),
    canvasFileDivergenceNote: () => null,
    failOpenRebindUnknown: (error) => error,
    coerceMessageText: (value) => String(value),
  });

  const result = await panel.method({ path: target.path, rid: "target-plus-source-addition" });

  assert.equal(result.opened.path, target.path);
  assert.equal(captureDecisionInput.captureSourceProof, true, "the production TARGET classifier must see TARGET's root as bound");
  assert.equal(captureDecisionInput.sourceCanvasStillMounted, false, "the SOURCE proof must not reject a valid TARGET graph");
  assert.equal(captures, 1, "a target-tagged graph must not bypass TARGET checkState on SOURCE containment alone");
  assert.equal(loadedValue, "target-value");
  assert.equal(root._nodes[0].widgets_values[0], "frontend-normalized");
  assert.equal(root._nodes.some((node) => node.id === 566), true, "the valid TARGET addition must survive the open");
  assert.equal(panel.guard(), null, "the production open releases its reload guard");
});

test("#1215 production workflow_open does not capture a SOURCE root carrying the TARGET UUID", async () => {
  const sourceUuid = "source-3b5f6d7e-6a89-4b9f-a58c-ff48a2eb7e95";
  const targetUuid = "target-3b5f6d7e-6a89-4b9f-a58c-ff48a2eb7e95";
  const { target, environment } = productionReadableOpenEnvironment({ readableAfterRetry: true });
  const sourceState = {
    nodes: [{ id: 1, type: "KSampler", widgets_values: ["source-value"] }],
    links: [],
    groups: [],
    last_node_id: 1,
    extra: { comfyui_mcp: { workflow_uuid: sourceUuid } },
  };
  const targetState = {
    nodes: [{ id: 1, type: "KSampler", widgets_values: ["target-value"] }],
    links: [],
    groups: [],
    last_node_id: 1,
    extra: { comfyui_mcp: { workflow_uuid: targetUuid } },
  };
  const source = {
    path: "workflows/source.json",
    changeTracker: { activeState: structuredClone(sourceState) },
  };
  let active = source;
  let captures = 0;
  let captureDecisionInput;
  const subscribers = [];
  target.activeState = structuredClone(targetState);
  target.changeTracker = {
    activeState: structuredClone(targetState),
    checkState() {
      captures += 1;
    },
  };
  const root = environment.app.graph;
  root._nodes = [
    { id: 1, type: "KSampler", widgets_values: ["source-value"] },
    { id: 566, type: "PreviewImage", widgets_values: [] },
  ];
  root.extra = { comfyui_mcp: { workflow_uuid: targetUuid } };
  root.serialize = () => ({
    nodes: root._nodes.map((node) => ({ ...node })),
    links: [],
    groups: [],
    last_node_id: 566,
    extra: root.extra,
  });
  environment.document = workflowPiniaDocument({
    $subscribe: (subscriber) => {
      subscribers.push(subscriber);
      return () => {
        const index = subscribers.indexOf(subscriber);
        if (index >= 0) subscribers.splice(index, 1);
      };
    },
  });
  environment.activeWorkflowRef = () => active;
  environment.workflowObjectUuid = (workflow) => (workflow === source ? sourceUuid : targetUuid);
  environment.workflowStableUuid = (workflow) => (workflow === source ? sourceUuid : targetUuid);
  delete environment.describeLiveCanvasBinding;
  delete environment.graphRootWorkflowUuidMatches;
  environment.app.extensionManager.workflow.openWorkflow = async () => {
    active = target;
  };
  environment.getGraphCtx = () => ({ graph: root, rootGraph: root });
  environment.decideLiveCanvasCapture = (input) => {
    captureDecisionInput = input;
    return decideLiveCanvasCapture(input);
  };
  environment.graphRootReproducesStateContent = ({ rootGraph, state }) => ({
    // The mounted SOURCE has a user edit beyond the source tracker, so the exact
    // source-content proof is intentionally unavailable; identity must still fail closed.
    proven: rootGraph?._nodes?.length === state?.nodes?.length &&
      rootGraph?._nodes?.[0]?.widgets_values?.[0] === state?.nodes?.[0]?.widgets_values?.[0],
    presentationOnly: false,
    normalizedOnly: false,
  });

  const panel = productionExecutor("workflow_open", environment);
  const result = await panel.method({ path: target.path, rid: "target-tagged-source-root" });

  assert.equal(result.opened.path, target.path);
  assert.equal(captureDecisionInput.captureSourceProof, false, "a TARGET tag on SOURCE is not independent capture proof");
  assert.equal(captureDecisionInput.sourceCanvasStillMounted, false, "the stale root must reach the fail-closed gate");
  assert.equal(captures, 0, "the stale SOURCE root must never be serialized into TARGET");
  assert.equal(environment.app.graph._nodes[0].widgets_values[0], "target-value");
  assert.equal(environment.app.graph._nodes.some((node) => node.id === 566), false);
  assert.equal(panel.guard(), null, "the production open releases its reload guard");
});

test("#1215 production workflow_open refuses when the load leaves the previous tab's widgets on the canvas", async () => {
  const uuid = "c2512bcc-6a89-4b9f-a58c-ff48a2eb7e95";
  const previousState = {
    nodes: [{ id: 1, type: "KSampler", widgets_values: ["previous-value"] }],
    links: [],
    groups: [],
    extra: { comfyui_mcp: { workflow_uuid: uuid } },
  };
  const targetState = {
    nodes: [{ id: 1, type: "KSampler", widgets_values: ["target-value"] }],
    links: [],
    groups: [],
    extra: { comfyui_mcp: { workflow_uuid: uuid } },
  };
  let active;
  const subscribers = [];
  const workflowStore = {
    $subscribe: (subscriber) => {
      subscribers.push(subscriber);
      return () => {
        const index = subscribers.indexOf(subscriber);
        if (index >= 0) subscribers.splice(index, 1);
      };
    },
  };
  const root = {
    _nodes: [{ id: 1, type: "KSampler", widgets_values: ["previous-value"] }],
    extra: { comfyui_mcp: { workflow_uuid: uuid } },
  };
  const previous = {
    path: "workflows/previous.json",
    changeTracker: { activeState: structuredClone(previousState) },
  };
  active = previous;
  const target = {
    path: "workflows/target.json",
    filename: "target.json",
    isModified: false,
    changeTracker: { activeState: structuredClone(targetState), checkState() {} },
  };
  const app = {
    rootGraph: root,
    graph: root,
    canvas: { graph: root },
    loadGraphData: async () => {
      // Related-workflow merge: same ids/types, previous widgets survive.
    },
    extensionManager: {
      workflow: {
        openWorkflows: [target],
        workflows: [],
        getWorkflowByPath: () => target,
        openWorkflow: async () => {
          active = target;
        },
      },
    },
  };
  const status = { PROVEN: "proven", CONTENT_UNVERIFIED: "content-unverified", UNPROVEN: "unproven" };
  const panel = productionExecutor("workflow_open", {
    backendReconnectEpoch: 4,
    activeWorkflowResyncEpoch: 4,
    postReconnectBindingProofEpoch: 4,
    app,
    document: workflowPiniaDocument(workflowStore),
    activeWorkflowRef: () => active,
    sameWorkflowObject: (a, b) => a === b,
    workflowTabId: (workflow) => `wf:${workflow.path}`,
    WORKFLOW_META_NAMESPACE: "comfyui_mcp",
    WORKFLOW_UUID_FIELD: "workflow_uuid",
    WORKFLOW_PATH_FIELD: "workflow_path",
    OPEN_PROOF_FIELD: "open_proof",
    workflowObjectUuid: () => uuid,
    workflowStableUuid: () => uuid,
    workflowOwnsRootUuidTag: () => false,
    workflowUuidOwner: () => null,
    getWorkflowTitle: () => "Target",
    waitForReconnectHandshakeBeforeOpen: async () => {},
    comfyBackendIsDown: () => false,
    postReconnectBindingSettleWindow: () => false,
    nodeDefRefreshInFlight: null,
    flushSourceCanvasBeforeSwitch: async () => {},
    claimActiveWorkflowMove: () => {},
    acquireCanvasInteractionLock: () => null,
    releaseCanvasInteractionLock: () => {},
    MOVE_CAUSES: { OPEN_EXECUTOR: "workflow_open" },
    settleOpenedWorkflowTarget: async () => ({ target, loaded: false }),
    workflowRecordMatchesSelector: () => true,
    installNodeConfigureIsolation: () => ({ failures: [], restore: () => {} }),
    installGraphConfigureWatch: () => ({ restore: () => {} }),
    loadRestoreCompleted: () => true,
    retryNodeRestores: async () => ({ restored: [], failed: [], recovered: [] }),
    liteGraphGlobal: () => null,
    getGraphCtx: () => ({ graph: root, rootGraph: root }),
    describeLiveCanvasBinding: () => "bound",
    applySavedNodePresentation: () => {},
    applySavedSubgraphHostWidgets: () => {},
    decideOpenStaleness: () => ({ stale: false, reload: false }),
    describeRepaintSourceBinding: () => "unknown",
    graphRootCarriesOpenProof: () => true,
    graphRootWorkflowUuidMatches: () => true,
    graphRootReproducesStateContent: ({ rootGraph, state }) => {
      const liveValue = rootGraph?._nodes?.[0]?.widgets_values?.[0];
      const requestedValue = state?.nodes?.[0]?.widgets_values?.[0];
      const proven = liveValue === requestedValue;
      return {
        proven,
        presentationOnly: false,
        normalizedOnly: !proven,
        normalizedFields: proven ? [] : ["widgets_values"],
      };
    },
    describeGraphStateDifference: () => ({
      comparable: true,
      surfaces: ["nodes"],
      accountedSurfaces: [],
      nodeDifference: { comparable: true, sameNodeSet: true, fields: ["widgets_values"] },
    }),
    openContentDifferenceIsDefinitionsOnly: () => false,
    resolveOpenRebindVerdict: ({ contentMatches }) =>
      contentMatches ? { status: status.PROVEN } : { status: status.CONTENT_UNVERIFIED },
    describeOpenRebindOutcome: () => "content could not be verified",
    OPEN_REBIND_STATUS: status,
    GRAPH_TOOL_EXECUTORS: { graph_outline: () => null },
    settleOpenedWorkflowReadable,
    settleOwnedOpenedWorkflowActive,
    noteOpenAttempt: () => ({ seq: 1 }),
    backendSocketReplyFields: () => ({}),
    activeWorkflowUuidForOpenReply: () => uuid,
    describeOpenActiveBinding: () => ({ active_matches_target: true }),
    canvasFileDivergenceNote: () => null,
    failOpenRebindUnknown: (error) => error,
    coerceMessageText: (value) => String(value),
  });

  await assert.rejects(
    panel.method({ path: "target.json", rid: "leftover-source-widgets" }),
    /content could not be verified/,
    "normalizedOnly must not publish TARGET's fence over the previous tab's widgets",
  );
  assert.equal(root._nodes[0].widgets_values[0], "previous-value", "the leftover canvas is still SOURCE");
  assert.equal(panel.guard(), null, "the refused open still releases its reload guard");
});

test("#1215 production workflow_open that cannot repaint does not let outline/query serve the previous canvas", async () => {
  const sourceUuid = "krea-118-0000-4000-8000-00000000000a";
  const targetUuid = "remove-bg-0000-4000-8000-00000000000b";
  const previousNodes = Array.from({ length: 118 }, (_, i) => ({ id: i + 1, type: "KSampler" }));
  const root = {
    _nodes: previousNodes.map((node) => ({ ...node })),
    extra: {},
  };
  const previous = {
    path: "workflows/image_krea.json",
    changeTracker: { activeState: { nodes: previousNodes, links: [], groups: [] } },
  };
  const target = {
    path: "workflows/remove_bg_workflow.json",
    filename: "remove_bg_workflow.json",
    isModified: false,
  };
  let active = previous;
  const subscribers = [];
  const workflowStore = {
    $subscribe: (subscriber) => {
      subscribers.push(subscriber);
      return () => {
        const index = subscribers.indexOf(subscriber);
        if (index >= 0) subscribers.splice(index, 1);
      };
    },
  };
  const app = {
    rootGraph: root,
    graph: root,
    canvas: { graph: root },
    loadGraphData: async () => {
      throw new Error("a target with no complete state must not reach loadGraphData");
    },
    extensionManager: {
      workflow: {
        openWorkflows: [previous, target],
        workflows: [],
        getWorkflowByPath: () => target,
        openWorkflow: async () => {
          active = target;
        },
      },
    },
  };
  const panel = productionExecutor("workflow_open", {
    backendReconnectEpoch: 4,
    activeWorkflowResyncEpoch: 4,
    postReconnectBindingProofEpoch: 4,
    app,
    document: workflowPiniaDocument(workflowStore),
    activeWorkflowRef: () => active,
    sameWorkflowObject: (a, b) => a === b,
    workflowTabId: (workflow) => `wf:${workflow.path}`,
    WORKFLOW_META_NAMESPACE: "comfyui_mcp",
    WORKFLOW_UUID_FIELD: "workflow_uuid",
    WORKFLOW_PATH_FIELD: "workflow_path",
    OPEN_PROOF_FIELD: "open_proof",
    workflowObjectUuid: (workflow) => (workflow === previous ? sourceUuid : targetUuid),
    workflowStableUuid: (workflow) => (workflow === previous ? sourceUuid : targetUuid),
    workflowOwnsRootUuidTag: () => false,
    workflowUuidOwner: () => null,
    getWorkflowTitle: () => "remove_bg_workflow",
    waitForReconnectHandshakeBeforeOpen: async () => {},
    comfyBackendIsDown: () => false,
    postReconnectBindingSettleWindow: () => false,
    nodeDefRefreshInFlight: null,
    flushSourceCanvasBeforeSwitch: async () => {},
    claimActiveWorkflowMove: () => {},
    acquireCanvasInteractionLock: () => null,
    releaseCanvasInteractionLock: () => {},
    MOVE_CAUSES: { OPEN_EXECUTOR: "workflow_open" },
    settleOpenedWorkflowTarget: async () => ({ target, loaded: false }),
    workflowRecordMatchesSelector: () => true,
    installNodeConfigureIsolation: () => ({ failures: [], restore: () => {} }),
    installGraphConfigureWatch: () => ({ restore: () => {} }),
    loadRestoreCompleted: () => true,
    retryNodeRestores: async () => ({ restored: [], failed: [], recovered: [] }),
    liteGraphGlobal: () => null,
    getGraphCtx: () => ({ graph: root, rootGraph: root }),
    decideLiveCanvasCapture: decideLiveCanvasCapture,
    applySavedNodePresentation: () => {},
    applySavedSubgraphHostWidgets: () => {},
    decideOpenStaleness: () => ({ stale: false, reload: false }),
    describeRepaintSourceBinding: () => "unknown",
    graphRootCarriesOpenProof: () => false,
    graphRootReproducesStateContent: () => ({ proven: false, presentationOnly: false, normalizedOnly: false }),
    graphRootStructureExtendsActiveWorkflow,
    describeGraphStateDifference: () => ({ comparable: true, surfaces: ["nodes"], accountedSurfaces: [], nodeDifference: null }),
    openContentDifferenceIsDefinitionsOnly: () => false,
    resolveOpenRebindVerdict: () => ({ status: "unproven" }),
    describeOpenRebindOutcome: () => "could not prove rebound",
    OPEN_REBIND_STATUS: { PROVEN: "proven", CONTENT_UNVERIFIED: "content-unverified", UNPROVEN: "unproven" },
    GRAPH_TOOL_EXECUTORS: { graph_outline: () => ({ node_count: 118 }) },
    settleOpenedWorkflowReadable,
    settleOwnedOpenedWorkflowActive,
    noteOpenAttempt: () => ({ seq: 1 }),
    backendSocketReplyFields: () => ({}),
    activeWorkflowUuidForOpenReply: () => targetUuid,
    describeOpenActiveBinding: () => ({ active_matches_target: true }),
    canvasFileDivergenceNote: () => null,
    failOpenRebindUnknown: (error) => error,
    coerceMessageText: (value) => String(value),
  });

  await assert.rejects(
    panel.method({ path: "remove_bg_workflow.json", rid: "safe-repaint-previous-canvas" }),
    /safe repaint/,
    "the open must refuse rather than paint TARGET's fence over SOURCE's canvas",
  );
  assert.equal(active, target, "the pointer has already moved, as in the recurrence");
  assert.equal(root._nodes.length, 118, "the live canvas is still the previous graph");
  assert.equal(panel.guard(), null);

  for (const cmd of ["graph_outline", "graph_query"]) {
    const verdict = resolveGraphBindingVerdict({
      graph: root,
      rootGraph: root,
      activeWorkflow: target,
      activeWorkflowUuid: targetUuid,
      liveNodeCount: root._nodes.length,
      others: [previous],
      switchRepaintUnproven: true,
      ...graphCommandBindingBar(cmd),
      includeBaselineReadGuard: true,
    });
    assert.equal(
      verdict?.reason,
      "root-state-unreadable",
      `${cmd} must refuse after set_workflow_target current — the fence names TARGET, the canvas is still SOURCE`,
    );
  }
});

test("#1639 production workflow_open remembers a switch-away-and-back during an awaited open step", async () => {
  const uuid = "c2512bcc-6a89-4b9f-a58c-ff48a2eb7e95";
  const previous = { path: "workflows/previous.json" };
  const targetState = {
    nodes: [{ id: 1, type: "KSampler", widgets_values: ["target-value"] }],
    links: [],
    groups: [],
    extra: { comfyui_mcp: { workflow_uuid: uuid } },
  };
  const previousState = {
    nodes: [{ id: 1, type: "KSampler", widgets_values: ["previous-value"] }],
    links: [],
    groups: [],
    extra: { comfyui_mcp: { workflow_uuid: uuid } },
  };
  let captures = 0;
  const target = {
    path: "workflows/target.json",
    filename: "target.json",
    isModified: false,
    changeTracker: {
      activeState: structuredClone(targetState),
      checkState() {
        captures += 1;
        this.activeState = structuredClone(previousState);
      },
    },
  };
  let active = target;
  let loadedValue;
  const subscribers = [];
  const notifyStoreMutation = () => {
    for (const subscriber of [...subscribers]) subscriber();
  };
  const workflowPiniaStore = {
    $subscribe: (subscriber) => {
      subscribers.push(subscriber);
      return () => {
        const index = subscribers.indexOf(subscriber);
        if (index >= 0) subscribers.splice(index, 1);
      };
    },
  };
  const document = {
    getElementById: () => ({
      __vue_app__: { config: { globalProperties: { $pinia: { _s: new Map([["workflow", workflowPiniaStore]]) } } } },
    }),
    querySelector: () => null,
  };
  const root = {
    _nodes: [{ id: 1, type: "KSampler", widgets_values: ["previous-value"] }],
    extra: { comfyui_mcp: { workflow_uuid: uuid } },
  };
  const app = {
    rootGraph: root,
    graph: root,
    canvas: { graph: root },
    loadGraphData: async (state) => {
      loadedValue = state?.nodes?.[0]?.widgets_values?.[0];
      root.extra = state.extra;
      root._nodes = state.nodes.map((node) => ({ ...node }));
    },
    extensionManager: {
      workflow: {
        openWorkflows: [target],
        workflows: [],
        getWorkflowByPath: () => target,
        openWorkflow: async () => {
          notifyStoreMutation();
        },
      },
    },
  };
  const status = { PROVEN: "proven", CONTENT_UNVERIFIED: "content-unverified", UNPROVEN: "unproven" };
  const panel = productionExecutor("workflow_open", {
    backendReconnectEpoch: 4,
    activeWorkflowResyncEpoch: 4,
    postReconnectBindingProofEpoch: 4,
    app,
    document,
    activeWorkflowRef: () => active,
    sameWorkflowObject: (a, b) => a === b,
    workflowTabId: (workflow) => `wf:${workflow.path}`,
    WORKFLOW_META_NAMESPACE: "comfyui_mcp",
    WORKFLOW_UUID_FIELD: "workflow_uuid",
    WORKFLOW_PATH_FIELD: "workflow_path",
    OPEN_PROOF_FIELD: "open_proof",
    workflowObjectUuid: () => uuid,
    workflowStableUuid: () => uuid,
    workflowOwnsRootUuidTag: () => false,
    workflowUuidOwner: () => null,
    getWorkflowTitle: () => "Target",
    waitForReconnectHandshakeBeforeOpen: async () => {},
    comfyBackendIsDown: () => false,
    postReconnectBindingSettleWindow: () => false,
    nodeDefRefreshInFlight: null,
    flushSourceCanvasBeforeSwitch: async () => {},
    claimActiveWorkflowMove: () => {},
    acquireCanvasInteractionLock: () => null,
    releaseCanvasInteractionLock: () => {},
    MOVE_CAUSES: { OPEN_EXECUTOR: "workflow_open" },
    settleOpenedWorkflowTarget: async () => {
      // The target was active at the operation's start, so the endpoint comparison
      // remains equal. The epoch must still remember this complete excursion.
      active = previous;
      notifyStoreMutation();
      active = target;
      notifyStoreMutation();
      await Promise.resolve();
      return { target, loaded: false };
    },
    workflowRecordMatchesSelector: () => true,
    installNodeConfigureIsolation: () => ({ failures: [], restore: () => {} }),
    installGraphConfigureWatch: () => ({ restore: () => {} }),
    loadRestoreCompleted: () => true,
    retryNodeRestores: async () => ({ restored: [], failed: [], recovered: [] }),
    liteGraphGlobal: () => null,
    getGraphCtx: () => ({ graph: root, rootGraph: root }),
    describeLiveCanvasBinding: () => "bound",
    applySavedNodePresentation: () => {},
    applySavedSubgraphHostWidgets: () => {},
    decideOpenStaleness: () => ({ stale: false, reload: false }),
    describeRepaintSourceBinding: () => "unknown",
    graphRootCarriesOpenProof: () => true,
    graphRootWorkflowUuidMatches: () => true,
    graphRootReproducesStateContent: ({ rootGraph, state }) => ({
      proven: rootGraph?._nodes?.[0]?.widgets_values?.[0] === state?.nodes?.[0]?.widgets_values?.[0],
      presentationOnly: false,
      normalizedOnly: false,
    }),
    describeGraphStateDifference: () => ({ comparable: true, surfaces: ["nodes"], accountedSurfaces: [], nodeDifference: null }),
    openContentDifferenceIsDefinitionsOnly: () => false,
    resolveOpenRebindVerdict: ({ contentMatches }) =>
      contentMatches ? { status: status.PROVEN } : { status: status.CONTENT_UNVERIFIED },
    describeOpenRebindOutcome: () => "content could not be verified",
    OPEN_REBIND_STATUS: status,
    GRAPH_TOOL_EXECUTORS: { graph_outline: () => ({ node_count: 1, outline: "1 KSampler", detail_level: "full" }) },
    settleOpenedWorkflowReadable,
    settleOwnedOpenedWorkflowActive,
    noteOpenAttempt: () => ({ seq: 1 }),
    backendSocketReplyFields: () => ({}),
    activeWorkflowUuidForOpenReply: () => uuid,
    describeOpenActiveBinding: () => ({ active_matches_target: true }),
    canvasFileDivergenceNote: () => null,
    failOpenRebindUnknown: (error) => error,
    coerceMessageText: (value) => String(value),
  });

  const result = await panel.method({ path: "target.json", rid: "switch-away-back" });

  assert.equal(result.opened.path, target.path);
  assert.equal(loadedValue, "target-value", "the repaint still uses the target state");
  assert.equal(captures, 0, "an intervening switch invalidates the endpoint-only capture proof");
  assert.equal(panel.guard(), null, "the production open releases its reload guard");
});

test("#887 production workflow_new unknown result retires proof before returning", async () => {
  const root = {
    _nodes: [],
    extra: {},
    serialize: () => ({ nodes: [], links: [], groups: [], last_node_id: 0 }),
  };
  const workflow = {
    isPersisted: false,
    isModified: false,
    changeTracker: { activeState: { nodes: [] } },
  };
  const journal = [];
  let stamps = 0;
  const panel = productionExecutor("workflow_new", {
    backendReconnectEpoch: 4,
    activeWorkflowResyncEpoch: 4,
    postReconnectBindingProofEpoch: 4,
    app: {
      rootGraph: root,
      graph: root,
      extensionManager: { command: { execute: async () => {} } },
    },
    activeWorkflowRef: () => workflow,
    workflowTabId: () => "tmp:new-tab",
    workflowStableUuid: () => "c2512bcc-6a89-4b9f-a58c-ff48a2eb7e95",
    noteOpenAttempt: (entry) => {
      journal.push(entry);
      return { seq: journal.length };
    },
    coerceMessageText: (value) => String(value),
    getWorkflowTitle: () => "Unsaved Workflow",
    graphRootProvenEmpty: () => true,
    activeWorkflowProvenEmpty: () => false,
    stampGraphRootWorkflowUuid: () => {
      stamps += 1;
    },
    isCanonicalWorkflowInstanceUuid: (value) => typeof value === "string" && value.length === 36,
  });

  const result = await panel.method({ rid: "unknown-new" });
  assert.equal(result.created, "unknown");
  assert.equal(result.empty, "unknown");
  assert.deepEqual(panel.proofs(), {
    active: 3,
    post: 3,
  });
  assert.equal(stamps, 0, "an unproven blank state must not stamp the root");
  assert.equal(panel.guard(), null, "unknown workflow_new must release the production reload guard");
  assert.equal(journal.at(-1)?.applied, true, "the tab creation receipt remains factual");
});

test("#887 failed open proof gates the immediate list, pin, and current-mode mutation", () => {
  const reconnectEpoch = 4;
  const reconnectedAt = 100;
  const now = 150;
  const invalidEpoch = reconnectEpoch - 1;
  const active = { path: "workflows/previous.json" };
  const target = { path: "workflows/target.json" };

  // This is the post-failure state written by workflow_open before it reports unknown.
  const activeConfirmed = !activeWorkflowPossiblyStale({
    reconnectEpoch,
    resyncEpoch: invalidEpoch,
    reconnectedAt,
    now,
  });
  const bindingSettleWindow =
    activeWorkflowPossiblyStale({
      reconnectEpoch,
      resyncEpoch: invalidEpoch,
      reconnectedAt,
      now,
    }) &&
    invalidEpoch < reconnectEpoch;
  const mutationRefusal = graphMutationReconnectGate({
    cmd: "graph_set_widget",
    bindingSettleWindow,
  });

  assert.equal(activeConfirmed, false, "immediate workflow_list cannot confirm stale active proof");
  assert.equal(classifyPinnedTarget(target.path, [active.path]), "mismatch");
  assert.equal(mutationRefusal?.code, "post-reconnect-settling");
  assert.match(
    SRC.slice(
      SRC.indexOf("const activeSettle = await settleOwnedOpenedWorkflowActive({"),
      SRC.indexOf("const liveActiveAtReply = (() => {"),
    ),
    /invalidateWorkflowBindingProof\(openGeneration\)/,
    "workflow_open retires both proof epochs through the shared generation fence",
  );
  assert.match(
    SRC,
    /function invalidateWorkflowBindingProof\(generation\) \{[\s\S]*const invalidEpoch = backendReconnectEpoch - 1[\s\S]*postReconnectBindingProofEpoch = invalidEpoch;/,
    "the shared failure helper invalidates both proof epochs only for the current generation",
  );
});

test("#887 workflow_open wires the settle probe before releasing its guards", () => {
  const openAt = SRC.indexOf("async workflow_open({ path, rid }) {");
  const probeAt = SRC.indexOf("const activeSettle = await settleOwnedOpenedWorkflowActive({", openAt);
  const repaintAt = SRC.indexOf("await app.loadGraphData(repaintState, true, true, target);", openAt);
  const releaseAt = SRC.indexOf("releaseWorkflowReloadGuard(reloadGuardToken);", probeAt);
  const failAt = SRC.indexOf("throw failOpenRebindUnknown(rebindFailed);", probeAt);
  const replyObservationAt = SRC.indexOf("const liveActiveAtReply = (() => {", openAt);

  assert.ok(openAt >= 0, "workflow_open production executor is present");
  assert.ok(repaintAt >= 0 && repaintAt < probeAt, "the probe follows the production repaint");
  assert.ok(probeAt > repaintAt, "workflow_open performs the active probe after its load/proof work");
  assert.ok(releaseAt > probeAt, "the probe runs before the reload guard is released");
  assert.ok(failAt > releaseAt, "the unstable result is surfaced after cleanup, not swallowed");
  assert.ok(replyObservationAt > releaseAt, "the success reply is composed only after the settle gate");
  assert.match(
    SRC.slice(probeAt, releaseAt),
    /beginStep: \(\) => beginWorkflowReloadStep\(reloadGuardToken\)[\s\S]*ownsStep: \(\) => ownsWorkflowReloadGuard\(reloadGuardToken\)/,
    "the production probe supplies ownership callbacks",
  );
  assert.match(
    SRC.slice(probeAt, releaseAt),
    /if \(openFailed \|\| rebindFailed\) \{[\s\S]*invalidateWorkflowBindingProof\(openGeneration\)/,
    "a failed or unknown open retires proof through the shared generation fence",
  );
  assert.match(
    SRC.slice(probeAt, releaseAt),
    /rebindFailed = new Error\([\s\S]*active canvas/,
    "an unstable result follows the fail-closed rebind path",
  );
});

test("#1911 production workflow_open without $subscribe captures already-current and discloses", async () => {
  const { target, environment } = productionReadableOpenEnvironment({ readableAfterRetry: true });
  let captures = 0;
  target.changeTracker = {
    activeState: target.activeState,
    checkState() {
      captures += 1;
    },
  };
  environment.activeWorkflowRef = () => target;
  environment.app.extensionManager.workflow.openWorkflow = async () => {};
  environment.describeLiveCanvasBinding = () => "bound";

  const panel = productionExecutor("workflow_open", environment);
  const result = await panel.method({ path: target.path, rid: "no-subscribe-already-current" });

  assert.equal(result.opened.path, target.path);
  assert.equal(
    captures,
    1,
    "already-current without a watcher still captures via the pre-watch proof — silent skip is the bug",
  );
  assert.equal(result.pointer_watch_unavailable, POINTER_WATCH_UNAVAILABLE_NOTICE);
  assert.equal(panel.guard(), null);
});

test("#1215 production workflow_open captures an already-current untagged canvas", async () => {
  const { target, environment } = productionReadableOpenEnvironment({ readableAfterRetry: true });
  let captures = 0;
  let captureDecisionInput;
  const subscribers = [];
  target.changeTracker = {
    activeState: target.activeState,
    checkState() {
      captures += 1;
    },
  };
  environment.activeWorkflowRef = () => target;
  environment.document = workflowPiniaDocument({
    $subscribe: (subscriber) => {
      subscribers.push(subscriber);
      return () => {
        const index = subscribers.indexOf(subscriber);
        if (index >= 0) subscribers.splice(index, 1);
      };
    },
  });
  environment.decideLiveCanvasCapture = (input) => {
    captureDecisionInput = input;
    return decideLiveCanvasCapture(input);
  };
  // Use the shipped classifier with an untagged root. The fixture's default
  // matcher is bound-oriented for the older lifecycle cases; the production
  // graph-binding matcher correctly answers false for this root, yielding unknown.
  environment.graphRootWorkflowUuidMatches = graphRootWorkflowUuidMatches;
  environment.graphRootWorkflowUuidMismatches = graphRootWorkflowUuidMismatches;
  delete environment.describeLiveCanvasBinding;
  environment.app.extensionManager.workflow.openWorkflow = async () => {};

  const panel = productionExecutor("workflow_open", environment);
  const result = await panel.method({ path: target.path, rid: "already-current-untagged" });

  assert.equal(result.opened.path, target.path);
  assert.equal(captureDecisionInput.pointerMovedThisOpen, false);
  assert.equal(captureDecisionInput.pointerProof, true, "the active pointer watch proves the target stayed current");
  assert.equal(
    captureDecisionInput.captureSourceProof,
    true,
    "an untagged but already-current canvas remains eligible for live capture",
  );
  assert.equal(captures, 1, "unknown binding must not revert node-written values to activeState");
  assert.equal(subscribers.length, 0, "the production pointer watch is cleaned up after the open");
  assert.equal(result.pointer_watch_unavailable, undefined);
  assert.equal(panel.guard(), null);
});

test("#1215 production workflow_open discloses an unknown stale canvas when the pointer watch is unavailable", async () => {
  const { target, environment } = productionReadableOpenEnvironment({ readableAfterRetry: true });
  const staleValue = "stale-untagged-canvas";
  let captures = 0;
  let captureDecisionInput;
  environment.app.graph._nodes = [{ id: 1, type: "KSampler", widgets_values: [staleValue] }];
  target.changeTracker = {
    activeState: target.activeState,
    checkState() {
      captures += 1;
      const capturedState = {
        ...structuredClone(this.activeState),
        nodes: [{ ...this.activeState.nodes[0], widgets_values: [staleValue] }],
      };
      this.activeState = capturedState;
      target.activeState = structuredClone(capturedState);
    },
  };
  environment.activeWorkflowRef = () => target;
  // No document or service subscription is supplied, so production cannot install
  // its synchronous pointer watch. Use the shipped classifier against the untagged
  // stale root; it must remain unknown rather than being treated as current by drift.
  environment.graphRootWorkflowUuidMatches = graphRootWorkflowUuidMatches;
  environment.graphRootWorkflowUuidMismatches = graphRootWorkflowUuidMismatches;
  environment.graphRootReproducesStateContent = ({ rootGraph, state }) => ({
    proven: rootGraph?._nodes?.[0]?.widgets_values?.[0] === state?.nodes?.[0]?.widgets_values?.[0],
    presentationOnly: false,
    normalizedOnly: false,
  });
  delete environment.describeLiveCanvasBinding;
  environment.app.extensionManager.workflow.openWorkflow = async () => {};
  environment.decideLiveCanvasCapture = (input) => {
    captureDecisionInput = input;
    return decideLiveCanvasCapture(input);
  };

  const panel = productionExecutor("workflow_open", environment);
  const result = await panel.method({ path: target.path, rid: "unknown-stale-no-watch" });

  assert.equal(result.opened.path, target.path);
  assert.equal(captureDecisionInput.pointerMovedThisOpen, false);
  assert.equal(captureDecisionInput.pointerProof, false, "no watcher must not become pointer proof");
  assert.equal(captureDecisionInput.captureSourceProof, false, "unknown binding needs positive proof");
  assert.equal(captures, 0, "an unknown stale canvas must never be serialized into the target");
  assert.equal(result.pointer_watch_unavailable, POINTER_WATCH_UNAVAILABLE_NOTICE);
  assert.equal(environment.app.graph._nodes[0].widgets_values[0], "target-value");
  assert.equal(panel.guard(), null);
});

test("#1911 production workflow_open without $subscribe skips switch capture, still flushes SOURCE, and discloses", async () => {
  const { target, environment } = productionReadableOpenEnvironment({ readableAfterRetry: true });
  let captures = 0;
  let flushed = 0;
  target.changeTracker = {
    activeState: target.activeState,
    checkState() {
      captures += 1;
      throw new Error("switch capture without a watcher would be the #1215 poison");
    },
  };
  environment.flushSourceCanvasBeforeSwitch = async () => {
    flushed += 1;
  };
  environment.describeLiveCanvasBinding = () => "bound";

  const panel = productionExecutor("workflow_open", environment);
  const result = await panel.method({ path: target.path, rid: "no-subscribe-switch" });

  assert.equal(result.opened.path, target.path);
  assert.equal(
    flushed,
    1,
    "#1295 SOURCE flush must still run when the watcher cannot be installed",
  );
  assert.equal(
    captures,
    0,
    "a tab switch without a pointer watch must not capture TARGET from SOURCE's canvas",
  );
  assert.equal(result.pointer_watch_unavailable, POINTER_WATCH_UNAVAILABLE_NOTICE);
  assert.equal(panel.guard(), null);
});

test("#1911 production workflow_open uses the workflow service as $subscribe fallback", async () => {
  const { target, environment } = productionReadableOpenEnvironment({ readableAfterRetry: true });
  const previous = { path: "workflows/previous.json" };
  let active = previous;
  let captures = 0;
  const subscribers = [];
  target.changeTracker = {
    activeState: target.activeState,
    checkState() {
      captures += 1;
    },
  };
  environment.activeWorkflowRef = () => active;
  environment.describeLiveCanvasBinding = () => "bound";
  environment.app.extensionManager.workflow.$subscribe = (subscriber) => {
    subscribers.push(subscriber);
    return () => {
      const index = subscribers.indexOf(subscriber);
      if (index >= 0) subscribers.splice(index, 1);
    };
  };
  environment.app.extensionManager.workflow.openWorkflow = async () => {
    active = target;
  };

  const panel = productionExecutor("workflow_open", environment);
  const result = await panel.method({ path: target.path, rid: "service-subscribe-fallback" });

  assert.equal(result.opened.path, target.path);
  assert.equal(
    captures,
    1,
    "the workflow service $subscribe is a proven watch when Pinia lookup misses",
  );
  assert.equal(result.pointer_watch_unavailable, undefined);
  assert.equal(subscribers.length, 0, "the fallback watch is cleaned up after the open");
  assert.equal(panel.guard(), null);
});
