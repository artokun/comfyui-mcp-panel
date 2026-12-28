// The CivitAI tab's sign-in and its private calls, asked for over the bridge.
//
// comfyui-mcp keeps the sign-in and talks to CivitAI. The panel names an operation and
// never an address, and it never sees a token. comfyui-mcp confirms a request at once and
// then sends one result. An older one drops the request without a word, so no receipt
// means that it can't do this.

import { tr } from "./i18n.js";

export const CIVITAI_ACK_MS = 5000;
const RESULT_MS = { api: 15000, status: 60000, signin_complete: 45000 };
const OTHER_RESULT_MS = 20000;
const WRITES = new Set(["reaction.toggle", "collection.saveItem", "collection.upsert"]);
const RETRYABLE = new Set(["not_connected", "timeout"]);

/** A code as a sentence for the person. */
function why(code) {
  switch (code) {
    case "unsupported":
      return tr("civitai_bridge.unsupported",
        "This comfyui-mcp is older than the panel and can't do this. Update comfyui-mcp and connect again. Browsing works without it.");
    case "not_connected":
      return tr("civitai_bridge.not_connected",
        "Search in pictures, favorites, likes, generation data and sign-in need a connection to comfyui-mcp. Browsing works without it.");
    case "timeout":
      return tr("civitai_bridge.timeout", "comfyui-mcp took the request but did not finish it in time.");
    case "disabled":
      return tr("civitai_bridge.disabled", "CivitAI is switched off in comfyui-mcp.");
    case "not_signed_in":
      return tr("civitai_bridge.not_signed_in", "This needs a CivitAI sign-in.");
    case "not_confirmed":
      return tr("civitai_bridge.not_confirmed",
        "CivitAI did not confirm the change, so it may or may not have been made. Check on CivitAI before you repeat it.");
    case "unreachable":
      return tr("civitai_bridge.unreachable", "comfyui-mcp got no answer from CivitAI. Try again shortly.");
    case "redirected":
      return tr("civitai_bridge.redirected", "CivitAI sent comfyui-mcp to another address instead of answering.");
    case "too_large":
      return tr("civitai_bridge.too_large", "CivitAI's answer was larger than 16 MB, so comfyui-mcp did not pass it on.");
    case "wrong_address":
      return tr("civitai_ui.wrong_return_address",
        "That address is not from this sign-in. Copy the whole address from the CivitAI window, starting with http://127.0.0.1.");
    case "signin_failed":
      return tr("civitai_bridge.signin_failed", "CivitAI declined the sign-in, or it could not be finished. Start again.");
    case "no_callback":
      return tr("civitai_bridge.no_callback", "comfyui-mcp could not open a 127.0.0.1 port for the way back from CivitAI. Try again.");
    case "storage":
      return tr("civitai_bridge.storage", "comfyui-mcp could not read, save or remove the CivitAI sign-in on its computer.");
    default:
      return tr("civitai_bridge.bad_request", "comfyui-mcp did not accept the request. Update comfyui-mcp and the panel.");
  }
}

export class CivitaiBridgeError extends Error {
  constructor(code, retryable = RETRYABLE.has(code)) {
    super(why(code));
    this.name = "CivitaiBridgeError";
    this.code = code;
    this.retryable = retryable;
  }
}

/** Whether comfyui-mcp can't be asked at all: none is connected, it is too old, or
 *  CivitAI is switched off in it. */
export function cannotAsk(error) {
  return ["not_connected", "unsupported", "disabled"].includes(error?.code);
}

/**
 * Resolves with the result frame, rejects a CivitaiBridgeError otherwise.
 * `pending` is the bridge client's cid map, so a dropped connection ends this too.
 */
export function requestCivitai({
  pending, cid, tabId, send, op, fields = {},
  ackMs = CIVITAI_ACK_MS, setTimer = setTimeout, clearTimer = clearTimeout,
}) {
  return new Promise((resolve, reject) => {
    let taken = false;
    const fail = (code) => {
      pending.delete(cid);
      clearTimer(entry.timer);
      // A change that was handed over may have been made.
      reject(new CivitaiBridgeError(taken && WRITES.has(fields.call) ? "not_confirmed" : code));
    };
    const entry = {
      timer: setTimer(() => fail("unsupported"), ackMs),
      onAck() {
        if (taken) return;
        taken = true;
        clearTimer(entry.timer);
        entry.timer = setTimer(() => fail("timeout"), RESULT_MS[op] ?? OTHER_RESULT_MS);
      },
      resolve(msg) {
        if (msg.ok === true) resolve(msg);
        else reject(new CivitaiBridgeError(msg.code, msg.retryable === true));
      },
      reject: () => fail("not_connected"),
    };
    pending.set(cid, entry);
    try {
      send({ ...fields, type: "civitai_request", tab_id: tabId, cid, op });
    } catch {
      fail("not_connected");
    }
  });
}

/** Route an inbound bridge frame. True when it was one of these. */
export function routeCivitaiRequestFrame(pending, msg, clearTimer = clearTimeout) {
  if (!msg || typeof msg.cid !== "string") return false;
  if (msg.type === "civitai_request_ack") {
    pending.get(msg.cid)?.onAck?.();
    return true;
  }
  if (msg.type !== "civitai_request_result") return false;
  const entry = pending.get(msg.cid);
  if (entry) {
    pending.delete(msg.cid);
    clearTimer(entry.timer);
    entry.resolve(msg);
  }
  return true;
}
