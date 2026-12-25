// Which addresses the person confirmed, in this browser.
//
// The Bridge URL, the base URLs for Ollama and the custom endpoint, and the address of a
// remote ComfyUI are kept in ComfyUI's settings, which every browser that opens this
// ComfyUI shares. The panel asks once per browser before it uses such an address, unless it
// is on this computer. The answer is kept in this browser's own storage, under the key
// below and no other, and never in ComfyUI's settings.
//
// An answer is for one purpose and one whole address. With another user, path or query it is
// another address.

export const CONFIRMED_ADDRESSES_KEY = "comfyui-mcp.panel.confirmedAddresses";
export const ADDRESS_PURPOSES = ["bridge", "ollama", "custom", "comfyui"];
const SAVED_BY_AGENT = ["ollama", "custom"];
const MAX_KEPT = 50;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

const clean = (raw) => (typeof raw === "string" ? raw.trim() : "");

function parse(purpose, text) {
  try {
    const url = new URL(text);
    return (purpose === "bridge" ? ["ws:", "wss:"] : ["http:", "https:"]).includes(url.protocol) ? url : null;
  } catch {
    return null;
  }
}

/** What comfyui-mcp makes of an address for Ollama (its services/ollama-address.ts): the
 *  scheme and the port may be missing, and the port is 11434 only when the scheme is
 *  missing too. */
function ollamaForm(value) {
  const raw = value.replace(/^["']+|["']+$/g, "");
  if (raw === "ollama.com") return "https://ollama.com";
  let address = raw;
  if (raw && !raw.includes("://")) {
    const [, given, path] = /^([^/]*)(.*)$/s.exec(raw);
    let host = given;
    if (/^(:\d+)?$/.test(host)) host = `127.0.0.1${host}`;
    else if (!host.startsWith("[") && host.split(":").length > 2) host = `[${host}]`; // a bare IPv6 address
    address = `http://${host}${/:\d+$/.test(host) ? "" : ":11434"}${path}`;
  }
  try {
    const url = new URL(address);
    if (url.hostname === "0.0.0.0") url.hostname = "127.0.0.1";
    else if (url.hostname === "[::]") url.hostname = "[::1]";
    return url.href.replace(/\/+$/, "");
  } catch {
    return raw.replace(/\/+$/, "");
  }
}

/** The address in the one form that is shown, compared, kept and sent: the one the agent
 *  uses. browser_tests/unit/fixtures/address-forms.json has the examples, and comfyui-mcp
 *  tests itself against the same ones. */
export function fullAddress(purpose, raw) {
  const text = clean(raw);
  if (purpose === "ollama") return ollamaForm(text);
  const url = parse(purpose, text);
  // For Custom and ComfyUI the agent adds no scheme: without one the address doesn't work.
  if (!url) return text;
  // The panel dials the Bridge URL itself, and there a slash at the end of a path counts.
  if (purpose === "bridge") return url.pathname === "/" && !url.search && !url.hash ? url.href.slice(0, -1) : url.href;
  return url.href.replace(/\/+$/, "");
}

/** The address to show: complete, with *** for a user, password or token in it. */
export function addressText(purpose, raw) {
  const full = fullAddress(purpose, raw);
  const url = parse(purpose, full);
  if (!url) return full.replace(/[^\x20-\x7e]/g, encodeURIComponent);
  for (const [name, value] of [...url.searchParams]) {
    if (/token|key|secret|sig/i.test(name) && value) url.searchParams.set(name, "***");
  }
  const user = url.username || url.password ? "***@" : "";
  const path = url.pathname === "/" && !url.search && !url.hash ? "" : url.pathname;
  return `${url.protocol}//${user}${url.host}${path}${url.search}${url.hash}`;
}

/** The same inside a sentence, left to right in a right-to-left language too. */
export const addressInSentence = (purpose, raw) => `\u2066${addressText(purpose, raw)}\u2069`;

/** Whether the address is on this computer. For the bridge that means ws:// too. */
export function isOwnComputer(purpose, raw) {
  const url = parse(purpose, fullAddress(purpose, raw));
  return !!url && LOOPBACK.has(url.hostname) && url.protocol !== "wss:";
}

export function createConfirmedAddresses(storage) {
  let memory = {}; // when this browser keeps nothing
  let unsaved = false;

  const read = () => {
    if (unsaved) return memory;
    try {
      const kept = JSON.parse(storage().getItem(CONFIRMED_ADDRESSES_KEY) ?? "null");
      if (kept && typeof kept === "object") return kept;
      return memory;
    } catch {
      return memory;
    }
  };
  const list = (purpose, answer) => {
    const found = read()?.[purpose]?.[answer];
    return Array.isArray(found) ? found : [];
  };
  const keep = (purpose, next) => {
    memory = { ...read(), [purpose]: next };
    try {
      storage().setItem(CONFIRMED_ADDRESSES_KEY, JSON.stringify(memory));
      unsaved = false;
    } catch {
      unsaved = true; // kept until the page is closed
    }
  };
  const answer = (purpose, raw, to) => {
    const key = fullAddress(purpose, raw);
    if (!ADDRESS_PURPOSES.includes(purpose) || !key) return;
    const next = {};
    for (const name of ["use", "skip"]) {
      next[name] = list(purpose, name).filter((other) => other !== key);
      if (name === to) next[name].push(key);
      next[name] = next[name].slice(-MAX_KEPT);
    }
    // The agent saves these two itself. It is told once to clear them: see untold().
    if (to === "skip" ? SAVED_BY_AGENT.includes(purpose) : to !== "use" && read()?.[purpose]?.clear === true) next.clear = true;
    keep(purpose, next);
  };

  const api = {
    /** Did the person confirm this address? An address on this computer isn't asked about. */
    confirmed: (purpose, raw) => !!clean(raw) && list(purpose, "use").includes(fullAddress(purpose, raw)),
    /** May the panel use this address? */
    allowed: (purpose, raw) => isOwnComputer(purpose, raw) || api.confirmed(purpose, raw),
    /** An address that is set, but not confirmed. */
    unconfirmed: (purpose, raw) => !!clean(raw) && !api.allowed(purpose, raw),
    /** An unconfirmed address the person hasn't answered about yet. */
    waiting: (purpose, raw) =>
      api.unconfirmed(purpose, raw) && !list(purpose, "skip").includes(fullAddress(purpose, raw)),
    /** The person said yes to "Use this address" twice, or typed it in the panel's own field. */
    confirm: (purpose, raw) => answer(purpose, raw, "use"),
    /** The person pressed "Don't use it". That takes back an earlier yes, given in another tab for example. */
    skip: (purpose, raw) => answer(purpose, raw, "skip"),
    /** The addresses the person said no to, and the agent hasn't heard of it yet. */
    untold: () => SAVED_BY_AGENT.filter((purpose) => read()?.[purpose]?.clear === true),
    /** The agent was told. */
    told: (purpose) => keep(purpose, { use: list(purpose, "use"), skip: list(purpose, "skip") }),
    /** The setting was entered again: ask again. This confirms nothing. */
    askAgain: (purpose, raw) => {
      if (list(purpose, "skip").includes(fullAddress(purpose, raw))) answer(purpose, raw, null);
    },
  };
  return api;
}

/** The answers of this browser. */
export const confirmedAddresses = createConfirmedAddresses(() => globalThis.localStorage);
