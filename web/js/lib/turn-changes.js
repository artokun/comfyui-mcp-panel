// What an agent turn did to the graph, and how that is shown on the canvas.
//
// The panel already takes a restore point before a turn. This compares it with the
// graph the turn left behind, so the person can see the result on the nodes themselves
// and choose to keep it or go back.
//
// No LiteGraph and no DOM at import time: the comparison works on serialized graphs, and
// the drawing only touches the canvas object it is handed.
import { tr } from "./i18n.js";
import { controlAfterGenerateEntries } from "./control-after-generate.js";
import { redactWidgetValue } from "./widget-secret-redaction.js";

/** Commands that only look at the graph, or move the view. They never earn a card. */
const READS = new Set([
  "graph_canvas",
  "graph_enter_subgraph",
  "graph_exit_subgraph",
  "graph_find_nodes",
  "graph_get_errors",
  "graph_get_state",
  "graph_get_subgraph",
  "graph_get_virtual_types",
  "graph_outline",
  "graph_query",
  "graph_run",
  "graph_screenshot",
  "graph_serialize",
]);
export const commandEditsGraph = (cmd) =>
  typeof cmd === "string" && cmd.startsWith("graph_") && !READS.has(cmd);

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// The root graph writes links as arrays; subgraph definitions write them as objects.
const readLink = (l) =>
  Array.isArray(l)
    ? { from: l[1], fromSlot: l[2], to: l[3], toSlot: l[4] }
    : { from: l?.origin_id, fromSlot: l?.origin_slot, to: l?.target_id, toSlot: l?.target_slot };

/** Every graph inside a serialized workflow: the root (id null) and each subgraph definition. */
function scopes(data) {
  const defs = Array.isArray(data?.definitions?.subgraphs) ? data.definitions.subgraphs : [];
  return new Map([[null, data], ...defs.map((d) => [d.id, d])]);
}

/**
 * @param before  serialized root graph at the start of the turn
 * @param after   serialized root graph at the end
 * @param liveNode  (graphId, nodeId) => the live node, used to name widgets
 * @returns {Array<object>} one entry per change, in graph order. Changes the list has no
 *   own words for end it as one `layout` entry, one `other` entry, or both, so an empty
 *   list means that nothing changed. Going back relies on that.
 */
export function diffTurn(before, after, liveNode = () => null) {
  const out = [];
  if (!before || !after) return out;
  const was = scopes(before);
  const rest = { layout: false, other: false };
  for (const [graphId, now] of scopes(after)) {
    const old = was.get(graphId);
    if (old) diffScope(graphId, old, now, liveNode, out, rest);
  }
  for (const kind of ["layout", "other"]) if (rest[kind]) out.push({ kind, graphId: null });
  return out;
}

/**
 * The same saved graph, with the seeds that a run re-rolled taken from `now`. A new seed after
 * a run is nobody's edit. `asQueued` is the graph from just before ComfyUI queued the run: a
 * seed that already differed from `saved` then was typed by someone, so it stays an edit.
 */
export function withRolledSeeds(saved, asQueued, now, liveNode = () => null) {
  const out = structuredClone(saved);
  const fresh = scopes(now), queued = scopes(asQueued);
  for (const [graphId, graph] of scopes(out)) {
    const nodes = new Map((fresh.get(graphId)?.nodes || []).map((n) => [n.id, n]));
    const were = new Map((queued.get(graphId)?.nodes || []).map((n) => [n.id, n]));
    for (const n of graph.nodes || []) {
      const values = nodes.get(n.id)?.widgets_values;
      if (!values || !n.widgets_values) continue;
      const live = safely(() => liveNode(graphId, n.id));
      const rolled = new Set(
        controlAfterGenerateEntries(live)
          .filter((e) => e.mode !== "fixed")
          .map((e) => e.widget),
      );
      for (const key of Object.keys(values)) {
        if (!rolled.has(Array.isArray(values) ? live?.widgets?.[key]?.name : key)) continue;
        if (same(were.get(n.id)?.widgets_values?.[key], n.widgets_values[key])) n.widgets_values[key] = values[key];
      }
    }
  }
  return out;
}

// What a serialized graph holds besides the person's work: the view, counters, versions,
// the panel's own stamp, and what is compared piece by piece below.
const NOT_EDITS = new Set([
  "ds", "frontendVersion", "workflowRendererVersion", "comfyui_mcp", "reroutes", "linkExtensions",
  "id", "version", "revision", "state", "last_node_id", "last_link_id", "definitions", "extra",
  "nodes", "links", "floatingLinks", "groups",
]);
const NODE_LAYOUT = ["pos", "size", "flags", "color", "bgcolor", "shape"];
// `widgets_values_named` is a second copy of `widgets_values`.
const NODE_LISTED = new Set([...NODE_LAYOUT, "id", "order", "mode", "title", "widgets_values", "widgets_values_named"]);
// Wires are compared by their ends, so the numbers a socket keeps for them don't count.
const SOCKET_WIRES = new Set(["link", "links", "linkIds"]);

/** One form for everything that means "not set", with keys in order. */
function tidy(value, skip) {
  if (Array.isArray(value)) return value.map((v) => tidy(v, skip));
  if (ArrayBuffer.isView(value)) return Array.from(value);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (skip?.has(key)) continue;
    // A node's properties belong to the node, so nothing in them is ours to call empty.
    const v = key === "properties" ? value[key] : tidy(value[key], key === "inputs" || key === "outputs" ? SOCKET_WIRES : undefined);
    if (v == null || v === false || (typeof v === "object" && !Object.keys(v).length)) continue;
    out[key] = v;
  }
  return out;
}
const sameSaved = (a, b, skip) => same(tidy(a ?? {}, skip), tidy(b ?? {}, skip));

const pick = (from, keys) => Object.fromEntries(keys.map((key) => [key, from?.[key]]));

/** Groups, reroute dots and the two edge panels of a subgraph. */
const furniture = (g) => ({
  groups: g.groups,
  reroutes: (g.reroutes ?? g.extra?.reroutes ?? []).map(({ id, parentId, pos }) => ({ id, parentId, pos })),
  inputNode: g.inputNode,
  outputNode: g.outputNode,
});
const SCOPE_LISTED = new Set([...NOT_EDITS, "inputNode", "outputNode"]);

/** Wires with one loose end, without their numbers. */
const loose = (g) => (g.floatingLinks ?? []).map((raw) => ({ ...readLink(raw), via: raw?.parentId }));
// The panels at the edges of a subgraph, which a wire can end at but which aren't nodes.
const isEdgePanel = (id) => id === -10 || id === -20;

function diffScope(graphId, old, now, liveNode, out, rest) {
  if (!sameSaved(furniture(old), furniture(now))) rest.layout = true;
  if (!sameSaved(old, now, SCOPE_LISTED) || !sameSaved(old.extra, now.extra, NOT_EDITS)) rest.other = true;
  if (!sameSaved(loose(old), loose(now))) rest.other = true;
  const P = new Map((old.nodes || []).map((n) => [n.id, n]));
  const C = new Map((now.nodes || []).map((n) => [n.id, n]));
  // A node saves its title only when it was renamed. Otherwise use the name shown on the node.
  const title = (n) =>
    String(n?.title || globalThis.LiteGraph?.registered_node_types?.[n?.type]?.title || n?.type || "?");
  const push = (kind, n, more) => out.push({ kind, graphId, nodeId: n.id, node: title(n), ...more });

  for (const [id, n] of C) if (!P.has(id)) push("added", n);
  for (const [id, n] of P) if (!C.has(id)) push("removed", n);
  for (const [id, c] of C) {
    const p = P.get(id);
    if (!p) continue;
    if ((c.mode ?? 0) !== (p.mode ?? 0)) push("mode", c, { from: p.mode ?? 0, to: c.mode ?? 0 });
    if (title(p) !== title(c)) push("title", c, { from: title(p), to: title(c) });
    diffWidgets(p.widgets_values, c.widgets_values, safely(() => liveNode(graphId, id)), rest, (more) =>
      push("value", c, more),
    );
    if (!sameSaved(pick(p, NODE_LAYOUT), pick(c, NODE_LAYOUT))) rest.layout = true;
    if (!sameSaved(p, c, NODE_LISTED)) rest.other = true;
  }

  // One entry per input socket, so moving a wire is one change and not two. Wires that
  // came or went with a node are part of that node's own entry.
  const wires = (g) => {
    const m = new Map();
    const vias = new Map((g.extra?.linkExtensions ?? []).map((x) => [x.id, x.parentId]));
    for (const raw of g.links || []) {
      const l = readLink(raw);
      l.via = vias.get(Array.isArray(raw) ? raw[0] : raw?.id) ?? raw?.parentId;
      m.set(`${l.to}:${l.toSlot}`, l);
    }
    return m;
  };
  const PW = wires(old), CW = wires(now);
  const stayed = (id) => isEdgePanel(id) || (P.has(id) && C.has(id));
  for (const key of new Set([...PW.keys(), ...CW.keys()])) {
    const p = PW.get(key), c = CW.get(key);
    if (p && c && p.from === c.from && p.fromSlot === c.fromSlot) {
      if ((p.via ?? null) !== (c.via ?? null)) rest.layout = true; // through another reroute dot
      continue;
    }
    const l = c || p;
    if (!stayed(l.to) || (!c && !stayed(l.from)) || (c && !stayed(c.from) && !P.has(c.from))) continue;
    if (isEdgePanel(l.to) || isEdgePanel(l.from)) {
      rest.other = true; // a subgraph's own input or output
      continue;
    }
    const target = C.get(l.to), input = target.inputs?.[l.toSlot];
    // The input tells two wires into the same node apart.
    const name = input?.label || input?.name;
    push(c ? "connected" : "disconnected", target, {
      from: title(C.get(l.from)),
      ...(name ? { node: `${title(target)} › ${name}` } : {}),
    });
  }
}

function diffWidgets(pv, cv, live, rest, push) {
  if (same(pv ?? null, cv ?? null)) return;
  if (!pv || !cv || typeof pv !== "object" || typeof cv !== "object") {
    rest.other = true;
    return;
  }
  for (const key of new Set([...Object.keys(pv), ...Object.keys(cv)])) {
    const from = pv[key], to = cv[key];
    if (same(from, to)) continue;
    // An array is positional, so its key needs the live widget to become a name.
    const widget = Array.isArray(cv) ? live?.widgets?.[key]?.name : key;
    // A list or a table has no short form, and a value without a name says nothing.
    if ((from && typeof from === "object") || (to && typeof to === "object") || typeof widget !== "string" || !widget) {
      rest.other = true;
      continue;
    }
    push({ widget, from: redactWidgetValue(widget, from), to: redactWidgetValue(widget, to), raw: to });
  }
}

const safely = (fn) => {
  try {
    return fn() ?? null;
  } catch {
    return null;
  }
};

const short = (v, max) => {
  const s = String(v ?? "").replace(/\s+/g, " ").trim();
  if (!s) return tr("turn_changes.empty", "empty");
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};
const modeName = (m) =>
  m === 2
    ? tr("turn_changes.muted", "muted")
    : m === 4
      ? tr("turn_changes.bypassed", "bypassed")
      : tr("turn_changes.active", "active");

/** One plain line for the card in the chat. */
export function describeChange(c) {
  switch (c.kind) {
    case "added":
      return tr("turn_changes.added_node", "Added {node}", { node: c.node });
    case "removed":
      return tr("turn_changes.removed_node", "Removed {node}", { node: c.node });
    case "title":
      return tr("turn_changes.renamed", "Renamed {from} to {to}", { from: c.from, to: c.to });
    case "mode":
      return tr("turn_changes.node_from_to", "{node}: {from} → {to}", {
        node: c.node, from: modeName(c.from), to: modeName(c.to),
      });
    case "connected":
      return tr("turn_changes.connected", "Connected {from} to {node}", { from: c.from, node: c.node });
    case "layout":
      return tr("turn_changes.layout_changed", "Layout changed");
    case "other":
      return tr("turn_changes.other_changes", "Other changes");
    case "disconnected":
      return tr("turn_changes.disconnected", "Disconnected {from} from {node}", { from: c.from, node: c.node });
    default:
      return tr("turn_changes.value_from_to", "{node}: {widget} {from} → {to}", {
        node: c.node, widget: c.widget, from: short(c.from, 40), to: short(c.to, 40),
      });
  }
}

// ---- on the canvas ----------------------------------------------------------

/** The marks now on the canvas, or null. `isCurrent` says whether their workflow is the open one. */
let shown = null;
const hooked = new WeakSet();

export function showTurnMarks(canvas, changes, isCurrent) {
  shown = { changes: changes.filter((c) => c.kind !== "removed"), isCurrent };
  hook(canvas);
  redraw(canvas);
}
export function clearTurnMarks(canvas) {
  shown = null;
  redraw(canvas);
}
const redraw = (canvas) => safely(() => canvas?.setDirty?.(true, true));

function hook(canvas) {
  if (!canvas || hooked.has(canvas)) return;
  hooked.add(canvas);
  const prior = canvas.onDrawForeground;
  canvas.onDrawForeground = function (ctx, ...rest) {
    const result = prior?.call(this, ctx, ...rest);
    // A mark must never be the reason the canvas stops drawing.
    safely(() => drawMarks(ctx, this));
    return result;
  };
}

/** Is this change still what the node shows? Undoing or editing by hand retires the mark. */
function stillTrue(c, node) {
  if (c.kind === "value") return same(node.widgets?.find((w) => w.name === c.widget)?.value, c.raw);
  if (c.kind === "mode") return (node.mode ?? 0) === c.to;
  return true;
}

/** Group the current marks by node for the graph on screen. Exported for tests. */
export function marksFor(changes, graph) {
  const here = graph?.isRootGraph === false || graph?.rootGraph && graph.rootGraph !== graph ? graph.id : null;
  const byNode = new Map();
  const add = (node, line) => {
    if (!byNode.has(node)) byNode.set(node, []);
    if (line) byNode.get(node).push(line);
  };
  for (const c of changes) {
    if (c.graphId === here) {
      const node = graph.getNodeById?.(c.nodeId);
      if (!node || !stillTrue(c, node)) continue;
      if (c.kind === "added") add(node, tr("turn_changes.added", "Added"));
      else if (c.kind === "value") {
        // A prompt has no room for both versions above a node. The card in the chat has them.
        const long = String(c.from ?? "").length > 20 || String(c.to ?? "").length > 20;
        add(node, long ? `${c.widget} → ${short(c.to, 60)}` : `${c.widget}  ${short(c.from, 20)} → ${short(c.to, 20)}`);
      }
      else if (c.kind === "mode") add(node, `${modeName(c.from)} → ${modeName(c.to)}`);
      else add(node, null);
    } else if (c.graphId !== null) {
      // Changed inside a subgraph: point at the node that holds it.
      for (const node of graph._nodes ?? graph.nodes ?? []) if (node.type === c.graphId) add(node, null);
    }
  }
  return byNode;
}

const OUTLINE = "#0b8ce9", TAG = "#123f60", MAX_LINES = 4;

function fit(ctx, line, room) {
  if (ctx.measureText(line).width <= room) return line;
  let n = line.length;
  while (n > 1 && ctx.measureText(`${line.slice(0, n)}…`).width > room) n--;
  return `${line.slice(0, n).trimEnd()}…`;
}

function titleTag(ctx, line, x, y, w, head, u) {
  // As large as the title bar allows, smaller where it would hide the title of a small node,
  // and never over the dot at the left.
  const font = (px) => { ctx.font = `500 ${px}px Inter, system-ui, sans-serif`; };
  let size = Math.min(12 * u, head * 0.6);
  font(size);
  size = Math.min(size, Math.max(head * 0.4, (size * w * 0.4) / (ctx.measureText(line).width + size * 1.2)));
  font(size);
  const pad = size * 0.6, edge = head * 0.1;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  const text = fit(ctx, line, w - head - edge - pad * 2);
  const tw = ctx.measureText(text).width + pad * 2;
  ctx.fillStyle = TAG;
  ctx.beginPath();
  ctx.roundRect(x + w - edge - tw, y + edge, tw, head - edge * 2, size / 2);
  ctx.fill();
  ctx.fillStyle = "#fff";
  ctx.fillText(text, x + w - edge - tw + pad, y + head / 2);
}

function drawMarks(ctx, canvas) {
  if (!shown?.changes.length || !shown.isCurrent()) return;
  const scale = canvas.ds?.scale || 1;
  // Text and strokes hold a readable size as the view zooms out, up to a point.
  const u = 1 / Math.min(1, Math.max(0.4, scale));
  const head = globalThis.LiteGraph?.NODE_TITLE_HEIGHT ?? 30;
  const boxOf = (node) =>
    node.boundingRect?.[2]
      ? node.boundingRect
      : [node.pos[0], node.pos[1] - head, node.size[0], node.flags?.collapsed ? head : node.size[1] + head];
  ctx.save();
  for (const [node, lines] of marksFor(shown.changes, canvas.graph)) {
    const [x, y, w, h] = boxOf(node);
    const gap = 4 * u;
    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = 2 * u;
    ctx.beginPath();
    ctx.roundRect(x - gap, y - gap, w + gap * 2, h + gap * 2, 10);
    ctx.stroke();
    if (!lines.length || scale < 0.3) continue;

    // One line goes on the node's own title bar, at the right, where it can cover nothing else.
    // Nodes drawn as HTML lie over the canvas and would hide it there, so it goes above them.
    if (lines.length === 1 && !globalThis.LiteGraph?.vueNodesMode) {
      titleTag(ctx, lines[0], x, y, w, head, u);
      continue;
    }
    const listed = lines.length > MAX_LINES
      ? [...lines.slice(0, MAX_LINES - 1), tr("turn_changes.more", "+{n} more", { n: lines.length - MAX_LINES + 1 })]
      : lines;
    const row = 17 * u, pad = 8 * u;
    ctx.font = `500 ${12 * u}px Inter, system-ui, sans-serif`;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    // Stay above this node instead of covering the one beside it.
    const room = Math.max(w + gap * 2, 150 * u) - pad * 2;
    const text = listed.map((line) => fit(ctx, line, room));
    const tw = Math.max(...text.map((t) => ctx.measureText(t).width)) + pad * 2;
    const th = row * text.length + pad;
    const top = y - gap * 2 - th;
    // Several lines go above the node, unless another node is there. Under HTML nodes the tag
    // can't cover one.
    const left = x - gap;
    const covers = (other) => {
      const [ox, oy, ow, oh] = boxOf(other);
      return other !== node && left < ox + ow && left + tw > ox && top < oy + oh && top + th > oy;
    };
    if (!globalThis.LiteGraph?.vueNodesMode && (canvas.graph._nodes ?? []).some(covers)) {
      titleTag(ctx, tr("turn_changes.count", { one: "{count} change", other: "{count} changes" }, { count: lines.length }), x, y, w, head, u);
      continue;
    }
    ctx.fillStyle = TAG;
    ctx.beginPath();
    ctx.roundRect(x - gap, top, tw, th, 6 * u);
    ctx.fill();
    ctx.fillStyle = "#fff";
    text.forEach((t, i) => ctx.fillText(t, x - gap + pad, top + pad / 2 + row * (i + 0.5)));
  }
  ctx.restore();
}
