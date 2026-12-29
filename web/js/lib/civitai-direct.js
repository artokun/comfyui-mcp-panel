// What the CivitAI tab reads without an account, straight from CivitAI: its public API,
// pictures, videos and workflow files.
//
// A fetch from this page would tell CivitAI the address of this ComfyUI in its Origin
// and Referer headers. So the requests come from a sandboxed frame that has no address:
// it sends "Origin: null" and no Referer. When the frame can't run, the request fails;
// there is no second way that would name the page.

import { tr } from "./i18n.js";

const START_MS = 10000;

/** The address and limits for one request, or null when a value has another form.
 *  It runs in the page and in the frame, so everything it needs is inside. */
export function civitaiAddress(kind, values) {
  const MB = 1024 * 1024;
  const site = "https://civitai.red/api/";
  const { id, query = [], type, format, uuid, transform, ext } = values ?? {};
  const number = /^[1-9]\d{0,18}$/.test(String(id));
  if (kind === "images" || kind === "models" || kind === "creators") {
    if (!Array.isArray(query)) return null;
    return { url: `${site}v1/${kind}?${new URLSearchParams(query)}`, limit: 16 * MB, redirect: "error" };
  }
  if (kind === "model") {
    return number ? { url: `${site}v1/models/${id}`, limit: 16 * MB, redirect: "error" } : null;
  }
  if (kind === "download") {
    if (!number) return null;
    const wanted = Object.entries({ type, format }).filter(([, value]) => value);
    if (!wanted.every(([, value]) => /^[\w .+-]{1,64}$/.test(value))) return null;
    const asked = new URLSearchParams(wanted).toString();
    return { url: `${site}download/models/${id}${asked && `?${asked}`}`, limit: 100 * MB, redirect: "follow" };
  }
  if (kind !== "picture" || typeof uuid !== "string" || typeof transform !== "string" ||
      !/^[\w-]{1,128}$/.test(uuid) || !/^[\w=,-]{1,200}$/.test(transform) ||
      !["jpeg", "jpg", "png", "webp", "gif", "mp4", "webm"].includes(ext)) return null;
  return {
    url: `https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/${uuid}/${transform}/x.${ext}`,
    limit: 32 * MB,
    redirect: "follow",
  };
}

/** The address of a CivitAI picture or video, or null. */
export function civitaiPicture(uuid, transform, ext) {
  return civitaiAddress("picture", { uuid, transform, ext })?.url ?? null;
}

/** The parts of an address that civitaiPicture() made, or null for any other. */
export function civitaiPictureParts(address) {
  const [, uuid, transform, ext] = /^https:\/\/image\.civitai\.com\/[^/]+\/([^/]+)\/([^/]+)\/x\.(\w+)$/.exec(address) ?? [];
  return uuid && civitaiPicture(uuid, transform, ext) === address ? { uuid, transform, ext } : null;
}

/** The whole program of the frame. It sees nothing of this file but its arguments. */
export function civitaiFrame(address, scope, get) {
  function serve(port) {
    const running = new Map();
    async function read(res, limit) {
      if (Number(res.headers.get("content-length")) > limit) return null;
      const chunks = [];
      let size = 0;
      const reader = res.body?.getReader();
      while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) return null;
        chunks.push(value);
      }
      const bytes = new Uint8Array(size);
      let at = 0;
      for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
      return bytes;
    }
    async function answer({ id, kind, values }) {
      const stop = new AbortController();
      running.set(id, stop);
      const say = (message, move = []) => port.postMessage({ id, ...message }, move);
      const to = address(kind, values);
      let blocked = false; // this request, by the page's own rules, which hold in this frame too
      const onBlocked = ({ blockedURI }) => {
        if (to && String(blockedURI).startsWith(new URL(to.url).origin)) blocked = true;
      };
      scope.document?.addEventListener("securitypolicyviolation", onBlocked);
      try {
        if (!to) { say({ error: "bad_request" }); return; }
        const how = {
          method: "GET", mode: "cors", credentials: "omit", referrerPolicy: "no-referrer",
          redirect: to.redirect, signal: stop.signal,
        };
        let res;
        try {
          res = await get(to.url, how);
        } catch (error) {
          // CivitAI answers a download with a redirect, and neither its sign-in page nor
          // its storage lets a page read the answer. Tell that apart from no answer.
          const first = kind === "download" && !stop.signal.aborted &&
            await get(to.url, { ...how, redirect: "manual" }).catch(() => null);
          if (first?.type === "opaqueredirect") { say({ error: "redirected" }); return; }
          throw error;
        }
        const type = res.headers.get("content-type") ?? "";
        if (kind === "download" && res.ok && /^text\/html/i.test(type)) { // the sign-in page
          stop.abort();
          say({ error: "redirected" });
          return;
        }
        say({ status: res.status, statusText: res.statusText });
        const bytes = await read(res, to.limit);
        if (bytes) say({ type, bytes }, [bytes.buffer]);
        else { stop.abort(); say({ error: "too_large" }); }
      } catch (error) {
        await new Promise((resolve) => { setTimeout(resolve, 0); }); // the event may come later
        say({ error: blocked ? "blocked" : "no_answer", detail: String(error?.message ?? error) });
      } finally {
        running.delete(id);
        scope.document?.removeEventListener("securitypolicyviolation", onBlocked);
      }
    }
    port.onmessage = ({ data }) => {
      if (data.stop) running.get(data.id)?.abort();
      else void answer(data);
    };
    port.postMessage("ready");
  }
  scope.addEventListener("message", function start(event) {
    if (event.source !== scope.parent || !event.ports[0]) return;
    scope.removeEventListener("message", start);
    serve(event.ports[0]);
  });
}

function openFrame() {
  const frame = document.createElement("iframe");
  const { port1, port2 } = new MessageChannel();
  const ready = new Promise((resolve) => { port1.onmessage = resolve; });
  frame.setAttribute("sandbox", "allow-scripts");
  frame.referrerPolicy = "no-referrer";
  frame.hidden = true;
  frame.srcdoc = '<!doctype html><meta name="referrer" content="no-referrer">' +
    `<script>(${civitaiFrame})(${civitaiAddress}, window, fetch)</script>`;
  // "*": a frame without an address can't be named. The message holds no data.
  frame.addEventListener("load", () => frame.contentWindow.postMessage("start", "*", [port2]), { once: true });
  document.body.append(frame);
  return { port: port1, ready, alive: () => frame.isConnected, close: () => { port1.close(); frame.remove(); } };
}

function why(code, detail) {
  if (code === "frame") {
    return tr("civitai_direct.frame",
      "This browser did not start the loader that the panel uses for CivitAI, so nothing was requested. A browser extension or a rule of the server in front of ComfyUI may stop it. Try again without extensions or in another browser.");
  }
  if (code === "too_large") return tr("civitai_direct.too_large", "CivitAI's answer is larger than the panel accepts.");
  if (code === "blocked") {
    return tr("civitai_direct.blocked",
      "This ComfyUI doesn't let its page load anything from other sites, so the browser can't reach CivitAI. If ComfyUI was started with --disable-api-nodes, start it without that option to browse here. With comfyui-mcp connected, you can also ask the agent to find a model.");
  }
  if (code === "redirected") {
    return tr("civitai_direct.redirected", "CivitAI sent the browser to an address it may not read.");
  }
  if (code === "bad_request") return tr("civitai_direct.bad_request", "The panel does not know that kind of CivitAI address.");
  if (code === "stopped") return tr("civitai_direct.stopped", "The request to CivitAI was stopped or took too long.");
  return tr("civitai_direct.no_answer", "The browser got no answer from CivitAI that it can read ({detail}).", { detail });
}

/** `code`: frame, blocked, no_answer, too_large, redirected, bad_request or stopped. */
export class CivitaiDirectError extends Error {
  constructor(code, detail = "") {
    super(why(code, detail));
    this.name = "CivitaiDirectError";
    this.code = code;
    this.detail = detail;
  }
}

/** Makes the function that asks through a frame. The frame opens with the first request. */
export function createCivitaiDirect({ open = openFrame, startMs = START_MS } = {}) {
  const pending = new Map();
  let running = null;
  let last = 0;

  async function start() {
    if (running?.alive()) return running.started;
    running?.close();
    const own = running = open();
    let timer;
    own.started = Promise.race([
      own.ready,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new CivitaiDirectError("frame")), startMs); }),
    ]).then(() => { own.port.onmessage = ({ data }) => pending.get(data.id)?.(data); }, (error) => {
      own.close();
      if (running === own) running = null;
      throw error;
    }).finally(() => clearTimeout(timer));
    return own.started;
  }

  /** Resolves { status, statusText, type, bytes } for any answer, also a 4xx. */
  return async function direct(kind, values, { signal } = {}) {
    const id = ++last;
    let halt;
    let head = null;
    let port = null;
    try {
      return await new Promise((resolve, reject) => {
        const fail = (code, detail) => {
          // CivitAI refused already. That is the news, even if the rest of its answer is missing.
          if (head && (head.status < 200 || head.status > 299)) resolve({ ...head, type: "", bytes: new Uint8Array() });
          else reject(new CivitaiDirectError(code, detail));
        };
        halt = () => {
          port?.postMessage({ id, stop: true });
          fail("stopped");
        };
        if (signal?.aborted) { halt(); return; }
        signal?.addEventListener("abort", halt, { once: true });
        pending.set(id, (message) => {
          if (message.error) fail(message.error, message.detail);
          else if (message.bytes) resolve({ ...head, type: message.type, bytes: message.bytes });
          else head = { status: message.status, statusText: message.statusText };
        });
        start().then(() => {
          if (signal?.aborted) return;
          port = running.port;
          port.postMessage({ id, kind, values });
        }).catch((error) => reject(error instanceof CivitaiDirectError ? error : new CivitaiDirectError("frame")));
      });
    } finally {
      pending.delete(id);
      signal?.removeEventListener("abort", halt);
    }
  };
}

export const civitaiDirect = createCivitaiDirect();
