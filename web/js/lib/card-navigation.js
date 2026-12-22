// Only these view operations are available to a card. A component cannot
// supply a command name, a URL to open or arbitrary executor arguments.
const NODE_ID = /^(?:-?\d+(?::\d+)*|[A-Za-z_][A-Za-z0-9_-]*)$/;
const nodeId = id => Number.isSafeInteger(id) ||
  (typeof id === "string" && id.length <= 200 && NODE_ID.test(id));
const zoom = scale => Number.isFinite(scale) && scale > 0.05 && scale <= 4;

export function validNavigationAction(action) {
  if (!action || typeof action !== "object" || Array.isArray(action)) return false;
  const only = (...keys) => Object.keys(action).every(k => k === "kind" || keys.includes(k));
  switch (action.kind) {
    case "center_on_node":
      return only("node_id", "select", "scale") && nodeId(action.node_id) &&
        (action.select === undefined || typeof action.select === "boolean") &&
        (action.scale === undefined || zoom(action.scale));
    case "select_nodes":
      return only("node_ids") && Array.isArray(action.node_ids) && action.node_ids.length > 0 &&
        action.node_ids.length <= 30 && action.node_ids.every(nodeId);
    case "fit": return only();
    case "zoom": return only("scale") && zoom(action.scale);
    case "enter_subgraph": return only("node_id") && nodeId(action.node_id);
    default: return false;
  }
}

// A2UI Text is plain text. Recognize just [label](node:id), leaving all
// other links and markup literal. Never mount an agent-supplied href.
export function inlineNodeParts(text) {
  if (typeof text !== "string" || !text.includes("](node:")) return null;
  const parts = [];
  let offset = 0;
  for (const match of text.matchAll(/\[([^\]\n\r]{1,200})\]\(node:([^()\s]{1,200})\)/g)) {
    const [, label, id] = match;
    if (!nodeId(id) || !label.trim()) continue;
    if (match.index > offset) parts.push(text.slice(offset, match.index));
    parts.push({ label, action: { kind: "center_on_node", node_id: id, select: true } });
    offset = match.index + match[0].length;
  }
  if (parts.length === 0) return null;
  if (offset < text.length) parts.push(text.slice(offset));
  return parts;
}

// Only the live record that created the controls can reuse them on repaint.
// Persisted history carries no authority over another workflow. Use opaque
// identities so the card does not keep the workflow or its nodes alive.
export function createCardNavigator(readView, commands) {
  const bindings = new WeakMap();
  return function bind(record, replay, action) {
    if (!validNavigationAction(action)) return null;
    const ids = action.node_ids ?? (action.node_id == null ? [] : [action.node_id]);
    const view = readView();
    if (!view?.workflow || !view.graph) return null;
    let binding = bindings.get(record);
    if (!binding) {
      if (replay) return null;
      binding = { workflow: view.workflow, graph: view.graph, nodes: new Map() };
      bindings.set(record, binding);
    }
    const sameView = v => v?.workflow === binding.workflow && v.graph === binding.graph;
    if (!sameView(view)) return null;
    for (const id of ids) {
      const key = String(id);
      const identity = view.nodeIdentity(id);
      if (!binding.nodes.has(key)) binding.nodes.set(key, identity);
      if (!identity || identity !== binding.nodes.get(key)) return null;
    }
    return () => {
      const now = readView();
      if (!sameView(now) || ids.some(id => now.nodeIdentity(id) !== binding.nodes.get(String(id)))) {
        throw new Error("This card belongs to a different graph or node.");
      }
      switch (action.kind) {
        case "center_on_node": {
          const { node_id, scale } = action;
          commands.graph_canvas({ action: "center_on_node", node_id, scale });
          if (action.select) commands.graph_select_nodes({ node_ids: [node_id] });
          return;
        }
        case "select_nodes": return commands.graph_select_nodes({ node_ids: ids });
        // Older frontends cannot cancel an in-flight fit. Its final frames
        // would overwrite a following zoom or move an unrelated subgraph.
        case "fit": return commands.graph_canvas({ action: "fit", animate: false });
        case "zoom": return commands.graph_canvas({ action: "zoom", scale: action.scale });
        case "enter_subgraph": return commands.graph_enter_subgraph({ node_id: action.node_id });
      }
    };
  };
}
