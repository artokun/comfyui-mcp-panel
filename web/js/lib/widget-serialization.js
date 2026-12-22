// artokun/comfyui-mcp#2360. A DOM value can agree with a write even though
// the workflow and prompt serializers both still read private state. Only
// sample extension hooks on explicit request. Never build or queue a graph.
import { withTimeout } from "./bounded-step.js";

const UNKNOWN = Symbol("unavailable");
const scalar = (value) =>
  typeof value === "string" || typeof value === "boolean" || Number.isFinite(value);

async function sample(read) {
  try {
    return await withTimeout(Promise.resolve(read()), 250, () => UNKNOWN);
  } catch {
    return UNKNOWN;
  }
}

function compare(observed, set) {
  if (observed === UNKNOWN) return "unknown";
  if (observed === undefined) return "omitted";
  if (observed === set.value) return "matched";
  if (scalar(set.previous) && observed === set.previous) return "previous";
  return "different";
}

function workflowValue(saved, node, widget, set) {
  if (saved === UNKNOWN || !saved || typeof saved !== "object") return "unknown";
  if (saved.id != null && String(saved.id) !== String(node.id)) return "unknown";
  const values = saved.widgets_values;
  const named = saved.widgets_values_named;
  const observations = [];
  if (Array.isArray(values)) {
    // LiteGraph skips serialize:false rows when numbering workflow slots.
    const stored = node.widgets.filter((w) => w.serialize !== false);
    const index = stored.indexOf(widget);
    if (index !== -1) {
      if (stored.length !== values.length) return "unknown";
      observations.push(compare(values[index], set));
    }
  } else if (values && Object.hasOwn(values, widget.name)) {
    observations.push(compare(values[widget.name], set));
  }
  if (named && Object.hasOwn(named, widget.name)) observations.push(compare(named[widget.name], set));
  if (new Set(observations).size > 1) return "conflict";
  return observations[0] ?? "omitted";
}

async function promptValue(node, widget, set) {
  // Virtual nodes and LiteGraph NEVER (2) / BYPASS (4) have no prompt entry.
  if (node.isVirtualNode || node.mode === 2 || node.mode === 4) return "omitted";
  if (node.inputs?.some((input) => input.link != null &&
      (input.name === widget.name || input.widget?.name === widget.name))) return "linked";
  if (widget.options?.serialize === false) return "omitted";
  // The prompt uses the actual index, including non-persistent rows.
  const index = node.widgets.indexOf(widget);
  const value = await sample(() => typeof widget.serializeValue === "function"
    ? widget.serializeValue(node, index)
    : widget.value);
  return compare(value, set);
}

const unverified = () => ({
  status: "unverified",
  note: "This check needs the same direct scalar widget throughout. The edit was acknowledged. Do not repeat it just to verify.",
});

/** Return labels only. A serializer can reveal private data or throw arbitrary text. */
export async function checkWidgetSerialization(node, widget, set, assertCurrent) {
  try {
    if (!node || !widget || !set || set.promoted_from || set.widget_occurrence ||
        !scalar(set.value) || node.id !== set.node_id || widget.name !== set.widget) return unverified();
    const graph = node.graph;
    const current = () => {
      assertCurrent();
      return node.graph === graph && node.id === set.node_id &&
        (!graph?.getNodeById || graph.getNodeById(node.id) === node) &&
        node.widgets.includes(widget) && widget.name === set.widget &&
        node.widgets.filter((w) => w.name === widget.name).length === 1 &&
        widget.value === set.value;
    };
    if (!current()) return unverified();
    const saved = await sample(() => node.serialize());
    if (!current()) return unverified();
    const workflow = workflowValue(saved, node, widget, set);
    const prompt = await promptValue(node, widget, set);
    if (!current()) return unverified();
    const diverged = [workflow, prompt].some((s) => ["previous", "different", "conflict"].includes(s));
    const matched = workflow === "matched" && prompt === "matched";
    return {
      status: diverged ? "diverged" : matched ? "matched" : "incomplete",
      workflow, prompt,
      note: matched
        ? "The node and widget serializers returned the edit. No workflow was saved or queued by this check."
        : "The live edit alone cannot confirm the saved or rendered value. Check for private state, transformations or linked inputs. Do not repeat the edit automatically.",
    };
  } catch {
    return unverified();
  }
}
