// Saving a workflow through comfyui-mcp when the browser's own saves get no answer.
//
// The browser can lose every POST to ComfyUI's userdata route while reads still work
// (#2302). comfyui-mcp reaches ComfyUI over its own connection, so it gets the exact
// graph and the hash of the file the tab was opened from, and saves it through that
// same ComfyUI route. The caller then reads the file back: only that proves the save.
//
// An older comfyui-mcp drops the request without a word. A new one confirms it at
// once, so no receipt within ACK_MS means this comfyui-mcp can't do it.

export const RECOVER_ACK_MS = 2000;
export const RECOVER_RESULT_MS = 6000;

const WHY = {
  unsupported:
    "comfyui-mcp was asked to save it instead and didn't answer. It is probably older than this panel: " +
    "update comfyui-mcp, then save again.",
  not_connected:
    "The panel can also save through comfyui-mcp, but that needs a working connection to comfyui-mcp, " +
    "and there wasn't one. Check that it is connected, then save again.",
  timeout: "comfyui-mcp was asked to save it instead and didn't finish in time.",
  other_comfyui:
    "comfyui-mcp couldn't save it instead, because it may be connected to another ComfyUI than this tab.",
  changed: "comfyui-mcp didn't replace the file, because it changed after this tab opened it.",
  not_found: "comfyui-mcp didn't save it instead, because the file is no longer there.",
  too_large: "comfyui-mcp couldn't save it instead, because the workflow is larger than 16 MB.",
  bad_request:
    "comfyui-mcp was asked to save it instead and didn't accept the request. " +
    "The file's name or the workflow has a form it doesn't save.",
  not_confirmed:
    "comfyui-mcp sent it to ComfyUI instead and ComfyUI accepted it, but the file didn't hold this workflow " +
    "when it was read back.",
  refused: "comfyui-mcp was asked to save it instead, and ComfyUI refused that too.",
  unreachable: "comfyui-mcp was asked to save it instead, and didn't reach ComfyUI either.",
};
const KEEP = " To keep a copy now, use ComfyUI's menu: File > Export.";
// Only a page's hello moves comfyui-mcp back to it, and a reload sends one.
const RELOAD =
  " Then reload the ComfyUI page, which connects comfyui-mcp to this ComfyUI again. " +
  "Export first, because a reload can lose unsaved changes.";

/** Why comfyui-mcp couldn't save, as a sentence for the person. */
export class RecoverSaveError extends Error {
  constructor(code) {
    super((WHY[code] ?? "comfyui-mcp was asked to save it instead, but couldn't.") + KEEP + (code === "other_comfyui" ? RELOAD : ""));
    this.name = "RecoverSaveError";
    this.code = code;
  }
}

/**
 * Resolves when comfyui-mcp says it saved, rejects a RecoverSaveError otherwise.
 * `pending` is the bridge client's cid map, so a dropped connection ends this too.
 */
export function requestRecoverSave({
  pending, cid, tabId, send, save,
  ackMs = RECOVER_ACK_MS, resultMs = RECOVER_RESULT_MS, setTimer = setTimeout, clearTimer = clearTimeout,
}) {
  return new Promise((resolve, reject) => {
    const fail = (code) => {
      pending.delete(cid);
      clearTimer(entry.timer);
      reject(new RecoverSaveError(code));
    };
    const entry = {
      timer: setTimer(() => fail("unsupported"), ackMs),
      onAck() {
        clearTimer(entry.timer);
        entry.timer = setTimer(() => fail("timeout"), resultMs);
      },
      resolve(msg) {
        if (msg.ok === true) resolve();
        else reject(new RecoverSaveError(msg.code));
      },
      reject: () => fail("not_connected"),
    };
    pending.set(cid, entry);
    try {
      send({
        type: "workflow_recover_save", tab_id: tabId, cid,
        path: save.path, baseline_sha256: save.baselineSha256, graph_json: save.graphJson,
        ...(save.comfyUser ? { comfy_user: save.comfyUser } : {}),
      });
    } catch {
      fail("not_connected");
    }
  });
}

/** Route an inbound bridge frame. True when it was one of these. */
export function routeRecoverSaveFrame(pending, msg, clearTimer = clearTimeout) {
  if (!msg || typeof msg.cid !== "string") return false;
  if (msg.type === "workflow_recover_save_ack") {
    pending.get(msg.cid)?.onAck?.();
    return true;
  }
  if (msg.type !== "workflow_recover_save_result") return false;
  const entry = pending.get(msg.cid);
  if (entry) {
    pending.delete(msg.cid);
    clearTimer(entry.timer);
    entry.resolve(msg);
  }
  return true;
}
