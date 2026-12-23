// A run that failed: what to tell the person, and what to hand the agent.
import { coerceMessageText } from "./chat-serialize.js";

const clip = (value, max) => {
  const text = coerceMessageText(value).trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

/** Report every POST /prompt that ComfyUI refuses. Requests and replies pass through untouched. */
export function watchRefusedRuns(api, onRefused) {
  const real = api?.fetchApi;
  if (typeof real !== "function") return;
  api.fetchApi = async function (route, init, ...rest) {
    const response = await real.call(this, route, init, ...rest);
    try {
      if (route === "/prompt" && String(init?.method).toUpperCase() === "POST" && response.status === 400) {
        response.clone().json().then(onRefused).catch(() => {});
      }
    } catch { /* never disturb the run itself */ }
    return response;
  };
}

/**
 * The refusal as a list of { nodeId, kind, node, input, value, message }.
 * kind: "missing_value" | "not_available" | "no_outputs" | "missing_node" | "other"
 */
export function refusalReasons(body, titleOf = () => "") {
  const reasons = [];
  for (const [nodeId, info] of Object.entries(body?.node_errors ?? {})) {
    const node = titleOf(nodeId) || coerceMessageText(info?.class_type) || nodeId;
    for (const e of info?.errors ?? []) {
      const input = coerceMessageText(e?.extra_info?.input_name);
      const value = e?.extra_info?.received_value;
      const kind =
        e?.type === "required_input_missing" && input ? "missing_value"
        : e?.type === "value_not_in_list" && input && value != null ? "not_available"
        : "other";
      reasons.push({
        nodeId, kind, node, input,
        value: clip(value, 80),
        message: clip([e?.message, e?.details].map(coerceMessageText).filter(Boolean).join(": "), 200),
      });
    }
  }
  if (reasons.length) return reasons;
  const error = body?.error;
  const nodeId = error?.extra_info?.node_id;
  return [{
    nodeId: nodeId == null ? null : String(nodeId),
    kind: error?.type === "prompt_no_outputs" ? "no_outputs" : error?.type === "missing_node_type" ? "missing_node" : "other",
    node: clip(error?.extra_info?.node_title || error?.extra_info?.class_type, 80),
    input: "",
    value: "",
    message: clip(typeof error === "object" ? error?.message || error?.type : error, 200),
  }];
}

/** What the agent is told when the person presses Fix it. */
export function fixRequestNote(title, reasons) {
  return (
    `The user pressed "Fix it" on a failed run. ${title}\n` +
    reasons.slice(0, 20).map((r) => `  - ${r.nodeId == null ? "" : `node ${r.nodeId}: `}${r.message}`).join("\n") +
    `\nPressing it is the go-ahead: repair the open workflow on the canvas now, then run it. ` +
    `Make the smallest change that fixes the cause. Read panel_get_errors first, because the graph may have changed. ` +
    `Ask before anything that costs money, and before replacing a picture, sound or video the user supplied. ` +
    `Afterwards say in one or two plain sentences what was wrong and what you changed. ` +
    `If you cannot fix it, say exactly what the user must do.`
  );
}
