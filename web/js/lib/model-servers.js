// The servers behind the Ollama part of the model picker: which ones this browser knows,
// what they are called, and what to say about a model. No DOM and no text for people here.
//
// The list stays in this browser and never goes into ComfyUI's settings. Those are shared
// by every browser that opens this ComfyUI, and an address that comes from there has to be
// confirmed first (confirmed-addresses.js). An address in this list was typed here.

export const MODEL_SERVERS_KEY = "comfyui-mcp.panel.modelServers";
const MAX_KEPT = 20;
const APIS = ["ollama", "openai"];
const MAX_LABEL = 60;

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

/** The models in the order to show them: the one that is loaded answers fastest, then the
 *  pinned ones, then the server's own order, and last the ones the agent can't work with. */
export function orderModels(models, pinned = []) {
  const rank = (m) => (m.tools === false ? 3 : m.loaded ? 0 : pinned.includes(m.id) ? 1 : 2);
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
    /** Keeps its place in the list, and its name, when it is already there. */
    add({ address, api, label }) {
      if (!serverKey(address)) return;
      const list = read();
      const at = list.findIndex((s) => serverKey(s.address) === serverKey(address));
      const name = String(label ?? list[at]?.label ?? "").trim().slice(0, MAX_LABEL);
      const server = { address, api, ...(name ? { label: name } : {}) };
      if (at < 0) list.push(server);
      else list[at] = server;
      write(list);
    },
    /** What the person calls it, or "". */
    label: (address) => {
      const label = read().find((s) => serverKey(s.address) === serverKey(address))?.label;
      return typeof label === "string" ? label : "";
    },
    /** Returns what puts it back in its place, or null when it wasn't in the list. */
    remove(address) {
      const at = read().findIndex((s) => serverKey(s.address) === serverKey(address));
      if (at < 0) return null;
      const server = read()[at];
      write(without(address));
      return () => {
        const list = without(address);
        list.splice(at, 0, server);
        write(list);
      };
    },
  };
}

/** "7.2B" as it is, "630.17M" as "630M". */
export const paramsText = (params) => String(params ?? "").replace(/^\d{3,}\.\d+/, (n) => String(Math.round(Number(n))));

/** A user name or a password before the host, however the address was pasted: alone, in
 *  brackets, in a command or after OLLAMA_HOST=. */
export const hasLogin = (text) => /(?:^|\s|\/\/)(?:[^\s/]+@|[^\s/]*:(?!\/\/|\d{1,5}(?:\/|$))\S*@)/.test(String(text ?? ""));

/** Did the bridge find the server at another scheme or port than the text names?
 *  "http://gpu-box" names port 80; "gpu-box" names no port. */
export function foundElsewhere(typed, address) {
  try {
    const url = new URL(address);
    const host = url.hostname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const [named, scheme, port] = new RegExp(`(?:(https?)://)?${host}(?::(\\d{1,5}))?(?![\\w.-])`, "i").exec(String(typed ?? "")) ?? [];
    if (!named) return false;
    const standard = (protocol) => (protocol === "https:" ? 443 : 80);
    const typedScheme = scheme && `${scheme.toLowerCase()}:`;
    const typedPort = Number(port ?? (typedScheme && standard(typedScheme)));
    return (!!typedScheme && typedScheme !== url.protocol) || (!!typedPort && typedPort !== Number(url.port || standard(url.protocol)));
  } catch {
    return false;
  }
}

/** Is this an address, and not a search for a model? "mistral:7b" and "nemo:2407" are models. */
export function looksLikeAddress(text) {
  const t = String(text ?? "").trim().replace(/^["'`]+|["'`,;]+$/g, "");
  if (/https?:\/\/\S|OLLAMA_HOST["']?\s*[=:]/i.test(t)) return true;
  if (/\s/.test(t)) return false;
  const [, host, port] = /^(\[[\da-f:.]+\]|[^/:]+)(?::(\d{1,5}))?(?:\/.*)?$/i.exec(t) ?? [];
  if (!host) return false;
  return (
    host.startsWith("[") ||
    /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) ||
    /^localhost$/i.test(host) ||
    /^[a-z\d][\w.-]*\.(?:local|lan|home|internal|ts\.net)$/i.test(host) ||
    (/^[a-z\d][\w.-]*$/i.test(host) && /^(?:[13-9]\d{3}|\d{5})$/.test(port ?? ""))
  );
}

const MAX_TAIL = 16;
/** A long name in two parts, so that its end stays visible: the tag or the quantization
 *  tells two models apart. The second part is "" for a short name. */
export function splitName(name) {
  const text = String(name ?? "");
  if (text.length <= 18) return [text, ""];
  const at = [...text.matchAll(/[-_:/]/g)].map((m) => m.index).find((i) => i > 0 && text.length - i <= MAX_TAIL);
  const cut = at ?? text.length - 10;
  return [text.slice(0, cut), text.slice(cut)];
}
