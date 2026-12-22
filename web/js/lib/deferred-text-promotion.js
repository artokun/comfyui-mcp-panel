// #1716. An exposed, per-instance prompt has a single writable text field on
// the host. The wire inside the definition must come from that host input,
// never from another node. Never enter the subgraph to perform this edit.
import { promotedValueScope, resolvePromotedInnerTarget } from "./widget-write.js";

function textRoute(host, name, resolveSource) {
  const graph = host.subgraph;
  if (!graph) return null;
  const { target } = resolvePromotedInnerTarget(host, name, resolveSource);
  if (!target) return null;
  const { node, widget, input, parentWidget, parentWidgets } = target;
  if (promotedValueScope(host, input) !== "instance" || input.link != null ||
      input.type !== "STRING" || node.subgraph || parentWidgets?.length !== 1 ||
      parentWidget !== host.widgets?.find(w => w.name === name) || parentWidget === widget ||
      host.widgets.filter(w => w.name === name).length !== 1) return null;

  // Keep this list narrow. These two core widgets edit raw text. Neither
  // needs a callback, a companion field, or a queue hook.
  const clip = node.type === "CLIPTextEncode" && widget.name === "text";
  if (!clip && !(node.type === "PrimitiveStringMultiline" && widget.name === "value")) return null;
  if (widget.type !== "customtext" || parentWidget.type !== "customtext" ||
      typeof widget.value !== "string" || typeof parentWidget.value !== "string" ||
      typeof widget.callback === "function" || typeof widget.beforeQueued === "function" ||
      typeof widget.afterQueued === "function" || widget.linkedWidgets?.length ||
      typeof widget.options?.values === "function" ||
      (!clip && typeof widget.serializeValue === "function")) return null;

  const slot = input._subgraphSlot;
  if (!slot || slot.type !== "STRING" || slot.linkIds?.length !== 1) return null;
  const link = graph.getLink?.(slot.linkIds[0]);
  const inner = node.inputs?.[link?.target_slot];
  if (!link || String(link.origin_id) !== "-10" ||
      graph.inputs?.[link.origin_slot] !== slot || String(link.target_id) !== String(node.id) ||
      !inner || inner.link !== link.id || inner.type !== "STRING" ||
      (inner.widget?.name ?? inner.name) !== widget.name) return null;

  return [graph, input, input.widgetId, slot, link, link.id, node, node.id, node.type, inner,
    widget, widget.name, widget.value, widget.serializeValue, parentWidget];
}

// Re-resolve the same route at drain time and at the final write boundary.
// Reusing a name, a node id or even the previous text cannot rebind a receipt.
export function captureDeferredTextPromotion(host, name, resolveSource) {
  try {
    const original = textRoute(host, name, resolveSource);
    if (!original) return null;
    return () => {
      try {
        const current = textRoute(host, name, resolveSource);
        return !!current && original.every((value, i) => value === current[i]);
      } catch {
        return false;
      }
    };
  } catch {
    return null;
  }
}
