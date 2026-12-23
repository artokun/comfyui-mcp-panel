// Receiving CivitAI's sign-in return through comfyui-mcp on this computer.
//
// CivitAI only returns to 127.0.0.1. With ComfyUI on another computer that is the
// wrong machine for ComfyUI, but the right one for a comfyui-mcp running beside
// this browser. It opens a temporary port and sends back the address it receives;
// ComfyUI then checks and redeems it.
//
// An older comfyui-mcp drops the request without a word, so no answer within
// READY_MS means "paste the address instead".
export const READY_MS = 2000;

/** Slightly longer than ComfyUI keeps the sign-in open. */
const HOLD_MS = 610000;

/**
 * `pending` is the bridge client's cid map, so a dropped socket ends this too.
 * Resolves `{ port, stop }`, or null when nothing here can receive the return.
 */
export function requestLocalReturn({
  pending, cid, tabId, send, onAddress,
  readyMs = READY_MS, setTimer = setTimeout, clearTimer = clearTimeout,
}) {
  return new Promise((resolve) => {
    const forget = () => {
      if (pending.get(cid) !== entry) return;
      pending.delete(cid);
      clearTimer(entry.timer);
    };
    const stop = () => {
      forget();
      // Best effort: the listener also expires by itself.
      try { send({ type: "civitai_return_stop", tab_id: tabId, cid }); } catch { /* socket gone */ }
    };
    const entry = {
      timer: setTimer(() => { stop(); resolve(null); }, readyMs),
      resolve() {},
      reject() { forget(); resolve(null); },
      onReady(msg) {
        clearTimer(entry.timer);
        if (msg.ok !== true || !Number.isInteger(msg.port)) { forget(); resolve(null); return; }
        entry.timer = setTimer(stop, HOLD_MS);
        resolve({ port: msg.port, stop });
      },
      onAddress(msg) { if (typeof msg.address === "string") onAddress(msg.address); },
    };
    pending.set(cid, entry);
    try {
      send({ type: "civitai_return", tab_id: tabId, cid });
    } catch {
      forget();
      resolve(null);
    }
  });
}

/** Route an inbound bridge frame. True when it was one of these. */
export function routeLocalReturnFrame(pending, msg) {
  if (!msg || typeof msg.cid !== "string") return false;
  if (msg.type === "civitai_return_ready") { pending.get(msg.cid)?.onReady?.(msg); return true; }
  if (msg.type === "civitai_return_address") { pending.get(msg.cid)?.onAddress?.(msg); return true; }
  return false;
}
