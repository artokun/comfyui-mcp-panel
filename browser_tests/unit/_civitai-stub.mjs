// A CivitaiClient whose two ways out are captured: `direct` (straight to CivitAI, through
// the private frame) and `request` (over the bridge, to comfyui-mcp).
import { CivitaiClient } from "../../web/js/cmcp-civitai.js";
import { civitaiAddress } from "../../web/js/lib/civitai-direct.js";

/** What `direct` resolves to for an answer of CivitAI. */
export function answer(status, body = "", statusText = "") {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return { status, statusText, type: "application/json", bytes: new TextEncoder().encode(text) };
}

/** `payload` is the JSON of every answer, or an array consumed one per call (the last
 *  repeats). A public call is recorded as { url }, a private one as { op, call, input }. */
export function stubClient(payload) {
  const calls = [];
  const pages = Array.isArray(payload) ? [...payload] : [payload];
  const next = () => (pages.length > 1 ? pages.shift() : pages[0]);
  const client = new CivitaiClient({
    direct: async (kind, values) => {
      calls.push({ url: civitaiAddress(kind, values).url });
      return answer(200, next());
    },
    request: async (op, fields) => {
      calls.push({ op, ...fields });
      return { status: 200, body: JSON.stringify(next()) };
    },
  });
  return { client, calls };
}
