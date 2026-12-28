// The servers behind the Ollama part of the model picker: which ones this browser knows,
// what they are called, and what to say about a model. No DOM and no text for people here.
//
// The list stays in this browser and never goes into ComfyUI's settings. Those are shared
// by every browser that opens this ComfyUI, and an address that comes from there has to be
// confirmed first (confirmed-addresses.js). An address in this list was typed here.

export const MODEL_SERVERS_KEY = "comfyui-mcp.panel.modelServers";
const MAX_KEPT = 20;
const APIS = ["ollama", "openai"];

/** One server, however its address is written. "" is Ollama on the agent's own computer. */
export function serverKey(address) {
  const text = String(address ?? "").trim().replace(/\/+$/, "").replace(/\/v1$/i, "");
  try {
    const url = new URL(text);
    if (/^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname) && url.port === "11434" && url.pathname === "/") return "";
    return url.href.replace(/\/+$/, "");
  } catch {
    return text;
  }
}

/** The name of a server: its host, and the port unless it is Ollama's usual one. In a
 *  sentence about the connection the port is always there (`full`). */
export function serverName(address, full = false) {
  try {
    const url = new URL(serverKey(address));
    const host = full || url.port !== "11434" ? url.host : url.hostname;
    return host + (url.pathname === "/" ? "" : url.pathname);
  } catch {
    return String(address ?? "");
  }
}

/** "4.7 GB", as Ollama counts it. */
export function sizeText(bytes) {
  if (!(bytes > 0)) return "";
  const [value, unit] = bytes >= 1e9 ? [bytes / 1e9, "GB"] : [bytes / 1e6, "MB"];
  return `${value >= 100 || value === Math.round(value) ? Math.round(value) : value.toFixed(1)} ${unit}`;
}

/** The models in the order to show them: the pinned ones, then the server's own order, and
 *  last the ones the agent can't work with. */
export function orderModels(models, pinned = []) {
  const rank = (m) => (m.tools === false ? 2 : pinned.includes(m.id) ? 0 : 1);
  return [...models].sort((a, b) => rank(a) - rank(b));
}

export function createModelServerStore(storage) {
  let memory = []; // when this browser keeps nothing
  const read = () => {
    try {
      const kept = JSON.parse(storage().getItem(MODEL_SERVERS_KEY) ?? "null");
      if (!Array.isArray(kept)) return memory;
      return kept.filter((s) => s && typeof s.address === "string" && s.address && APIS.includes(s.api));
    } catch {
      return memory;
    }
  };
  const write = (list) => {
    memory = list.slice(-MAX_KEPT);
    try {
      storage().setItem(MODEL_SERVERS_KEY, JSON.stringify(memory));
    } catch {
      /* kept until the page is closed */
    }
  };
  const without = (address) => read().filter((s) => serverKey(s.address) !== serverKey(address));
  return {
    list: read,
    /** Keeps its place in the list when it is already there. */
    add({ address, api }) {
      if (!serverKey(address)) return;
      const list = read();
      const at = list.findIndex((s) => serverKey(s.address) === serverKey(address));
      if (at < 0) list.push({ address, api });
      else list[at] = { address, api };
      write(list);
    },
    remove: (address) => write(without(address)),
  };
}

/** "7.2B" as it is, "630.17M" as "630M". */
export const paramsText = (params) => String(params ?? "").replace(/^\d{3,}\.\d+/, (n) => String(Math.round(Number(n))));
