// #1328 — the SHIPPED graph_auto_layout must not mutate the root graph when the
// canvas escapes a subgraph between dry_run and apply. These extract the real
// executor from the panel source and drive it against LiteGraph-shaped doubles.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { computeLayout } from "../../web/js/lib/layout-engine.js";
import {
  boundsAroundNodes,
  groupMemberNodes,
  refreshNodeArea,
  syncGraphNodeAreas,
} from "../../web/js/lib/group-geometry.js";
import {
  SUBGRAPH_INPUT_RAIL_ID,
  SUBGRAPH_OUTPUT_RAIL_ID,
} from "../../web/js/lib/subgraph-scope.js";
import {
  bindAutoLayoutGraph,
  clearAutoLayoutScope,
} from "../../web/js/lib/auto-layout-scope.js";

const panelPath = fileURLToPath(new URL("../../web/js/comfyui-mcp-panel.js", import.meta.url));
const panelSrc = readFileSync(panelPath, "utf8");

const grab = (re, what) => {
  const m = panelSrc.match(re);
  assert.ok(m, `could not locate ${what} in panel source`);
  return m[0];
};

const autoLayoutSrc = grab(
  / {2}graph_auto_layout\(\{[\s\S]*?\n {2}\},/,
  "graph_auto_layout",
);
const setGroupBoundsSrc = grab(
  /\nfunction setGroupBounds\(group, \[x, y, w, h\]\) \{[\s\S]*?\n\}/,
  "setGroupBounds",
);

function posOf(n) {
  return [n.pos[0], n.pos[1]];
}

function node(id, pos = [id * 40, id * 15]) {
  return {
    id,
    type: "CLIPTextEncode",
    pos: [...pos],
    size: [200, 80],
    flags: {},
  };
}

function attachGraphApi(graph) {
  graph.getNodeById = (id) => (graph._nodes ?? []).find((n) => n.id === Number(id)) ?? null;
  graph.links = graph.links ?? {};
  graph._groups = graph._groups ?? [];
  graph.beforeChange = graph.beforeChange ?? (() => {});
  graph.afterChange = graph.afterChange ?? (() => {});
  graph.setDirtyCanvas = graph.setDirtyCanvas ?? (() => {});
  return graph;
}

function fixture() {
  const inner = [node(1, [10, 10]), node(2, [20, 80]), node(3, [30, 160])];
  const sub = attachGraphApi({
    name: "inner",
    _nodes: inner,
    inputNode: { id: SUBGRAPH_INPUT_RAIL_ID, pos: [0, 0] },
    outputNode: { id: SUBGRAPH_OUTPUT_RAIL_ID, pos: [400, 0] },
  });
  const rootNodes = [node(64, [100, 100]), node(65, [400, 100]), node(66, [700, 100])];
  const owner = { id: 121, type: "SubgraphNode", title: "Pack", pos: [1000, 100], size: [200, 120], flags: {}, subgraph: sub };
  const root = attachGraphApi({ _nodes: [...rootNodes, owner] });
  let canvasGraph = sub;
  const canvas = {
    get graph() {
      return canvasGraph;
    },
    setGraph(g) {
      canvasGraph = g;
    },
    setDirty() {},
  };
  return { inner, sub, root, owner, rootNodes, canvas };
}

function resolveNode(graph, id) {
  const n = graph.getNodeById(id);
  if (!n) throw new Error(`No node with id ${id} in the current graph`);
  return n;
}

function realAutoLayout(getGraphCtx) {
  return new Function(
    "getGraphCtx",
    "bindAutoLayoutGraph",
    "syncGraphNodeAreas",
    "SUBGRAPH_INPUT_RAIL_ID",
    "SUBGRAPH_OUTPUT_RAIL_ID",
    "resolveNode",
    "groupMemberNodes",
    "computeLayout",
    "boundsAroundNodes",
    "refreshNodeArea",
    `"use strict";
     ${setGroupBoundsSrc}
     const executors = { ${autoLayoutSrc} };
     return executors.graph_auto_layout;`,
  )(
    getGraphCtx,
    bindAutoLayoutGraph,
    syncGraphNodeAreas,
    SUBGRAPH_INPUT_RAIL_ID,
    SUBGRAPH_OUTPUT_RAIL_ID,
    resolveNode,
    groupMemberNodes,
    computeLayout,
    boundsAroundNodes,
    refreshNodeArea,
  );
}

test.beforeEach(() => {
  clearAutoLayoutScope();
});

test("#1328 dry_run and apply both target the subgraph; an escaped canvas does not move root nodes", () => {
  const { inner, sub, root, owner, rootNodes, canvas } = fixture();
  const rootBefore = new Map(root._nodes.map((n) => [n.id, posOf(n)]));
  const innerBefore = new Map(inner.map((n) => [n.id, posOf(n)]));

  let viewing = sub;
  const layout = realAutoLayout(() => ({
    graph: viewing,
    rootGraph: root,
    canvas,
  }));

  const dry = layout({ mode: "flow_horizontal", groups: "ignore", dry_run: true });
  assert.equal(dry.applied, false);
  assert.equal(dry.viewing.scope, "subgraph");
  assert.equal(dry.viewing.owner_node_id, 121);
  assert.equal(dry.moved.length, 3);
  assert.deepEqual(
    dry.moved.map((m) => m.node_id).sort((a, b) => a - b),
    [1, 2, 3],
  );
  for (const n of inner) assert.deepEqual(posOf(n), innerBefore.get(n.id), "dry_run must not move inner nodes");
  for (const n of root._nodes) assert.deepEqual(posOf(n), rootBefore.get(n.id), "dry_run must not move root nodes");

  // The reported bug: the canvas has escaped to root by the time apply runs.
  viewing = root;
  const applied = layout({ mode: "flow_horizontal", groups: "ignore", dry_run: false });
  assert.equal(applied.applied, true);
  assert.equal(applied.viewing.scope, "subgraph");
  assert.equal(applied.viewing.owner_node_id, 121);
  assert.deepEqual(
    applied.moved.map((m) => m.node_id).sort((a, b) => a - b),
    [1, 2, 3],
    "apply must return inner ids, not the root set that includes owner 121",
  );
  for (const n of rootNodes) {
    assert.deepEqual(posOf(n), rootBefore.get(n.id), `root node ${n.id} must stay put`);
  }
  assert.deepEqual(posOf(owner), rootBefore.get(owner.id), "the subgraph owner node on root must stay put");
  const innerMoved = inner.some((n) => JSON.stringify(posOf(n)) !== JSON.stringify(innerBefore.get(n.id)));
  assert.equal(innerMoved, true, "inner nodes must actually be rearranged");
  assert.equal(canvas.graph, sub, "apply must walk the canvas back into the subgraph");
});

test("#1328 apply without a prior subgraph capture still layouts a live subgraph", () => {
  const { inner, sub, root, canvas } = fixture();
  const layout = realAutoLayout(() => ({ graph: sub, rootGraph: root, canvas }));
  const applied = layout({ mode: "flow_horizontal", groups: "ignore" });
  assert.equal(applied.applied, true);
  assert.equal(applied.viewing.scope, "subgraph");
  assert.equal(applied.moved.length, inner.length);
});

test("#1328 a root-only apply with no captured subgraph still rearranges the root", () => {
  const { root, canvas } = fixture();
  const before = new Map(root._nodes.map((n) => [n.id, posOf(n)]));
  const layout = realAutoLayout(() => ({ graph: root, rootGraph: root, canvas }));
  const applied = layout({ mode: "flow_horizontal", groups: "ignore" });
  assert.equal(applied.applied, true);
  assert.deepEqual(applied.viewing, { scope: "root" });
  assert.ok(applied.moved.some((m) => m.node_id === 121), "root layout includes the subgraph owner node");
  const moved = root._nodes.some((n) => JSON.stringify(posOf(n)) !== JSON.stringify(before.get(n.id)));
  assert.equal(moved, true);
});

test("#1957 group re-fit excludes a pinned outlier so the box cannot swallow the canvas", () => {
  // Compact group at x=2000 with one PINNED member. Layout with anchor:"origin"
  // moves the unpinned members to the origin and honestly skips the pin.
  // Unfixed re-fit then wrapped the pin (still at 2000) AND the moved members
  // into a ~2000px band that swallowed the unrelated node sitting in between.
  const a = node(1, [2000, 0]);
  const b = node(2, [2000, 150]);
  const pinned = node(3, [2000, 300]);
  pinned.flags = { pinned: true };
  const outsider = node(4, [1000, 80]);
  const g = {
    id: 10,
    title: "Sampler",
    _bounding: boundsAroundNodes([a, b, pinned]),
    recomputeInsideNodes() {},
  };
  const graph = attachGraphApi({
    _nodes: [a, b, pinned, outsider],
    _groups: [g],
    links: { 1: { origin_id: 1, target_id: 2 } },
  });
  const canvas = { graph, setGraph() {}, setDirty() {} };
  const layout = realAutoLayout(() => ({ graph, rootGraph: graph, canvas }));

  const beforeMembers = groupMemberNodes(graph, g).map((n) => n.id).sort((x, y) => x - y);
  assert.deepEqual(beforeMembers, [1, 2, 3], "the fixture starts as a compact group, not a canvas-wide band");
  assert.equal(groupMemberNodes(graph, g).some((n) => n.id === 4), false, "the in-between node is not yet a member");

  const opts = { node_ids: [1, 2, 3], mode: "flow_horizontal", groups: "preserve", anchor: "origin" };
  const dry = layout({ ...opts, dry_run: true });
  const dryBox = dry.groups?.find((row) => row.group_id === 10);
  assert.ok(dryBox, "preserve mode reports the group");
  assert.deepEqual(dryBox.re_fit_excluded_pinned, [3]);
  assert.ok(
    dryBox.bounds[2] < 800,
    `dry_run re-fit must not span the pinned outlier at x=2000; got width ${dryBox.bounds[2]}`,
  );

  const applied = layout(opts);
  const box = applied.groups?.find((row) => row.group_id === 10);
  assert.ok(box);
  assert.deepEqual(box.re_fit_excluded_pinned, [3]);
  assert.ok(
    box.bounds[2] < 800,
    `applied re-fit must not keep the ~2000px band; got width ${box.bounds[2]}`,
  );
  const afterIds = groupMemberNodes(graph, g).map((n) => n.id);
  assert.ok(!afterIds.includes(4), "an unrelated node must not be swallowed by re-fit");
  assert.ok(!afterIds.includes(3), "the skipped pinned outlier is no longer a geometric member");
  assert.ok(afterIds.includes(1) && afterIds.includes(2), "moved unpinned members stay in the group");
  assert.ok(applied.skipped?.some((s) => s.node_id === 3 && s.reason === "pinned"));
});

test("#1328 apply refuses rather than writing root when the subgraph node count drifted", () => {
  const { inner, sub, root, rootNodes, canvas } = fixture();
  const originals = inner.slice();
  const rootBefore = new Map(root._nodes.map((n) => [n.id, posOf(n)]));
  const innerBefore = new Map(originals.map((n) => [n.id, posOf(n)]));
  let viewing = sub;
  const layout = realAutoLayout(() => ({ graph: viewing, rootGraph: root, canvas }));
  layout({ mode: "flow_horizontal", groups: "ignore", dry_run: true });
  sub._nodes.push(node(99, [50, 50]));
  viewing = root;
  assert.throws(
    () => layout({ mode: "flow_horizontal", groups: "ignore" }),
    /Nothing was moved/,
  );
  for (const n of rootNodes) assert.deepEqual(posOf(n), rootBefore.get(n.id));
  for (const n of originals) assert.deepEqual(posOf(n), innerBefore.get(n.id));
});

/** The boxes as drawn: the title bar lies above `pos`, and a node grows to what it needs. */
const drawn = (n) => {
  const top = n.constructor.title_mode === 1 ? 0 : 30;
  if (n.flags.collapsed) return { x: n.pos[0], y: n.pos[1] - 30, w: 80, h: 30 };
  let needs = n.size;
  try { needs = n.computeSize?.() ?? n.size; } catch { /* its own bug */ }
  return { x: n.pos[0], y: n.pos[1] - top, w: Math.max(n.size[0], needs[0]), h: Math.max(n.size[1], needs[1]) + top };
};

test("arranged nodes keep a clear gap, title bars and grown text boxes included", () => {
  class NoTitle { static title_mode = 1; }
  for (const mode of ["flow_horizontal", "flow_vertical", "grid"]) {
    const nodes = [1, 2, 3, 4, 5, 6].map((id) => node(id, [100, 100]));
    nodes[1].computeSize = () => [260, 300]; // a text box that hasn't been drawn yet
    nodes[2].flags = { collapsed: true };
    nodes[2].boundingRect = new Float64Array([100, 70, 80, 30]);
    nodes[3].computeSize = () => { throw new Error("a node pack's bug"); };
    nodes[4] = Object.assign(new NoTitle(), nodes[4]);
    // 1 feeds the others, so they all share a column (or a row).
    const links = Object.fromEntries([2, 3, 4, 5, 6].map((id) => [id, { origin_id: 1, target_id: id }]));
    const graph = attachGraphApi({ _nodes: nodes, links });
    realAutoLayout(() => ({ graph, rootGraph: graph, canvas: { graph } }))({ mode, groups: "ignore" });
    const boxes = nodes.map(drawn);
    for (const [i, a] of boxes.entries()) {
      for (const b of boxes.slice(i + 1)) {
        const apart = Math.max(b.x - a.x - a.w, a.x - b.x - b.w, b.y - a.y - a.h, a.y - b.y - b.h);
        assert.ok(apart >= 30, `${mode}: ${JSON.stringify([a, b])} are ${apart} apart`);
      }
    }
  }
});

test("arranging in place leaves the first node where it was, and a given anchor is its position", () => {
  const arrange = (anchor) => {
    const graph = attachGraphApi({ _nodes: [node(1, [70, 90]), node(2, [500, 300])], links: { 1: { origin_id: 1, target_id: 2 } } });
    realAutoLayout(() => ({ graph, rootGraph: graph, canvas: { graph } }))({ groups: "ignore", ...(anchor ? { anchor } : {}) });
    return graph._nodes[0].pos;
  };
  assert.deepEqual([arrange(), arrange("origin"), arrange([10, 20])], [[70, 90], [0, 0], [10, 20]]);
});
