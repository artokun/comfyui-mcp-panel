// ComfyUI's EventTarget runs its execution-store listeners before extensions,
// even for capture listeners. A late progress frame can reactivate a finished
// job, or replace the next job's progress. Filter only those frames at the
// API's websocket dispatch boundary. Leave the native store and title alone.
const installed = new WeakSet();
const MAX_TERMINALS = 256;

function promptId(detail) {
  const id = detail?.prompt_id;
  return typeof id === "string" && id.trim() ? id : null;
}

function belongsToJob(type, detail, id) {
  if (type === "progress") return true;
  const nodes = detail.nodes;
  if (!nodes || typeof nodes !== "object" || Array.isArray(nodes)) return false;
  const states = Object.values(nodes);
  // Never suppress a cleanup, mixed or ambiguous frame on behalf of one job.
  return states.length > 0 && states.every(node => promptId(node) === id);
}

export function guardTerminalProgress(api) {
  if (typeof api?.dispatchCustomEvent !== "function" || installed.has(api)) return;
  const terminal = new Set();
  const dispatch = api.dispatchCustomEvent;
  api.dispatchCustomEvent = function (type, detail) {
    if (type === "progress" || type === "progress_state") {
      const id = promptId(detail);
      if (id && terminal.has(id) && belongsToJob(type, detail, id)) return true;
    } else if (type === "execution_start") {
      terminal.delete(promptId(detail));
    } else if (type === "execution_interrupted" || type === "execution_error" || type === "execution_success") {
      const id = promptId(detail);
      if (id) {
        terminal.add(id);
        if (terminal.size > MAX_TERMINALS) terminal.delete(terminal.values().next().value);
      }
    }
    return Reflect.apply(dispatch, this, arguments);
  };
  installed.add(api);
}
