import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runSetWidget } from "../../web/js/lib/set-widget.js";
import { sameDeferredWidgetValue } from "../../web/js/lib/deferred-widget-edit.js";
import { resolvePromotedInnerTarget } from "../../web/js/lib/widget-write.js";
import { findSubgraphOwner } from "../../web/js/lib/subgraph-scope.js";
import { nodeInstanceIdentity } from "../../web/js/lib/node-identity.js";
import { classifyLtxTimelineWrite, applyLtxTimelineWrite, derivedTimelineRefusal } from "../../web/js/lib/ltx-director.js";
import {
  classifyPromptRelayTimelineWrite,
  applyPromptRelayTimelineWrite,
  promptRelayDerivedRefusal,
} from "../../web/js/lib/prompt-relay-timeline.js";
import { classifyRgthreeFastGroupsWrite, rgthreeFastGroupsRefusal } from "../../web/js/lib/rgthree-fast-groups.js";
import {
  classifyIdeogram4PromptBuilderWrite,
  applyIdeogram4PromptBuilderWrite,
  ideogram4PromptBuilderRefusal,
} from "../../web/js/lib/ideogram4-prompt-builder.js";
import {
  classifyMiniMaxH3PromptBuilderWrite,
  applyMiniMaxH3PromptBuilderWrite,
} from "../../web/js/lib/minimax-h3-prompt-builder.js";
import { classifyMiniMaxH3DirectorWrite, miniMaxH3DirectorPromptRefusal } from "../../web/js/lib/minimax-h3-director.js";

// This tree is CRLF; CI checks out LF. Every source pin below anchors on a BLANK LINE,
// and a literal two-newline anchor never matches a CRLF blank line — so these four fence
// pins passed on CI and were dead on Windows, one of them slicing to -1 and swallowing
// the rest of the file as a fake "helper". The five sibling pin files already normalise
// at read time; this one was missed (comfyui-mcp#2314).
const PANEL_SRC = readFileSync(new URL("../../web/js/comfyui-mcp-panel.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");

function extractShippingMethod(signature) {
  const start = PANEL_SRC.indexOf(signature);
  assert.ok(start >= 0, `${signature} not found in panel source`);
  const open = PANEL_SRC.indexOf(") {", start) + 1;
  let depth = 0;
  for (let i = open; i < PANEL_SRC.length; i += 1) {
    const ch = PANEL_SRC[i];
    if (ch === "/" && PANEL_SRC[i + 1] === "/") {
      i = PANEL_SRC.indexOf("\n", i + 2);
      if (i < 0) break;
      continue;
    }
    if (ch === "/" && PANEL_SRC[i + 1] === "*") {
      i = PANEL_SRC.indexOf("*/", i + 2);
      if (i < 0) break;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      for (i += 1; i < PANEL_SRC.length; i += 1) {
        if (PANEL_SRC[i] === "\\") {
          i += 1;
          continue;
        }
        if (PANEL_SRC[i] === quote) break;
      }
      continue;
    }
    if (ch === "{") depth += 1;
    if (ch === "}" && --depth === 0) return PANEL_SRC.slice(start, i + 1);
  }
  throw new Error(`unterminated method: ${signature}`);
}

function extractTargetFenceProperty() {
  const start = PANEL_SRC.indexOf("const assertGraphSetWidgetTargetStillCurrent = (phase) => {");
  const end = PANEL_SRC.indexOf("\n    // #314:", start);
  assert.ok(start >= 0 && end > start, "production graph_set_widget fence not found");
  const bodyStart = PANEL_SRC.indexOf("{", start) + 1;
  const bodyEnd = PANEL_SRC.lastIndexOf("\n    };", end);
  assert.ok(bodyStart > 0 && bodyEnd > bodyStart, "production graph_set_widget fence body not found");
  return `assertTargetStillCurrent: (phase) => {${PANEL_SRC.slice(bodyStart, bodyEnd)}\n      }`;
}

function makeProductionTargetFence({ node, graph, expectedNodeType, expectedNodeIdentity, deferred }) {
  const fenceProperty = extractTargetFenceProperty();
  const makeFence = new Function(
    "getGraphCtx",
    "resolveNode",
    "assertActiveWorkflowCommandTarget",
    "assertExpectedPromotedScope",
    "WORKFLOW_UUID_FIELD",
    "nodeInstanceIdentity",
    "sameDeferredWidgetValue",
    "deferred",
    `return function (node_id, expected_node_type, workflow_uuid, expected_scope, node, defer_replay, expected_node_identity) {
      const enforceDeferredExpected = defer_replay === true;
      const { widget, value, expected_value, deferredTargetMatches } = deferred ?? {};
      return ({ ${fenceProperty} }).assertTargetStillCurrent;
    };`,
  );
  let liveTarget = node;
  const fence = makeFence(
    () => ({ graph, rootGraph: graph }),
    () => liveTarget,
    () => {},
    () => {},
    "workflow_uuid",
    nodeInstanceIdentity,
    sameDeferredWidgetValue,
    deferred,
  )(node.id, expectedNodeType, undefined, undefined, node, !!deferred, expectedNodeIdentity);
  return {
    fence,
    replaceNode: (replacement) => {
      liveTarget = replacement;
    },
  };
}

function makeProductionCustomRoute() {
  const start = PANEL_SRC.indexOf("    const ltxKind = classifyLtxTimelineWrite(node, widget);");
  const end = PANEL_SRC.indexOf("    // #458:", start);
  assert.ok(start >= 0 && end > start, "production custom graph_set_widget routes not found");
  return new Function(
    "node",
    "widget",
    "value",
    "builder_state",
    "graph",
    "assertGraphSetWidgetTargetStillCurrent",
    "classifyLtxTimelineWrite",
    "applyLtxTimelineWrite",
    "derivedTimelineRefusal",
    "classifyPromptRelayTimelineWrite",
    "applyPromptRelayTimelineWrite",
    "promptRelayDerivedRefusal",
    "classifyRgthreeFastGroupsWrite",
    "rgthreeFastGroupsRefusal",
    "classifyIdeogram4PromptBuilderWrite",
    "applyIdeogram4PromptBuilderWrite",
    "ideogram4PromptBuilderRefusal",
    "classifyMiniMaxH3PromptBuilderWrite",
    "applyMiniMaxH3PromptBuilderWrite",
    "classifyMiniMaxH3DirectorWrite",
    "miniMaxH3DirectorPromptRefusal",
    `return async function runCustomRoute() {
      ${PANEL_SRC.slice(start, end)}
    };`,
  );
}

test("graph_set_widget enforces expected_node_type at the synchronous write boundary", () => {
  const start = PANEL_SRC.indexOf("async graph_set_widget({");
  const end = PANEL_SRC.indexOf("\n  // artokun/comfyui-mcp#938", start);
  assert.ok(start >= 0, "graph_set_widget handler not found");
  assert.ok(end > start, "graph_set_widget handler boundary not found");
  const handler = PANEL_SRC.slice(start, end);

  const expectedArg = handler.indexOf("expected_node_type");
  const targetCheck = handler.indexOf("liveTarget.type !== expected_node_type");
  const identityCheck = handler.indexOf("liveTarget !== node");
  const expectedIdentity = handler.indexOf("expected_node_identity");
  const identityWitnessCheck = handler.indexOf("nodeInstanceIdentity(liveTarget)");
  const runSet = handler.indexOf("runSetWidget(node, widget, value, setWidgetOpts)");
  assert.ok(expectedArg >= 0, "handler does not accept expected_node_type");
  assert.ok(targetCheck >= 0, "handler does not verify the live target type");
  assert.ok(expectedIdentity >= 0, "handler does not accept expected_node_identity");
  assert.ok(identityWitnessCheck >= 0, "handler does not verify the live node identity");
  assert.ok(identityCheck >= 0, "handler does not reject a same-type replacement object");
  assert.ok(runSet > targetCheck, "target type must be checked before runSetWidget");
  assert.ok(runSet > identityWitnessCheck, "target identity must be checked before runSetWidget");
  assert.ok(runSet > identityCheck, "target identity must be checked before runSetWidget");
});

test("node detail identity is panel-owned, stable per object, and changes on replacement", () => {
  const original = { id: 78, type: "OrdinaryNode", node_identity: "forged" };
  const replacement = { id: 78, type: "OrdinaryNode", node_identity: "forged" };
  const first = nodeInstanceIdentity(original);
  assert.match(first, /^node-incarnation:/);
  assert.equal(nodeInstanceIdentity(original), first);
  assert.notEqual(nodeInstanceIdentity(replacement), first);
  assert.equal(nodeInstanceIdentity(null), null);
  assert.equal(nodeInstanceIdentity("not a node"), null);
});

test("structured production projections carry the same node identity witness", () => {
  const summaryStart = PANEL_SRC.indexOf("function summarizeNode(node) {");
  const summaryEnd = PANEL_SRC.indexOf("function nodeDescription(node)", summaryStart);
  assert.ok(summaryStart >= 0 && summaryEnd > summaryStart, "production node summarizer not found");
  const summary = PANEL_SRC.slice(summaryStart, summaryEnd);
  assert.match(summary, /nodeInstanceIdentity\(node\)/);
  assert.match(summary, /node_identity/);
  assert.match(PANEL_SRC, /nodes: inner\.map\(summarizeNode\)/);
  assert.match(PANEL_SRC, /capSummaryWidgets\(summarizeNode\(n\)/);
});

test("the command bridge forwards the complete identity-bearing message to the production executor", () => {
  const dispatchStart = PANEL_SRC.indexOf("const executor = GRAPH_TOOL_EXECUTORS[msg.cmd];");
  const dispatchEnd = PANEL_SRC.indexOf("result = await executor(msg);", dispatchStart);
  assert.ok(dispatchStart >= 0 && dispatchEnd > dispatchStart, "production command bridge dispatch not found");
  assert.match(PANEL_SRC.slice(dispatchStart, dispatchEnd + "result = await executor(msg);".length), /executor\(msg\)/);
});

test("#2478 every custom mutation route fences a same-ID same-type replacement before mutation", async () => {
  const runCustomRoute = makeProductionCustomRoute();
  const promptRelayTimeline = { segments: [{ prompt: "old", length: 24, color: "#fff" }] };
  const minimaxState = {
    version: 1,
    mode: "T2VA",
    off: {},
    duration: 5,
    p2Shot: 1,
    lastShot: 1,
    imd: "old",
    soundscape: "",
    music: "N/A",
    ref: {
      subjectDefs: [],
      summaryTypes: ["reference generation"],
      summaryText: "",
      retention: [],
      styleLine: "",
      detail: "",
      soundscape: "",
      music: "N/A",
    },
  };
  const cases = [
    {
      label: "LTXDirector",
      widget: "timeline_data",
      value: { segments: [{ start: 0, length: 24, prompt: "new", type: "text" }] },
      makeNode: () => {
        const node = {
          id: 7,
          type: "LTXDirector",
          _timelineEditor: {
            timelineDataWidget: { value: JSON.stringify({ segments: [{ start: 0, length: 24, prompt: "old", type: "text" }] }) },
            _applyLoadedTimeline() {
              throw new Error("custom mutation was reached");
            },
          },
        };
        return node;
      },
    },
    {
      label: "PromptRelayEncodeTimeline",
      widget: "timeline_data",
      value: { segments: [{ prompt: "new", length: 24, color: "#fff" }] },
      makeNode: () => ({
        id: 7,
        type: "PromptRelayEncodeTimeline",
        widgets: [
          { name: "timeline_data", value: JSON.stringify(promptRelayTimeline) },
          { name: "local_prompts", value: "old" },
          { name: "segment_lengths", value: "24" },
        ],
      }),
    },
    {
      label: "Ideogram4PromptBuilderKJ",
      widget: "elements_data",
      value: [{ x: 0.1, y: 0.2, w: 0.3, h: 0.4, type: "text", text: "new", desc: "new region", palette: ["#abc"] }],
      makeNode: () => {
        const currentBoxes = [{ x: 0, y: 0, w: 0.2, h: 0.2, type: "obj", text: "", desc: "old", palette: [] }];
        const node = {
          id: 7,
          type: "Ideogram4PromptBuilderKJ",
          _boxes: currentBoxes,
          widgets: [],
        };
        node.widgets.push({
          name: "elements_data",
          value: JSON.stringify(currentBoxes),
          serializeValue: () => JSON.stringify(node._boxes),
        });
        node.onExecuted = () => {
          throw new Error("custom mutation was reached");
        };
        return node;
      },
    },
    {
      label: "MiniMaxH3PromptBuilder",
      widget: "prompt_text",
      value: "new prompt",
      makeNode: () => ({
        id: 7,
        type: "MiniMaxH3PromptBuilder",
        widgets: [
          { name: "prompt_text", value: "old prompt" },
          { name: "builder_state", value: JSON.stringify(minimaxState) },
        ],
      }),
    },
  ];

  for (const item of cases) {
    const node = item.makeNode();
    const replacement = { id: node.id, type: node.type, widgets: [] };
    const graph = {
      beforeChange() {
        fence.replaceNode(replacement);
      },
      afterChange() {},
      setDirtyCanvas() {},
    };
    const fence = makeProductionTargetFence({
      node,
      graph,
      expectedNodeType: node.type,
      expectedNodeIdentity: nodeInstanceIdentity(node),
    });
    await assert.rejects(
      runCustomRoute(
        node,
        item.widget,
        item.value,
        undefined,
        graph,
        fence.fence,
        classifyLtxTimelineWrite,
        applyLtxTimelineWrite,
        derivedTimelineRefusal,
        classifyPromptRelayTimelineWrite,
        applyPromptRelayTimelineWrite,
        promptRelayDerivedRefusal,
        classifyRgthreeFastGroupsWrite,
        rgthreeFastGroupsRefusal,
        classifyIdeogram4PromptBuilderWrite,
        applyIdeogram4PromptBuilderWrite,
        ideogram4PromptBuilderRefusal,
        classifyMiniMaxH3PromptBuilderWrite,
        applyMiniMaxH3PromptBuilderWrite,
        classifyMiniMaxH3DirectorWrite,
        miniMaxH3DirectorPromptRefusal,
      ),
      /target (?:identity )?changed before dispatch/,
      item.label,
    );
    assert.equal(node.id, replacement.id, `${item.label} node remains addressable`);
    assert.equal(node.type, replacement.type, `${item.label} replacement used the same type`);
  }
});

test("the production write fence accepts legacy writes, rejects missing-shape identities, and blocks same-type reuse", () => {
  const fenceProperty = extractTargetFenceProperty();
  const makeFence = new Function(
    "getGraphCtx",
    "resolveNode",
    "assertActiveWorkflowCommandTarget",
    "assertExpectedPromotedScope",
    "WORKFLOW_UUID_FIELD",
    "nodeInstanceIdentity",
    `return function (node_id, expected_node_type, workflow_uuid, expected_scope, node, defer_replay, expected_node_identity) {
      const enforceDeferredExpected = defer_replay === true;
      return ({ ${fenceProperty} }).assertTargetStillCurrent;
    };`,
  );
  const original = { id: 78, type: "OrdinaryNode" };
  let liveTarget = original;
  const make = (identity) =>
    makeFence(
      () => ({ graph: {} }),
      () => liveTarget,
      () => {},
      () => {},
      "workflow_uuid",
      nodeInstanceIdentity,
    )(78, undefined, undefined, undefined, original, undefined, identity);

  const run = (identity) => make(identity)();
  assert.doesNotThrow(() => run(undefined), "omitting the optional field preserves legacy writes");
  assert.throws(() => run(""), /expected_node_identity must be a non-empty string/);
  assert.throws(() => run(42), /expected_node_identity must be a non-empty string/);
  const identity = nodeInstanceIdentity(original);
  assert.doesNotThrow(() => run(identity));
  liveTarget = { id: 78, type: "OrdinaryNode" };
  assert.throws(() => run(identity), /target identity changed before dispatch/);
});

test("the shipped target fence rejects replacement objects and preserves qualified ids", () => {
  const fenceProperty = extractTargetFenceProperty();

  const original = { id: 7, type: "OtherLoraLoader" };
  let liveTarget = original;
  let resolvedId;
  const factorySource = `return function (node_id, expected_node_type, workflow_uuid, expected_scope, node, defer_replay, expected_node_identity) {
      const enforceDeferredExpected = defer_replay === true;
      return ({ ${fenceProperty} }).assertTargetStillCurrent;
    };`;
  let makeFence;
  try {
    makeFence = new Function(
    "getGraphCtx",
    "resolveNode",
    "assertActiveWorkflowCommandTarget",
    "assertExpectedPromotedScope",
    "WORKFLOW_UUID_FIELD",
    "nodeInstanceIdentity",
    factorySource,
    );
  } catch (err) {
    throw new Error(`${err}\n${factorySource}`);
  }
  const fence = makeFence(
    () => ({ graph: {} }),
    (_graph, id) => {
      resolvedId = id;
      return liveTarget;
    },
    () => {},
    () => {},
    "workflow_uuid",
    nodeInstanceIdentity,
  )("7:subgraph", "OtherLoraLoader", undefined, undefined, original, undefined);

  fence();
  assert.equal(resolvedId, "7:subgraph");

  liveTarget = { id: 7, type: "OtherLoraLoader" };
  assert.throws(() => fence(), /target changed before dispatch/);

  liveTarget = { id: 7, type: "KSampler" };
  assert.throws(() => fence(), /target changed before dispatch/);
});

test("#2314 production scope fence refuses receiver navigation after graph_query reply", () => {
  const helperStart = PANEL_SRC.indexOf("function canonicalExpectedPromotedOwner");
  const helperEnd = PANEL_SRC.indexOf("\n// ---- per-turn graph snapshots", helperStart);
  assert.ok(helperStart >= 0, "production promoted-scope helper not found");
  assert.ok(helperEnd > helperStart, "production promoted-scope helper boundary not found");
  const helperSource = PANEL_SRC.slice(helperStart, helperEnd);
  const makeScopeHelpers = new Function(
    "describeActiveGraph",
    "findSubgraphOwner",
    `${helperSource}; return assertExpectedPromotedScope;`,
  );

  const graphA = { name: "A" };
  const graphB = { name: "B" };
  const rootGraph = { _nodes: [{ id: 78, subgraph: graphA }, { id: 79, subgraph: graphB }] };
  const describe = (graph) =>
    graph === graphA
      ? { scope: "subgraph", owner_node_id: 78, workflow_uuid: "workflow-a", graph_identity: "graph-a" }
      : { scope: "subgraph", owner_node_id: 78, workflow_uuid: "workflow-a", graph_identity: "graph-b" };
  const findOwner = (_root, graph) =>
    graph === graphA ? { id: 78 } : graph === graphB ? { id: 79 } : null;
  const assertScope = makeScopeHelpers(describe, findOwner);
  let currentGraph = graphA;
  let writes = 0;
  let liveTarget = { id: 76, type: "OrdinaryNode" };
  const currentCtx = () => ({ graph: currentGraph, rootGraph });
  const fenceProperty = extractTargetFenceProperty();
  const factorySource = `return function (node_id, expected_node_type, workflow_uuid, expected_scope, node, defer_replay, expected_node_identity) {
      const enforceDeferredExpected = defer_replay === true;
      return ({ ${fenceProperty} }).assertTargetStillCurrent;
    };`;
  const makeFence = new Function(
    "getGraphCtx",
    "resolveNode",
    "assertActiveWorkflowCommandTarget",
    "assertExpectedPromotedScope",
    "WORKFLOW_UUID_FIELD",
    "nodeInstanceIdentity",
    factorySource,
  );
  const fence = makeFence(
    currentCtx,
    () => liveTarget,
    () => {},
    assertScope,
    "workflow_uuid",
    nodeInstanceIdentity,
  )(
    76,
    "OrdinaryNode",
    "workflow-a",
    { scope: "subgraph", owner_node_id: 78, workflow_uuid: "workflow-a", graph_identity: "graph-a" },
    liveTarget,
    undefined,
  );

  // The graph_query reply was for owner A. Navigation happens before the
  // synchronous production callback, so the write must never be entered.
  currentGraph = graphB;
  assert.throws(() => {
    fence();
    writes += 1;
  }, /promoted receiver changed before dispatch/);
  assert.equal(writes, 0);

  // A same-owner write remains valid, while malformed metadata refuses closed.
  currentGraph = graphA;
  fence();
  writes += 1;
  assert.equal(writes, 1);
  assert.throws(
    () => assertScope(currentCtx(), {
      scope: "subgraph",
      owner_node_id: "not-an-id",
      graph_identity: "graph-a",
    }),
    /canonical node id/,
  );
  assert.throws(
    () => assertScope(currentCtx(), { scope: "subgraph", owner_node_id: 78 }),
    /graph_identity must be a non-empty string/,
  );
});

test("#2314 production graph_enter_subgraph -> graph_set_widget fence refuses a parent-rail relink", async () => {
  const helperStart = PANEL_SRC.indexOf("function canonicalExpectedPromotedOwner");
  const helperEnd = PANEL_SRC.indexOf("\n// ---- per-turn graph snapshots", helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart, "production scope helper boundary not found");
  const promotionStart = PANEL_SRC.indexOf("function resolveSubgraphLink(");
  const promotionEnd = PANEL_SRC.indexOf("\nfunction findPromotedHostInput", promotionStart);
  assert.ok(promotionStart >= 0 && promotionEnd > promotionStart, "production promotion resolver boundary not found");
  const sourceForSubgraphInput = new Function(
    `${PANEL_SRC.slice(promotionStart, promotionEnd)}; return sourceForSubgraphInput;`,
  )();
  const assertScope = new Function(
    "describeActiveGraph",
    "findSubgraphOwner",
    "resolvePromotedInnerTarget",
    "sourceForSubgraphInput",
    `${PANEL_SRC.slice(helperStart, helperEnd)}; return assertExpectedPromotedScope;`,
  );

  const rail = { name: "quality_prompt", value: "old" };
  const innerWidget = { name: "quality_prompt", value: "old" };
  const innerInput = { name: "quality_prompt", widget: { name: "quality_prompt" } };
  const inner = {
    id: 76,
    type: "PrimitiveStringMultiline",
    inputs: [innerInput],
    widgets: [innerWidget],
  };
  const childGraph = {
    _nodes: [inner],
    getNodeById: (id) => (String(id) === "76" ? inner : null),
    getLink: (id) => (id === 1 ? { origin_id: 76, target_id: 76, target_slot: 0 } : null),
  };
  const hostInput = {
    name: "quality_prompt",
    widget: rail,
    _widget: rail,
    widgetId: "root:78:quality_prompt",
    _subgraphSlot: { name: "quality_prompt", linkIds: [1] },
  };
  const owner = { id: 78, widgets: [rail], inputs: [hostInput], subgraph: childGraph };
  const rootGraph = { _nodes: [owner] };
  let currentGraph = rootGraph;
  const canvas = {
    get graph() {
      return currentGraph;
    },
    openSubgraph: (subgraph) => {
      currentGraph = subgraph;
    },
    setDirty() {},
  };
  const app = { graph: rootGraph, canvas };
  const describeActiveGraph = (graph) =>
    graph === childGraph
      ? {
          scope: "subgraph",
          owner_node_id: 78,
          workflow_uuid: "workflow-a",
          graph_identity: "graph-a",
        }
      : { scope: "root", workflow_uuid: "workflow-a", graph_identity: "root-a" };
  const getGraphCtx = () => ({ app, graph: currentGraph, rootGraph, canvas });

  const enter = new Function(
    "getGraphCtx",
    "resolveNode",
    "confirmCanvasNavigation",
    "describeActiveGraph",
    "assertGraphBoundToActiveWorkflow",
    "coerceMessageText",
    "pinReconnectScope",
    "releaseReconnectScopePin",
    `return (${extractShippingMethod("async graph_enter_subgraph({ node_id })").replace(
      /^async graph_enter_subgraph\(/,
      "async function graph_enter_subgraph(",
    )});`,
  )(
    getGraphCtx,
    (_graph, id) => (String(id) === "78" ? owner : null),
    async ({ readCanvasGraph, assertBound }) => {
      assert.equal(readCanvasGraph(), childGraph);
      assertBound();
      return { landed: true, everLanded: true, bound: true };
    },
    describeActiveGraph,
    () => {},
    (value) => String(value),
    () => {},
    () => {},
  );

  const enterReply = await enter({ node_id: 78 });
  assert.equal(enterReply.settled, true, "the production enter path must settle on the child graph");

  const fenceProperty = extractTargetFenceProperty();
  const makeFence = new Function(
    "getGraphCtx",
    "resolveNode",
    "assertActiveWorkflowCommandTarget",
    "assertExpectedPromotedScope",
    "WORKFLOW_UUID_FIELD",
    "nodeInstanceIdentity",
    `return function (node_id, expected_node_type, workflow_uuid, expected_scope, node, defer_replay, expected_node_identity) {
      const enforceDeferredExpected = defer_replay === true;
      return ({ ${fenceProperty} }).assertTargetStillCurrent;
    };`,
  );
  const expectedScope = {
    scope: "subgraph",
    owner_node_id: 78,
    workflow_uuid: "workflow-a",
    graph_identity: "graph-a",
    promoted_widget: "quality_prompt",
    parent_rail: {
      authoritative: true,
      widget: "quality_prompt",
      widget_id: "root:78:quality_prompt",
    },
  };
  const fence = makeFence(
    getGraphCtx,
    () => inner,
    () => {},
    assertScope(describeActiveGraph, findSubgraphOwner, resolvePromotedInnerTarget, sourceForSubgraphInput),
    "workflow_uuid",
    nodeInstanceIdentity,
  )(76, "PrimitiveStringMultiline", "workflow-a", expectedScope, inner, undefined);

  assert.doesNotThrow(() => fence(), "the entered, still-authoritative promotion is writable");
  let applied = 0;
  hostInput.link = 99;
  assert.throws(
    () => {
      fence();
      applied += 1;
    },
    /promoted parent rail changed or became unverifiable/,
  );
  assert.equal(applied, 0, "the final graph_set_widget mutation must not run after the relink");
});

test("#2314 same owner id in a different graph is refused at the shipped fence", () => {
  const helperStart = PANEL_SRC.indexOf("function canonicalExpectedPromotedOwner");
  const helperEnd = PANEL_SRC.indexOf("\n// ---- per-turn graph snapshots", helperStart);
  const helperSource = PANEL_SRC.slice(helperStart, helperEnd);
  const assertScope = new Function(
    "describeActiveGraph",
    "findSubgraphOwner",
    `${helperSource}; return assertExpectedPromotedScope;`,
  )(
    (graph) => ({
      scope: "subgraph",
      owner_node_id: 78,
      workflow_uuid: "workflow-a",
      graph_identity: graph.name === "A" ? "graph-a" : "graph-b",
    }),
    () => ({ id: 78 }),
  );
  const graphA = { name: "A" };
  const graphB = { name: "B" };
  const current = () => ({ graph: currentGraph, rootGraph: {} });
  let currentGraph = graphA;
  const expected = {
    scope: "subgraph",
    owner_node_id: 78,
    workflow_uuid: "workflow-a",
    graph_identity: "graph-a",
  };
  assert.doesNotThrow(() => assertScope(current(), expected));
  currentGraph = graphB;
  assert.throws(() => assertScope(current(), expected), /promoted receiver changed before dispatch/);
});

test("#2314 terminal endpoint is part of the shipped receiver fence", () => {
  const helperStart = PANEL_SRC.indexOf("function canonicalExpectedPromotedOwner");
  const helperEnd = PANEL_SRC.indexOf("\n// ---- per-turn graph snapshots", helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart, "production scope helper boundary not found");
  const assertScope = new Function(
    "describeActiveGraph",
    "findSubgraphOwner",
    `${PANEL_SRC.slice(helperStart, helperEnd)}; return assertExpectedPromotedScope;`,
  )(
    () => ({
      scope: "subgraph",
      owner_node_id: 78,
      workflow_uuid: "workflow-a",
      graph_identity: "graph-a",
    }),
    () => ({ id: 78 }),
  );
  const current = { graph: {}, rootGraph: {} };
  const expected = {
    scope: "subgraph",
    owner_node_id: 78,
    workflow_uuid: "workflow-a",
    graph_identity: "graph-a",
    terminal: {
      node_id: 2768,
      type: "KSampler",
      widget: "steps",
      inputs: [{ name: "steps", type: "INT" }],
      chain_depth: 1,
    },
  };
  const liveTerminal = () => ({
    node_id: 2768,
    type: "KSampler",
    widget: "steps",
    inputs: [{ name: "steps", type: "INT" }],
    depth: 1,
  });

  assert.doesNotThrow(() => assertScope(current, expected, liveTerminal));
  assert.throws(
    () => assertScope(current, { ...expected, terminal: { ...expected.terminal, node_id: 99 } }, liveTerminal),
    /promoted terminal receiver changed or became unverifiable/,
  );
  assert.throws(
    () => assertScope(current, { ...expected, terminal: { ...expected.terminal, chain_depth: 17 } }, liveTerminal),
    /chain_depth must be a bounded integer/,
  );
  assert.throws(
    () => assertScope(current, expected),
    /could not verify the terminal promotion endpoint/,
  );
});

function loadPromotedScopeHelper() {
  const helperStart = PANEL_SRC.indexOf("function canonicalExpectedPromotedOwner");
  const helperEnd = PANEL_SRC.indexOf("\n\n// ---- per-turn graph snapshots", helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart, "production scope helper boundary not found");
  return PANEL_SRC.slice(helperStart, helperEnd);
}

test("#1925 verified-stable root dispatches a promoted write on a subgraph instance", () => {
  const childGraph = { name: "Video Generation" };
  const wrapper = { id: 340, subgraph: childGraph, widgets: [], title: "LTX" };
  const rootGraph = { _nodes: [wrapper], name: "root" };
  const assertScope = new Function(
    "describeActiveGraph",
    "findSubgraphOwner",
    `${loadPromotedScopeHelper()}; return assertExpectedPromotedScope;`,
  )(
    (graph) =>
      graph === childGraph
        ? {
            scope: "subgraph",
            owner_node_id: 340,
            workflow_uuid: "workflow-a",
            graph_identity: "graph:child",
          }
        : { scope: "root", workflow_uuid: "workflow-a", graph_identity: "graph:root" },
    (_root, graph) => (graph === childGraph ? { id: 340, node: wrapper } : null),
  );

  const expected = {
    scope: "subgraph",
    owner_node_id: 340,
    workflow_uuid: "workflow-a",
    graph_identity: "graph:child",
  };
  assert.doesNotThrow(
    () => assertScope({ graph: rootGraph, rootGraph }, expected),
    "a verified-stable root must dispatch a promoted write aimed at a root-visible subgraph instance",
  );
});

test("#1925 root expected_scope matches the live root graph identity", () => {
  const wrapper = { id: 92, subgraph: { name: "klein" }, widgets: [] };
  const rootGraph = { _nodes: [wrapper] };
  const assertScope = new Function(
    "describeActiveGraph",
    "findSubgraphOwner",
    `${loadPromotedScopeHelper()}; return assertExpectedPromotedScope;`,
  )(
    () => ({ scope: "root", workflow_uuid: "workflow-a", graph_identity: "graph:root" }),
    () => null,
  );
  assert.doesNotThrow(() =>
    assertScope({ graph: rootGraph, rootGraph }, {
      scope: "root",
      owner_node_id: 92,
      workflow_uuid: "workflow-a",
      graph_identity: "graph:root",
    }),
  );
  assert.throws(
    () =>
      assertScope({ graph: rootGraph, rootGraph }, {
        scope: "root",
        owner_node_id: 92,
        workflow_uuid: "workflow-a",
        graph_identity: "graph:other-root",
      }),
    /expected root graph graph:other-root/,
  );
  assert.doesNotMatch(
    (() => {
      try {
        assertScope({ graph: rootGraph, rootGraph }, {
          scope: "root",
          owner_node_id: 92,
          workflow_uuid: "workflow-a",
          graph_identity: "graph:other-root",
        });
        return "";
      } catch (err) {
        return String(err.message);
      }
    })(),
    /unverifiable/,
    "a mismatched but readable root must name the live identity, not 'unverifiable'",
  );
});

test("#1925 a verified-stable root still refuses when the subgraph instance is gone", () => {
  const rootGraph = { _nodes: [{ id: 1, type: "SaveVideo" }] };
  const assertScope = new Function(
    "describeActiveGraph",
    "findSubgraphOwner",
    `${loadPromotedScopeHelper()}; return assertExpectedPromotedScope;`,
  )(
    () => ({ scope: "root", workflow_uuid: "workflow-a", graph_identity: "graph:root" }),
    () => null,
  );
  assert.throws(
    () =>
      assertScope({ graph: rootGraph, rootGraph }, {
        scope: "subgraph",
        owner_node_id: 340,
        workflow_uuid: "workflow-a",
        graph_identity: "graph:child",
      }),
    /expected subgraph instance owner 340/,
  );
});

test("#1925 parent-rail check resolves the wrapper on the live root", () => {
  const helperStart = PANEL_SRC.indexOf("function canonicalExpectedPromotedOwner");
  const helperEnd = PANEL_SRC.indexOf("\n\n// ---- per-turn graph snapshots", helperStart);
  const promotionStart = PANEL_SRC.indexOf("function resolveSubgraphLink(");
  const promotionEnd = PANEL_SRC.indexOf("\nfunction findPromotedHostInput", promotionStart);
  const sourceForSubgraphInput = new Function(
    `${PANEL_SRC.slice(promotionStart, promotionEnd)}; return sourceForSubgraphInput;`,
  )();
  const assertScope = new Function(
    "describeActiveGraph",
    "findSubgraphOwner",
    "resolvePromotedInnerTarget",
    "sourceForSubgraphInput",
    `${PANEL_SRC.slice(helperStart, helperEnd)}; return assertExpectedPromotedScope;`,
  );

  const rail = { name: "value_5", value: true };
  const innerWidget = { name: "value", value: true };
  const innerInput = { name: "value", widget: { name: "value" } };
  const inner = {
    id: 12,
    type: "PrimitiveBoolean",
    inputs: [innerInput],
    widgets: [innerWidget],
  };
  const childGraph = {
    _nodes: [inner],
    getNodeById: (id) => (String(id) === "12" ? inner : null),
    getLink: (id) => (id === 1 ? { origin_id: 12, target_id: 12, target_slot: 0 } : null),
  };
  const hostInput = {
    name: "value_5",
    widget: rail,
    _widget: rail,
    widgetId: "root:340:value_5",
    _subgraphSlot: { name: "value_5", linkIds: [1] },
  };
  const wrapper = { id: 340, widgets: [rail], inputs: [hostInput], subgraph: childGraph };
  const rootGraph = { _nodes: [wrapper] };
  const describeActiveGraph = () => ({
    scope: "root",
    workflow_uuid: "workflow-a",
    graph_identity: "graph:root",
  });
  const fence = assertScope(
    describeActiveGraph,
    findSubgraphOwner,
    resolvePromotedInnerTarget,
    sourceForSubgraphInput,
  );
  const expected = {
    scope: "subgraph",
    owner_node_id: 340,
    workflow_uuid: "workflow-a",
    graph_identity: "graph:child",
    promoted_widget: "value_5",
    parent_rail: {
      authoritative: true,
      widget: "value_5",
      widget_id: "root:340:value_5",
    },
  };
  assert.doesNotThrow(
    () => fence({ graph: rootGraph, rootGraph }, expected),
    "the root-visible wrapper's promoted rail must be writable without entering",
  );
  hostInput.link = 99;
  assert.throws(
    () => fence({ graph: rootGraph, rootGraph }, expected),
    /promoted parent rail changed or became unverifiable/,
  );
});

for (const change of ["none", "before write", "during flush", "reset during flush"]) {
  test(`#1716 deferred field checks the correct value on each side of the write (${change})`, async () => {
    const w = { name: "value", type: "text", value: "old", callback: () => {} };
    const node = { id: 5, type: "PrimitiveString", widgets: [w], inputs: [] };
    const registry = { PrimitiveString: {} };
    const { fence } = makeProductionTargetFence({
      node, graph: {}, expectedNodeType: node.type,
      deferred: {
        widget: "value", value: "new", expected_value: "old",
        deferredTargetMatches: (n, field, expected) => n === node && field === w && w.value === expected,
      },
    });
    let writes = 0;
    const run = () => runSetWidget(node, "value", "new", {
      registry, getRegistry: () => registry,
      getFreshObjectInfo: async () => {
        if (change === "before write") w.value = "manual";
        return registry;
      },
      assertTargetStillCurrent: fence,
      beforeChange: () => { writes++; },
      afterChange() {},
      setDirty() {},
      awaitFrontendWidgetFlush: async () => {
        assert.equal(w.value, "new");
        if (change === "during flush") w.value = "manual";
        if (change === "reset during flush") w.value = "old";
      },
    });
    if (change === "none") await run();
    else await assert.rejects(run(), change === "before write" ? /before the write/ : /after writing/);
    assert.equal(writes, change === "before write" ? 0 : 1);
    assert.equal(w.value, change === "none" ? "new" : change === "reset during flush" ? "old" : "manual");
  });
}
