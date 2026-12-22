// ComfyUI's EventTarget runs its execution-store listeners before extensions,
// even for capture listeners. A late progress frame can reactivate a finished
// job, or replace the next job's progress. Filter only those frames at the
// API's websocket dispatch boundary. Leave the native store and title alone.
const installed = new WeakMap();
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

function rememberTerminal(terminal, id) {
  if (!id) return;
  terminal.add(id);
  if (terminal.size > MAX_TERMINALS) terminal.delete(terminal.values().next().value);
}

export function guardTerminalProgress(api) {
  if (typeof api?.dispatchCustomEvent !== "function" || installed.has(api)) return;
  const terminal = new Set();
  const state = { terminal, epoch: 0 };
  const dispatch = api.dispatchCustomEvent;
  api.dispatchCustomEvent = function (type, detail) {
    if (type === "progress" || type === "progress_state") {
      const id = promptId(detail);
      if (id && terminal.has(id) && belongsToJob(type, detail, id)) return true;
    } else if (type === "execution_start") {
      state.epoch++;
      terminal.delete(promptId(detail));
    } else if (type === "reconnecting" || type === "reconnected") {
      state.epoch++;
    } else if (type === "execution_interrupted" || type === "execution_error" || type === "execution_success") {
      rememberTerminal(terminal, promptId(detail));
    }
    return Reflect.apply(dispatch, this, arguments);
  };
  installed.set(api, state);
}

// A panel bridge reconnect does not fire ComfyUI's own socket reconnect
// handler. If the browser missed the terminal frame, ask the same execution
// store to retire the stale badge. This proves idleness only, never an
// outcome. Do not synthesize events, settle receipts, or cancel a run.
export async function reconcileIdleProgress(api, getStore) {
  try {
    const state = installed.get(api);
    if (!state || typeof api.fetchApi !== "function") return;
    const store = getStore();
    const id = store?.activeJobId;
    if (typeof id !== "string" || !id.trim() || typeof store.clearActiveJobIfStale !== "function") return;
    const epoch = ++state.epoch;
    const response = await api.fetchApi("/queue", { cache: "no-store", signal: AbortSignal.timeout(6000) });
    if (!response?.ok) return;
    const queue = await response.json();
    if (!Array.isArray(queue?.queue_running) || queue.queue_running.length ||
        !Array.isArray(queue?.queue_pending) || queue.queue_pending.length) return;
    // A later probe, start (even with a reused id), socket replacement or
    // foreground change invalidates the snapshot.
    if (epoch !== state.epoch || getStore() !== store || store.activeJobId !== id) return;
    store.clearActiveJobIfStale(new Set());
    rememberTerminal(state.terminal, id);
  } catch {
    // No queue proof or no compatible store. Keep native progress intact.
  }
}
