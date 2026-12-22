// #1716 — the explicit safe widget deferral path.
//
// The helper tests prove the queue semantics. The production-path tests below
// also extract and execute the shipped `defer_until_idle` branch from
// GRAPH_TOOL_EXECUTORS.graph_set_widget, so a helper that is never wired into
// the real command cannot make this suite green.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  createDeferredWidgetEditQueue,
  deferredWidgetQueueCounts,
  isSafeDeferredWidgetValue,
  sameDeferredWidgetValue,
} from "../../web/js/lib/deferred-widget-edit.js";
import { resolvePromotedInnerTarget } from "../../web/js/lib/widget-write.js";
import { resolveWidgetAddress, WidgetAddressError } from "../../web/js/lib/widget-occurrence.js";
import { nodeInstanceIdentity } from "../../web/js/lib/node-identity.js";

const panelSource = readFileSync(new URL("../../web/js/comfyui-mcp-panel.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const scopedBatchSeedSource = readFileSync(
  new URL("../../web/js/lib/scoped-batch-seed.js", import.meta.url),
  "utf8",
).replace(/\r\n/g, "\n");

test("#1716 queue status requires both running and pending lists", () => {
  assert.deepEqual(deferredWidgetQueueCounts({ queue_running: [1], queue_pending: [2, 3] }), {
    running: 1,
    pending: 2,
  });
  assert.equal(deferredWidgetQueueCounts({ queue_running: [], queue_pending: [] }).running, 0);
  assert.equal(deferredWidgetQueueCounts({ queue_running: [] }), null);
});

test("#1716 helper waits for a fully idle queue, then applies in order", async () => {
  let now = 100;
  const timers = [];
  let queue = { queue_running: ["p1"], queue_pending: [] };
  const applied = [];
  const settled = [];
  const edits = createDeferredWidgetEditQueue({
    readQueue: async () => queue,
    now: () => now,
    setTimer: (fn) => {
      timers.push(fn);
      return timers.length;
    },
    clearTimer: () => {},
    onSettled: (outcome) => settled.push(outcome),
  });

  const first = edits.enqueue({
    node_id: 3,
    widget: "text",
    expected_value: "old",
    value: "new",
    readCurrent: () => ({ ok: true, value: "old" }),
    apply: async () => {
      applied.push("first");
      return { value: "new" };
    },
  });
  const second = edits.enqueue({
    node_id: 3,
    widget: "text",
    expected_value: "old",
    value: "later",
    readCurrent: () => ({ ok: true, value: "old" }),
    apply: async () => {
      applied.push("second");
      return { value: "later" };
    },
  });
  assert.equal(edits.pending(), 2);
  assert.equal(timers.length, 1, "the queue uses one shared poll timer");

  timers.shift()();
  await Promise.resolve();
  assert.deepEqual(applied, [], "a running render keeps both edits parked");
  assert.equal(edits.pending(), 2);

  queue = { queue_running: [], queue_pending: [] };
  timers.shift()();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(applied, ["first", "second"]);
  assert.equal(edits.pending(), 0);
  assert.deepEqual(settled.map((row) => [row.receipt, row.status]), [
    [first.receipt, "applied"],
    [second.receipt, "applied"],
  ]);
  edits.close();
});

test("#1716 helper refuses a changed expected value without calling apply", async () => {
  const timers = [];
  let applied = 0;
  let outcome;
  const edits = createDeferredWidgetEditQueue({
    readQueue: async () => ({ queue_running: [], queue_pending: [] }),
    setTimer: (fn) => {
      timers.push(fn);
      return timers.length;
    },
    clearTimer: () => {},
    onSettled: (row) => {
      outcome = row;
    },
  });
  edits.enqueue({
    node_id: 3,
    widget: "text",
    expected_value: "old",
    value: "new",
    readCurrent: () => ({ ok: true, value: "user changed" }),
    apply: async () => {
      applied += 1;
    },
  });
  timers.shift()();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(applied, 0);
  assert.equal(outcome.status, "refused");
  assert.match(outcome.error, /changed while the edit was deferred/);
  edits.close();
});

test("#1716 overlapping drains apply each parked edit at most once", async () => {
  const timers = [];
  const applied = [];
  let releaseApply;
  const applyGate = new Promise((resolve) => {
    releaseApply = resolve;
  });
  const edits = createDeferredWidgetEditQueue({
    readQueue: async () => ({ queue_running: [], queue_pending: [] }),
    setTimer: (fn) => {
      timers.push(fn);
      return fn;
    },
    clearTimer: () => {},
  });

  for (const label of ["first", "second"]) {
    edits.enqueue({
      node_id: 3,
      widget: label,
      expected_value: "old",
      value: "new",
      readCurrent: async () => ({ ok: true, value: "old" }),
      apply: async () => {
        applied.push(label);
        await applyGate;
      },
    });
  }

  const timer = timers.shift();
  timer();
  timer();
  await new Promise((resolve) => setImmediate(resolve));
  releaseApply();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(applied, ["first", "second"]);
  assert.equal(edits.pending(), 0);
  edits.close();
});

function buildProductionDeferredSafety() {
  const safetyStart = panelSource.indexOf("function deferredWidgetSafetyReason(");
  const safetyEnd = panelSource.indexOf("\n\nconst GRAPH_TOOL_EXECUTORS", safetyStart);
  assert.ok(safetyStart >= 0 && safetyEnd > safetyStart, "shipped safety classifier not found");
  const safety = new Function(
    "isSafeDeferredWidgetValue",
    "sameDeferredWidgetValue",
    "resolvePromotedInnerTarget",
    "classifyMiniMaxH3DirectorWrite",
    "classifyLtxTimelineWrite",
    "classifyPromptRelayTimelineWrite",
    "classifyRgthreeFastGroupsWrite",
    "classifyIdeogram4PromptBuilderWrite",
    "classifyMiniMaxH3PromptBuilderWrite",
    `${panelSource.slice(safetyStart, safetyEnd)}\nreturn deferredWidgetSafetyReason;`,
  )(
    isSafeDeferredWidgetValue,
    sameDeferredWidgetValue,
    resolvePromotedInnerTarget,
    () => null,
    () => null,
    () => null,
    () => null,
    () => null,
    () => null,
  );

  const handlerStart = panelSource.indexOf("  async graph_set_widget({", safetyEnd);
  const branchEnd = panelSource.indexOf("    const enforceDeferredExpected", handlerStart);
  assert.ok(handlerStart >= 0 && branchEnd > handlerStart, "shipped graph_set_widget branch not found");
  const branch = `${panelSource.slice(handlerStart, branchEnd)}\n    throw new Error("fallthrough");\n  }`;
  return { safety, branch };
}

function runProductionDeferredBranch({
  node,
  queuePayload,
  expected = "old",
  value = "new",
  expectedNodeIdentity,
  widget = "text",
}) {
  const { safety, branch } = buildProductionDeferredSafety();
  let currentQueuePayload = queuePayload;
  let liveNode = node;
  const timers = [];
  const applyCalls = [];
  const graph = {
    _nodes: [node],
    getNodeById: (id) => (id === node.id ? liveNode : null),
  };
  const deferredQueue = createDeferredWidgetEditQueue({
    readQueue: async () => currentQueuePayload,
    setTimer: (fn) => {
      timers.push(fn);
      return fn;
    },
    clearTimer: () => {},
  });
  const executor = new Function(
    "SET_WIDGET_COMMAND_BUDGET_MS",
    "makeCommandBudget",
    "monotonicNow",
    "getGraphCtx",
    "resolveNode",
    // #2143 — the REAL address resolver, not a stub: the shipped branch rewrites `widget`
    // through it before any deferral check runs, so a stub here would hide a regression in
    // the one line that decides which row a deferred edit is even about.
    "resolveWidgetAddress",
    "WidgetAddressError",
    "classifyMiniMaxH3DirectorWrite",
    "miniMaxH3DirectorPromptRefusal",
    "deferredWidgetSafetyReason",
    "deferredWidgetQueueCounts",
    "readQueueForDeferredWidgetEdit",
    "getDeferredWidgetEditQueue",
    "sameDeferredWidgetValue",
    "GRAPH_TOOL_EXECUTORS",
    `const executors = { ${branch} }; return executors.graph_set_widget;`,
  )(
    30_000,
    () => ({ bounded: (fn) => fn, remaining: () => 30_000 }),
    () => 0,
    () => ({ app: {}, graph, rootGraph: graph, LG: {} }),
    (g, id) => g.getNodeById(id),
    resolveWidgetAddress,
    WidgetAddressError,
    () => null,
    () => "refused",
    safety,
    deferredWidgetQueueCounts,
    async () => queuePayload,
    () => deferredQueue,
    sameDeferredWidgetValue,
    {
      graph_set_widget: async (args) => {
        applyCalls.push(args);
        liveNode.widgets[0].value = value;
        return { applied: true };
      },
    },
  );
  return {
    executor,
    deferredQueue,
    timers,
    applyCalls,
    setQueue: (next) => {
      currentQueuePayload = next;
    },
    replaceNode: (replacement) => {
      liveNode = replacement;
    },
    call: () => {
      const args = {
        node_id: node.id,
        widget,
        value,
        expected_value: expected,
        defer_until_idle: true,
      };
      if (expectedNodeIdentity !== undefined) args.expected_node_identity = expectedNodeIdentity;
      return executor(args);
    },
  };
}

test("#2143 production graph_set_widget refuses to DEFER an occurrence-addressed write", async () => {
  // Two rows sharing one name — an rgthree Fast Groups node. The deferred replay re-resolves
  // the widget by NAME (`liveNode.widgets.find(w => w.name === widget)`), and the node's rows
  // can change while the queue drains, so an ordinal resolved now would pin a different row
  // then. Refusing costs the caller one direct write; replaying would toggle a group nobody
  // chose.
  const node = {
    id: 59,
    type: "Fast Groups Bypasser (rgthree)",
    widgets: [
      { name: "RGTHREE_TOGGLE_AND_NAV", label: "group one", value: "old" },
      { name: "RGTHREE_TOGGLE_AND_NAV", label: "group two", value: "old" },
    ],
  };
  const run = runProductionDeferredBranch({
    node,
    widget: "RGTHREE_TOGGLE_AND_NAV[1]",
    queuePayload: { queue_running: ["render-1"], queue_pending: [] },
  });
  await assert.rejects(run.call(), /cannot defer an occurrence-addressed write/);
  assert.equal(run.deferredQueue.pending(), 0, "nothing was parked");
  assert.equal(node.widgets[1].value, "old", "nothing was written");
});

test("#2143 production graph_set_widget still defers a BARE duplicated name, unchanged", async () => {
  // Only an EXPLICIT occurrence address is refused. A bare name defers exactly as it always
  // did — onto the first row — so this change cannot have narrowed the deferral path.
  const node = {
    id: 59,
    type: "Fast Groups Bypasser (rgthree)",
    widgets: [
      { name: "text", label: "group one", value: "old" },
      { name: "text", label: "group two", value: "old" },
    ],
  };
  const run = runProductionDeferredBranch({
    node,
    queuePayload: { queue_running: ["render-1"], queue_pending: [] },
  });
  const result = await run.call();
  assert.equal(result.deferred, true);
  assert.equal(run.deferredQueue.pending(), 1);
});

test("#1716 production graph_set_widget parks a safe scalar edit while render is running", async () => {
  const node = { id: 7, type: "KSampler", widgets: [{ name: "text", value: "old" }] };
  const run = runProductionDeferredBranch({
    node,
    queuePayload: { queue_running: ["render-1"], queue_pending: [] },
  });
  const result = await run.call();
  assert.equal(result.deferred, true);
  assert.equal(result.status, "waiting_for_queue_idle");
  assert.equal(run.deferredQueue.pending(), 1);
  assert.equal(node.widgets[0].value, "old", "parking the edit must not mutate the live graph");
  run.deferredQueue.close();
});

test("#1716 production graph_set_widget replays the parked edit after the queue drains", async () => {
  const node = { id: 7, type: "KSampler", widgets: [{ name: "text", value: "old" }] };
  const expectedNodeIdentity = nodeInstanceIdentity(node);
  const run = runProductionDeferredBranch({
    node,
    queuePayload: { queue_running: ["render-1"], queue_pending: [] },
    expectedNodeIdentity,
  });
  const parked = await run.call();
  assert.equal(parked.deferred, true);
  assert.equal(run.timers.length, 1);

  run.setQueue({ queue_running: [], queue_pending: [] });
  run.timers.shift()();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(node.widgets[0].value, "new");
  assert.equal(run.applyCalls.length, 1, "the production executor must be called once at drain");
  assert.equal(run.applyCalls[0].defer_replay, true);
  assert.equal(run.applyCalls[0].expected_node_identity, expectedNodeIdentity);
  assert.equal(Object.hasOwn(run.applyCalls[0], "expected_node_identity"), true);
  assert.equal(run.deferredQueue.pending(), 0);
  run.deferredQueue.close();
});

test("#2478 production deferred replay preserves legacy omission and refuses same-type replacement", async () => {
  const node = { id: 7, type: "KSampler", widgets: [{ name: "text", value: "old" }] };
  const run = runProductionDeferredBranch({
    node,
    queuePayload: { queue_running: ["render-1"], queue_pending: [] },
  });
  await run.call();
  run.setQueue({ queue_running: [], queue_pending: [] });
  run.timers.shift()();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(Object.hasOwn(run.applyCalls[0], "expected_node_identity"), false);
  run.deferredQueue.close();

  const guardedNode = { id: 7, type: "KSampler", widgets: [{ name: "text", value: "old" }] };
  const replacement = { id: 7, type: "KSampler", widgets: [{ name: "text", value: "old" }] };
  const identity = nodeInstanceIdentity(guardedNode);
  const guarded = runProductionDeferredBranch({
    node: guardedNode,
    queuePayload: { queue_running: ["render-1"], queue_pending: [] },
    expectedNodeIdentity: identity,
  });
  await guarded.call();
  guarded.replaceNode(replacement);
  guarded.setQueue({ queue_running: [], queue_pending: [] });
  guarded.timers.shift()();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(guarded.applyCalls.length, 0, "replacement must be refused before the replay executor");
  assert.equal(replacement.widgets[0].value, "old");
  guarded.deferredQueue.close();
});

test("#2478 production deferred path rejects malformed identities but still accepts an omitted identity", async () => {
  const node = { id: 7, type: "KSampler", widgets: [{ name: "text", value: "old" }] };
  for (const malformed of ["", 42, "x".repeat(257)]) {
    const run = runProductionDeferredBranch({
      node,
      queuePayload: { queue_running: ["render-1"], queue_pending: [] },
      expectedNodeIdentity: malformed,
    });
    await assert.rejects(run.call(), /expected_node_identity must be a non-empty string/);
    assert.equal(run.deferredQueue.pending(), 0);
    run.deferredQueue.close();
  }
  const legacy = runProductionDeferredBranch({
    node,
    queuePayload: { queue_running: ["render-1"], queue_pending: [] },
  });
  await assert.doesNotReject(legacy.call());
  assert.equal(legacy.deferredQueue.pending(), 1);
  legacy.deferredQueue.close();
});

test("#2478 production idle replay forwards the identity witness", async () => {
  const node = { id: 7, type: "KSampler", widgets: [{ name: "text", value: "old" }] };
  const expectedNodeIdentity = nodeInstanceIdentity(node);
  const run = runProductionDeferredBranch({
    node,
    queuePayload: { queue_running: [], queue_pending: [] },
    expectedNodeIdentity,
  });
  const result = await run.call();
  assert.equal(result.applied, true);
  assert.equal(run.applyCalls.length, 1);
  assert.equal(run.applyCalls[0].defer_replay, true);
  assert.equal(run.applyCalls[0].expected_node_identity, expectedNodeIdentity);
});

test("#1716 production graph_set_widget refuses callback-driven widgets before parking", async () => {
  const node = {
    id: 7,
    type: "CustomPrompt",
    widgets: [{ name: "text", value: "old", callback: () => {} }],
  };
  const run = runProductionDeferredBranch({
    node,
    queuePayload: { queue_running: ["render-1"], queue_pending: [] },
  });
  await assert.rejects(run.call(), /callback-driven mutation/);
  assert.equal(run.deferredQueue.pending(), 0);
  assert.equal(node.widgets[0].value, "old");
  run.deferredQueue.close();
});

test("#1716 production classifier refuses afterQueued-only widgets", async () => {
  assert.match(scopedBatchSeedSource, /widget\.beforeQueued\?\./);
  assert.match(scopedBatchSeedSource, /executeWidgetsCallback\(queuedNodes, ['"]afterQueued['"]/);
  const node = {
    id: 7,
    type: "CustomPrompt",
    widgets: [{ name: "text", value: "old", afterQueued: () => {} }],
  };
  const run = runProductionDeferredBranch({
    node,
    queuePayload: { queue_running: ["render-1"], queue_pending: [] },
  });
  await assert.rejects(run.call(), /queue-time or composite behavior/);
  assert.equal(run.deferredQueue.pending(), 0);
  assert.equal(node.widgets[0].value, "old");
  run.deferredQueue.close();
});

test("#1716 production classifier refuses generic promoted subgraph scalar routes", async () => {
  const node = {
    id: 7,
    type: "SubgraphNode",
    subgraph: { _nodes: [] },
    inputs: [{ name: "text", _subgraphSlot: { name: "text", linkIds: [] } }],
    widgets: [{ name: "text", value: "old" }],
  };
  const run = runProductionDeferredBranch({
    node,
    queuePayload: { queue_running: ["render-1"], queue_pending: [] },
  });
  await assert.rejects(run.call(), /promoted\/subgraph route/);
  assert.equal(run.deferredQueue.pending(), 0);
  assert.equal(node.widgets[0].value, "old");
  run.deferredQueue.close();
});

test("#1716 production classifier still permits an ordinary safe scalar widget", () => {
  const { safety } = buildProductionDeferredSafety();
  assert.equal(
    safety({ type: "KSampler", widgets: [{ name: "text", value: "old" }] }, "text", "new", "old"),
    null,
  );
});

test("#1716 production graph_set_widget refuses a stale expected value", async () => {
  const node = { id: 7, type: "KSampler", widgets: [{ name: "text", value: "current" }] };
  const run = runProductionDeferredBranch({
    node,
    queuePayload: { queue_running: ["render-1"], queue_pending: [] },
    expected: "old",
  });
  await assert.rejects(run.call(), /changed before it could be deferred/);
  assert.equal(run.deferredQueue.pending(), 0);
  run.deferredQueue.close();
});

test("#1716 native text callbacks and CLIP prompt formatting can wait for idle", async () => {
  for (const [type, target] of [
    ["LoadImagesFromDir //Inspire", { name: "directory", type: "text", callback: () => {} }],
    ["CLIPTextEncode", { name: "text", type: "customtext", serializeValue: () => assert.fail("must not format a prompt") }],
  ]) {
    const widget = { ...target, value: "old" };
    const run = runProductionDeferredBranch({
      node: { id: 7, type, widgets: [widget] }, widget: widget.name,
      queuePayload: { queue_running: ["busy"], queue_pending: [] },
    });
    assert.equal((await run.call()).deferred, true);
    assert.equal(widget.value, "old");
    run.setQueue({ queue_running: [], queue_pending: [] });
    run.timers.shift()();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(run.applyCalls.length, 1);
    assert.equal(widget.value, "new");
    run.deferredQueue.close();
  }
});

test("#1716 a text widget with an active, opaque or spoofed callback still cannot be parked", async () => {
  const spoof = () => { throw new Error("real work"); };
  spoof.toString = () => "()=>{}";
  for (const callback of [spoof, () => 1, (() => {}).bind({}), () => { void 0; }]) {
    const run = runProductionDeferredBranch({
      node: { id: 7, type: "CustomPrompt", widgets: [{ name: "text", type: "text", callback, value: "old" }] },
      queuePayload: { queue_running: ["busy"], queue_pending: [] },
    });
    await assert.rejects(run.call(), /callback-driven/);
    assert.equal(run.deferredQueue.pending(), 0);
    run.deferredQueue.close();
  }
});

test("#1716 a CLIP serializer exception does not cover other hooks, widgets or nodes", () => {
  const { safety } = buildProductionDeferredSafety();
  for (const [type, widget, extra] of [
    ["CLIPTextEncode", "text", { beforeQueued() {} }],
    ["CLIPTextEncode", "text", { afterQueued() {} }],
    ["CLIPTextEncode", "text", { linkedWidgets: [{}] }],
    ["CLIPTextEncode", "other", {}],
    ["OtherEncoder", "text", {}],
  ]) {
    const target = { name: widget, type: "customtext", value: "old", serializeValue() {}, ...extra };
    assert.match(safety({ type, widgets: [target] }, widget, "new", "old"), /queue-time or composite/);
  }
});

test("#1716 a queued edit cannot follow a replacement widget or changed hooks even at the same value", async () => {
  for (const mutate of [
    (node) => { node.widgets[0] = { ...node.widgets[0] }; },
    (node) => { node.widgets[0].serializeValue = () => "different"; },
    (node) => { node.widgets[0].type = "text"; },
    (node) => { node.widgets[0].callback = () => {}; },
    (node) => { node.inputs = [{ name: "text", link: 8 }]; },
    (node) => { node.type = "Other"; },
  ]) {
    const node = { id: 7, type: "CLIPTextEncode", widgets: [
      { name: "text", type: "customtext", value: "old", serializeValue() {} },
    ] };
    const run = runProductionDeferredBranch({ node, queuePayload: { queue_running: ["busy"], queue_pending: [] } });
    assert.equal((await run.call()).deferred, true);
    mutate(node);
    run.setQueue({ queue_running: [], queue_pending: [] });
    run.timers.shift()();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(run.applyCalls.length, 0);
    assert.equal(node.widgets[0].value, "old");
    run.deferredQueue.close();
  }
});

test("#1716 a render started after the first edit holds the second until idle again", async () => {
  const timers = [];
  const applied = [];
  let busy = false;
  const edits = createDeferredWidgetEditQueue({
    readQueue: async () => ({ queue_running: [], queue_pending: busy ? ["next"] : [] }),
    setTimer: (fn) => timers.push(fn),
    clearTimer() {},
  });
  for (const id of [1, 2]) {
    edits.enqueue({
      node_id: id, widget: "text", expected_value: "old", value: "new",
      readCurrent: () => ({ ok: true, value: "old" }),
      apply() { applied.push(id); busy = true; },
    });
  }
  timers.shift()();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(applied, [1]);
  assert.equal(edits.pending(), 1);
  busy = false;
  timers.shift()();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(applied, [1, 2]);
  assert.equal(edits.pending(), 0);
  edits.close();
});

test("#1716 closing or expiring a receipt during target lookup prevents a late write", async () => {
  for (const mode of ["close", "expire"]) {
    let now = 0;
    const timers = [];
    const outcomes = [];
    let writes = 0;
    const edits = createDeferredWidgetEditQueue({
      readQueue: async () => ({ queue_running: [], queue_pending: [] }),
      setTimer: (fn) => timers.push(fn),
      clearTimer() {},
      now: () => now,
      maxWaitMs: 10,
      onSettled: (e) => outcomes.push(e.status),
    });
    edits.enqueue({
      node_id: 1, widget: "text", expected_value: "old", value: "new",
      readCurrent() {
        if (mode === "close") edits.close();
        else now = 10;
        return { ok: true, value: "old" };
      },
      apply() { writes++; },
    });
    timers.shift()();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(writes, 0);
    assert.deepEqual(outcomes, [mode === "close" ? "refused" : "expired"]);
    assert.equal(edits.pending(), 0);
    edits.close();
  }
});

test("#1716 recent outcomes are bounded, separate across queues, and contain no edit data", async () => {
  const timers = [];
  const makeQueue = () => createDeferredWidgetEditQueue({
    now: () => 5,
    readQueue: async () => ({ queue_running: [], queue_pending: [] }),
    setTimer: (fn) => timers.push(fn),
    clearTimer() {},
  });
  const edit = {
    node_id: 42, widget: "private", expected_value: "old", value: "secret",
    readCurrent: () => ({ ok: true, value: "old" }),
    apply: () => ({ value: "secret" }),
  };
  const queue = makeQueue();
  const first = queue.enqueue(edit);
  const other = makeQueue();
  assert.notEqual(other.enqueue(edit).receipt, first.receipt);
  other.close();
  const ids = Array.from({ length: 31 }, () => queue.enqueue(edit).receipt);
  const last = queue.enqueue({ ...edit, apply() { throw new Error("secret"); } });
  timers.shift()();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(queue.pending(), 0);
  assert.deepEqual(queue.receipts(), [
    ...ids.map(receipt => ({ receipt, status: "applied" })),
    { receipt: last.receipt, status: "unknown" },
  ]);
  queue.close();
});

test("#1716 a queue closing or timing out during schema lookup cannot authorize a late write", async () => {
  for (const expiry of [true, false]) {
    const timers = [];
    let now = 0;
    let writes = 0;
    const queue = createDeferredWidgetEditQueue({
      readQueue: async () => ({ queue_running: [], queue_pending: [] }),
      setTimer: (fn) => timers.push(fn),
      clearTimer() {},
      now: () => now, maxWaitMs: 10,
    });
    const { receipt } = queue.enqueue({
      node_id: 1, widget: "text", expected_value: "old", value: "new",
      readCurrent: () => ({ ok: true, value: "old" }),
      async apply(stillPending) {
        await Promise.resolve();
        if (expiry) now = 10;
        else queue.close();
        if (stillPending()) writes++;
      },
    });
    timers.shift()();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(writes, 0);
    assert.deepEqual(queue.receipts(), [{ receipt, status: expiry ? "expired" : "unknown" }]);
  }
});
