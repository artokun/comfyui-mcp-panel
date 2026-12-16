// Fetching a GATED CivitAI file with the token saved in the API Keys card.
//
// The CivitAI browser's own download route (`/comfyui_mcp_panel/civitai/download`)
// runs inside ComfyUI and knows exactly one credential: the browser's OAuth
// sign-in, stored on the ComfyUI host. The CivitAI token a user saves in the API
// Keys card is somewhere else entirely — with the comfyui-mcp orchestrator, on the
// machine that runs it — and that route never sees it. So a user who had saved a
// token still got "sign in to CivitAI" for every gated workflow file, and on a
// remote ComfyUI started without `--enable-cors-header` the sign-in it asked for
// cannot complete at all (panel#2044).
//
// The fix keeps the token where it is. When the ComfyUI-side route answers 401 or
// 403, the panel asks the orchestrator for the same file over the bridge; the
// orchestrator downloads it with the saved token and sends back the bytes. The
// token never travels to the ComfyUI host and never reaches this page.
//
// TWO timeouts, because an orchestrator older than this feature drops the request
// frame without a word. A new one answers at once with a receipt
// (`civitai_file_ack`) and only then starts the download. No receipt within
// CIVITAI_FILE_ACK_MS therefore means "this orchestrator cannot do it" — reported
// as `unsupported`, so the caller falls back to the sign-in advice straight away
// instead of holding the user for a whole download timeout.
//
// Lives in lib/ so the bridge client, the CivitAI modal and the tests share ONE
// implementation.

/** How long to wait for the orchestrator's receipt before calling it unsupported. */
export const CIVITAI_FILE_ACK_MS = 5000;

/** How long to wait for the file once the orchestrator has acknowledged the request. */
export const CIVITAI_FILE_RESULT_MS = 120000;

/**
 * A failed saved-token download. `code` is one of the orchestrator's reply codes
 * (`no_token`, `auth_required`, `too_large`, `http_error`, `unreachable`,
 * `disabled`, `bad_request`) or one raised here: `unsupported` (no orchestrator
 * that understands the request) and `timeout` (acknowledged, never answered).
 */
export class CivitaiFileError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = "CivitaiFileError";
    this.code = code;
    if (typeof status === "number") this.status = status;
  }
}

/** Decode the orchestrator's base64 payload. `atob` is in every browser and in Node. */
function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Turn a `civitai_file_result` frame into the file's bytes, or throw why not.
 *
 * @param {object} msg
 * @returns {Uint8Array}
 */
export function bytesFromCivitaiFileReply(msg) {
  if (msg && msg.ok === true && typeof msg.data_base64 === "string") {
    try {
      return base64ToBytes(msg.data_base64);
    } catch {
      throw new CivitaiFileError("http_error", "the orchestrator's reply could not be decoded");
    }
  }
  const code = msg && typeof msg.code === "string" ? msg.code : "http_error";
  const message = msg && typeof msg.error === "string" && msg.error ? msg.error : "the file could not be fetched";
  throw new CivitaiFileError(code, message, msg ? msg.status : undefined);
}

/**
 * Send one `civitai_file` request and resolve with the file's bytes.
 *
 * `pending` is the bridge client's own cid → { resolve, reject, timer } map, so a
 * dropped socket fails this request through the same drain as every other direct
 * call (a plain Error, no `code`).
 *
 * @param {object} o
 * @param {Map<string, any>} o.pending
 * @param {string} o.cid
 * @param {string} o.tabId                 the route this tab is bound to
 * @param {(frame: object) => void} o.send writes one frame; may throw
 * @param {{versionId: number|string, type?: string, format?: string}} o.file
 * @param {number} [o.ackMs]
 * @param {number} [o.resultMs]
 * @param {Function} [o.setTimer]          injectable for tests
 * @param {Function} [o.clearTimer]
 * @returns {Promise<Uint8Array>}
 */
export function requestCivitaiFile({
  pending,
  cid,
  tabId,
  send,
  file,
  ackMs = CIVITAI_FILE_ACK_MS,
  resultMs = CIVITAI_FILE_RESULT_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  return new Promise((resolve, reject) => {
    const expire = (code, message) => {
      pending.delete(cid);
      reject(new CivitaiFileError(code, message));
    };
    const entry = {
      timer: null,
      acked: false,
      resolve(msg) {
        try {
          resolve(bytesFromCivitaiFileReply(msg));
        } catch (e) {
          reject(e);
        }
      },
      reject,
      onAck() {
        // A duplicate receipt must not restart the clock.
        if (entry.acked) return;
        entry.acked = true;
        clearTimer(entry.timer);
        entry.timer = setTimer(
          () => expire("timeout", "the orchestrator did not return the file in time"),
          resultMs,
        );
      },
    };
    entry.timer = setTimer(
      () => expire("unsupported", "this comfyui-mcp does not fetch CivitAI files with the saved token (update it)"),
      ackMs,
    );
    pending.set(cid, entry);
    try {
      const frame = { type: "civitai_file", tab_id: tabId, cid, version_id: Number(file.versionId) };
      if (file.type) frame.file_type = String(file.type);
      if (file.format) frame.format = String(file.format);
      send(frame);
    } catch (e) {
      pending.delete(cid);
      clearTimer(entry.timer);
      reject(e);
    }
  });
}

/**
 * Route an inbound bridge frame. Returns true when the frame was one of ours (so
 * the caller stops looking), whether or not a request was still waiting for it.
 *
 * @param {Map<string, any>} pending
 * @param {any} msg
 * @param {Function} [clearTimer]
 */
export function routeCivitaiFileFrame(pending, msg, clearTimer = clearTimeout) {
  if (!msg || typeof msg.cid !== "string") return false;
  if (msg.type === "civitai_file_ack") {
    const entry = pending.get(msg.cid);
    if (entry && typeof entry.onAck === "function") entry.onAck();
    return true;
  }
  if (msg.type === "civitai_file_result") {
    const entry = pending.get(msg.cid);
    if (entry) {
      pending.delete(msg.cid);
      clearTimer(entry.timer);
      entry.resolve(msg);
    }
    return true;
  }
  return false;
}

/**
 * What the CivitAI modal should tell the user after the saved-token attempt failed.
 *
 *   "unsupported" — nothing that understands the request is reachable (no bridge,
 *                   or an older comfyui-mcp). Browser sign-in is the only way in.
 *   "no_token"    — the orchestrator has no CivitAI token saved.
 *   "refused"     — CivitAI turned the saved token down for this file.
 *   "failed"      — anything else (network, size cap, a dropped bridge).
 *
 * @param {any} err
 * @returns {"unsupported"|"no_token"|"refused"|"failed"}
 */
export function savedTokenOutcome(err) {
  const code = err && typeof err.code === "string" ? err.code : "";
  if (code === "unsupported") return "unsupported";
  if (code === "no_token") return "no_token";
  if (code === "auth_required") return "refused";
  return "failed";
}
