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
 * @returns {Array<object>} one entry per change, in graph order. Moves, resizes and
 *   recolors are left out, because nothing about the result depends on them.
 */
export function diffTurn(before, after, liveNode = () => null) {
  const out = [];
  if (!before || !after) return out;
  const was = scopes(before);
  for (const [graphId, now] of scopes(after)) {
    const old = was.get(graphId);
    if (old) diffScope(graphId, old, now, liveNode, out);
  }
  return out;
}

function diffScope(graphId, old, now, liveNode, out) {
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
    diffWidgets(p.widgets_values, c.widgets_values, safely(() => liveNode(graphId, id)), (more) =>
      push("value", c, more),
    );
  }

  // One entry per input socket, so moving a wire is one change and not two. Wires that
  // came or went with a node are part of that node's own entry.
  const wires = (g) => {
    const m = new Map();
    for (const raw of g.links || []) {
      const l = readLink(raw);
      m.set(`${l.to}:${l.toSlot}`, l);
    }
    return m;
  };
  const PW = wires(old), CW = wires(now);
  const stayed = (id) => P.has(id) && C.has(id);
  for (const key of new Set([...PW.keys(), ...CW.keys()])) {
    const p = PW.get(key), c = CW.get(key);
    if (p && c && p.from === c.from && p.fromSlot === c.fromSlot) continue;
    const l = c || p;
    if (!stayed(l.to) || (!c && !stayed(l.from)) || (c && !P.has(c.from))) continue;
    const target = C.get(l.to), input = target.inputs?.[l.toSlot];
    // The input tells two wires into the same node apart.
    const name = input?.label || input?.name;
    push(c ? "connected" : "disconnected", target, {
      from: title(C.get(l.from)),
      ...(name ? { node: `${title(target)} › ${name}` } : {}),
    });
  }
}

function diffWidgets(pv, cv, live, push) {
  if (same(pv, cv) || !pv || !cv || typeof pv !== "object" || typeof cv !== "object") return;
  // A seed ComfyUI re-rolls on every run is not something the agent did.
  const rolled = new Set(
    controlAfterGenerateEntries(live)
      .filter((e) => e.mode !== "fixed")
      .map((e) => e.widget),
  );
  for (const key of new Set([...Object.keys(pv), ...Object.keys(cv)])) {
    const from = pv[key], to = cv[key];
    if (same(from, to)) continue;
    if ((from && typeof from === "object") || (to && typeof to === "object")) continue; // preview blobs
    // An array is positional, so its key needs the live widget to become a name.
    const widget = Array.isArray(cv) ? live?.widgets?.[key]?.name : key;
    if (typeof widget !== "string" || !widget || rolled.has(widget)) continue;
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

function drawMarks(ctx, canvas) {
  if (!shown?.changes.length || !shown.isCurrent()) return;
  const scale = canvas.ds?.scale || 1;
  // Text and strokes hold a readable size as the view zooms out, up to a point.
  const u = 1 / Math.min(1, Math.max(0.4, scale));
  ctx.save();
  for (const [node, lines] of marksFor(shown.changes, canvas.graph)) {
    const head = globalThis.LiteGraph?.NODE_TITLE_HEIGHT ?? 30;
    const box = node.boundingRect;
    const [x, y, w, h] = box?.[2]
      ? box
      : [node.pos[0], node.pos[1] - head, node.size[0], node.flags?.collapsed ? head : node.size[1] + head];
    const gap = 4 * u;
    ctx.strokeStyle = OUTLINE;
    ctx.lineWidth = 2 * u;
    ctx.beginPath();
    ctx.roundRect(x - gap, y - gap, w + gap * 2, h + gap * 2, 10);
    ctx.stroke();
    if (!lines.length || scale < 0.3) continue;

    // The tag sits above the node, so it also shows where nodes are HTML drawn over the canvas.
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
    ctx.fillStyle = TAG;
    ctx.beginPath();
    ctx.roundRect(x - gap, top, tw, th, 6 * u);
    ctx.fill();
    ctx.fillStyle = "#fff";
    text.forEach((t, i) => ctx.fillText(t, x - gap + pad, top + pad / 2 + row * (i + 0.5)));
  }
  ctx.restore();
}
