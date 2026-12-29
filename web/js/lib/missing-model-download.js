// ComfyUI's "Missing Models" list (Workflow Overview → Issues, and the older
// missing-models dialog) offers "Download" and "Download all". On a browser build
// those buttons build an <a download target="_blank"> for the model's URL and click
// it — so the file goes to the downloads folder of whoever is LOOKING at the page.
// For a ComfyUI on the same machine that is merely the wrong folder. For a ComfyUI
// reached over a network it is the wrong COMPUTER: 24 GB of models arrive on a
// laptop, and the server that needs them still reports them missing.
//
// The pack already knows how to fetch a model onto the ComfyUI host
// (py/model_download.py: known model sites only, model formats only, never
// overwrites). This module sends those clicks there instead.
//
// It is deliberately narrow, because it wraps a method every anchor on the page
// shares:
//   - only an anchor with a `download` attribute AND target="_blank" is looked at,
//     which is the shape the frontend's missing-model download builds;
//   - only when its URL is a model the OPEN WORKFLOW itself lists (name + url +
//     directory), so an image download or an "open the repo page" link is untouched;
//   - only when the pack says, for this caller, that it can fetch it (the route is
//     off by default for a ComfyUI reached over a network until its operator opts
//     in), and the file is from a site and of a type the route takes.
// Anything else — including every failure inside the decision — falls through to
// the browser's own click, exactly as before.
//
// No browser globals at module scope: the pieces are unit-tested under `node --test`.

/** How many transfers this page keeps running at once. The route itself allows 3;
 *  one is left for the agent's own `download_model`. */
export const SERVER_DOWNLOAD_MAX_ACTIVE = 2;
export const SERVER_DOWNLOAD_POLL_MS = 1500;
/** A slot taken by someone else (the route answered 429) is retried, not failed. */
export const SERVER_DOWNLOAD_BUSY_RETRY_MS = 4000;

const TERMINAL = new Set(["done", "error", "cancelled"]);
export const MODEL_DOWNLOAD_BLOCKED = "MODEL_DOWNLOAD_BLOCKED";

// The bridge can wrap a tool denial in an MCP text item and put only a
// generic failure in "error". Never present that item's raw text to the user.
export function deniedModelToolReply(reply) {
  if (reply?.tool !== "download_model" || reply.ok !== false) return false;
  const content = reply.result?.content ?? reply.result;
  return reply.code === MODEL_DOWNLOAD_BLOCKED ||
    String(reply.error ?? "").includes(MODEL_DOWNLOAD_BLOCKED) ||
    (Array.isArray(content) && content.some((part) => part?.text?.includes?.(MODEL_DOWNLOAD_BLOCKED)));
}

/**
 * Every `{ name, url, directory }` the serialized workflow lists as a model, at
 * any depth: the top-level `models` array, and `properties.models` on a node,
 * including nodes inside subgraph definitions.
 */
export function collectWorkflowModels(serialized) {
  const found = [];
  const seen = new Set();
  const walk = (value, depth) => {
    if (!value || typeof value !== "object" || depth > 14) return;
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    if (
      typeof value.url === "string" &&
      typeof value.name === "string" &&
      typeof value.directory === "string" &&
      value.url &&
      value.name &&
      value.directory
    ) {
      found.push({ name: value.name, url: value.url, directory: value.directory });
    }
    for (const key of Object.keys(value)) {
      if (key !== "url") walk(value[key], depth + 1);
    }
  };
  try {
    walk(serialized, 0);
  } catch {
    // A workflow that cannot be walked lists no models; the click stays the browser's.
  }
  return found;
}

function absoluteUrl(url, baseHref) {
  try {
    return new URL(url, baseHref || undefined).href;
  } catch {
    return typeof url === "string" ? url : "";
  }
}

/**
 * The workflow model an anchor is downloading, or null. Matched on the URL; when
 * the same URL is listed under two names, the anchor's own `download` name picks.
 */
export function findWorkflowModel(models, href, downloadAs, baseHref) {
  if (!Array.isArray(models) || !href) return null;
  const target = absoluteUrl(href, baseHref);
  const sameUrl = models.filter((model) => absoluteUrl(model.url, baseHref) === target);
  if (!sameUrl.length) return null;
  return sameUrl.find((model) => downloadAs && model.name === downloadAs) || sameUrl[0];
}

const plainSegment = (value) =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 200 &&
  value === value.trim() &&
  !value.startsWith(".") &&
  !/[\\/:*?"<>|]/.test(value) &&
  ![...value].some((ch) => ch.charCodeAt(0) < 32);

/**
 * The request body for the pack's download route, or the reason the pack cannot
 * take this model. `capability` is the `model_download` object the pack's
 * `/comfyui_mcp_panel/version` reports for this caller.
 *
 * The route validates all of this again; checking here is what lets a model it
 * would refuse (a `.ckpt`, an http URL) keep its ordinary browser download
 * instead of being swallowed and then failed.
 */
export function serverDownloadRequest(model, capability) {
  if (!capability || capability.enabled !== true) return { ok: false, reason: "unavailable" };
  if (!model || typeof model !== "object") return { ok: false, reason: "no_model" };
  let parsed;
  try {
    parsed = new URL(model.url);
  } catch {
    return { ok: false, reason: "bad_url" };
  }
  const schemes = Array.isArray(capability.schemes) ? capability.schemes : ["https"];
  if (!schemes.includes(parsed.protocol.replace(/:$/, ""))) return { ok: false, reason: "scheme" };
  if (parsed.username || parsed.password) return { ok: false, reason: "bad_url" };
  if (Array.isArray(capability.hosts) && (parsed.port || !capability.hosts.includes(parsed.hostname))) {
    return { ok: false, reason: "host" };
  }

  if (!plainSegment(model.name)) return { ok: false, reason: "bad_name" };
  const extensions = Array.isArray(capability.extensions) ? capability.extensions : [];
  const lower = model.name.toLowerCase();
  if (!extensions.some((ext) => typeof ext === "string" && lower.endsWith(ext.toLowerCase()))) {
    return { ok: false, reason: "extension" };
  }

  const parts = String(model.directory).replace(/\\/g, "/").split("/").filter(Boolean);
  if (!parts.length || parts.length > 9 || !parts.every(plainSegment)) {
    return { ok: false, reason: "bad_directory" };
  }
  const [folder, ...rest] = parts;
  const body = { url: model.url, folder, filename: model.name };
  if (rest.length) body.subfolder = rest.join("/");
  return { ok: true, body };
}

/**
 * Runs server-side downloads a few at a time and reports what happened to each.
 *
 *   start(body)  -> { status: <http status>, json: <parsed body or null> }
 *   poll(id)     -> same shape, for GET …/models/download/{id}
 *   onEvent({ type, model, body, ... })
 *       type: "started" | "done" | "exists" | "failed"
 *
 * "Download all" clicks every row at once and the route runs at most three
 * transfers, so the rest wait here instead of being refused. Asking for a model
 * that is already queued or running is a no-op (the row can be clicked twice).
 */
export function createServerDownloadQueue({
  start,
  poll,
  onEvent,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  maxActive = SERVER_DOWNLOAD_MAX_ACTIVE,
  pollMs = SERVER_DOWNLOAD_POLL_MS,
  busyRetryMs = SERVER_DOWNLOAD_BUSY_RETRY_MS,
} = {}) {
  const waiting = [];
  const inFlight = new Set(); // destination keys, queued or running
  let active = 0;

  const keyOf = (body) => `${body.folder}/${body.subfolder || ""}/${body.filename}`;
  const emit = (event) => {
    try {
      onEvent?.(event);
    } catch {
      // A reporter that throws must not strand the transfers behind it.
    }
  };
  const failure = (reply, fallback) =>
    (reply?.json && typeof reply.json.error === "string" && reply.json.error) || fallback;

  async function run(job) {
    const { model, body } = job;
    const blocked = (reply) => {
      if (reply?.json?.code !== MODEL_DOWNLOAD_BLOCKED) return false;
      emit({ type: "failed", model, body, code: MODEL_DOWNLOAD_BLOCKED, message: MODEL_DOWNLOAD_BLOCKED });
      return true;
    };
    let reply;
    for (;;) {
      try {
        reply = await start(body);
      } catch (err) {
        return emit({ type: "failed", model, body, message: err?.message || String(err) });
      }
      if (blocked(reply)) return;
      // Every slot on the server is taken — by the agent, or another tab. Wait.
      if (reply?.status === 429) {
        await sleep(busyRetryMs);
        continue;
      }
      break;
    }
    if (reply?.status === 409 && reply.json?.code === "exists") {
      return emit({ type: "exists", model, body });
    }
    const first = reply?.json;
    if (!reply || reply.status < 200 || reply.status >= 300 || !first || first.ok !== true) {
      return emit({
        type: "failed",
        model,
        body,
        code: first?.code,
        message: failure(reply, `the server answered HTTP ${reply?.status ?? "?"}`),
      });
    }
    let view = first;
    if (!TERMINAL.has(view.status)) emit({ type: "started", model, body, view });
    let misses = 0;
    while (!TERMINAL.has(view.status)) {
      await sleep(pollMs);
      let next;
      try {
        next = await poll(view.id);
      } catch {
        next = null;
      }
      if (blocked(next)) return;
      if (next?.status === 200 && next.json?.ok === true) {
        view = next.json;
        misses = 0;
        continue;
      }
      // The server no longer knows the transfer (it restarted), or stopped answering.
      misses += 1;
      if (next?.status === 404 || misses >= 20) {
        return emit({
          type: "failed",
          model,
          body,
          message:
            next?.status === 404
              ? "the server no longer knows this download (ComfyUI restarted?)"
              : "the server stopped answering about this download",
        });
      }
    }
    if (view.status === "done") return emit({ type: "done", model, body, view });
    return emit({
      type: "failed",
      model,
      body,
      code: view.code,
      message: view.error || `the download ended as "${view.status}"`,
    });
  }

  function pump() {
    while (active < maxActive && waiting.length) {
      const job = waiting.shift();
      active += 1;
      run(job)
        .catch((err) => emit({ type: "failed", model: job.model, body: job.body, message: String(err) }))
        .finally(() => {
          active -= 1;
          inFlight.delete(keyOf(job.body));
          pump();
        });
    }
  }

  return {
    /** Queue one model. Returns false when that destination is already in flight. */
    enqueue(model, body) {
      const key = keyOf(body);
      if (inFlight.has(key)) return false;
      inFlight.add(key);
      waiting.push({ model, body });
      pump();
      return true;
    },
    get pending() {
      return inFlight.size;
    },
  };
}

/**
 * Wrap `anchorProto.click` so a missing-model download click is handed to
 * `enqueue(model, body)` instead of the browser. Everything is decided
 * synchronously, inside the click: the wrapper either takes the click or calls
 * the original with the original arguments.
 *
 * Returns an uninstall function. Installing twice on one prototype is a no-op
 * that returns the first installation's uninstall.
 */
export function installMissingModelDownloads({
  anchorProto,
  getSerializedWorkflow,
  getCapability,
  enqueue,
  baseHref,
  log,
} = {}) {
  if (!anchorProto || typeof anchorProto.click !== "function") return () => {};
  if (anchorProto.click.__cmcpMissingModelDownloads) {
    return anchorProto.click.__cmcpMissingModelDownloads;
  }
  const original = anchorProto.click;

  function click(...args) {
    try {
      if (
        typeof this?.hasAttribute === "function" &&
        this.hasAttribute("download") &&
        this.target === "_blank" &&
        this.href
      ) {
        const capability = getCapability?.();
        if (capability && capability.enabled === true) {
          const model = findWorkflowModel(
            collectWorkflowModels(getSerializedWorkflow?.()),
            this.href,
            this.getAttribute("download"),
            typeof baseHref === "function" ? baseHref() : baseHref,
          );
          const request = model ? serverDownloadRequest(model, capability) : null;
          if (request?.ok) {
            enqueue(model, request.body);
            return undefined;
          }
        }
      }
    } catch (err) {
      try {
        log?.(err);
      } catch {
        // fall through to the browser's own download
      }
    }
    return original.apply(this, args);
  }

  const uninstall = () => {
    if (anchorProto.click === click) anchorProto.click = original;
  };
  Object.defineProperty(click, "__cmcpMissingModelDownloads", { value: uninstall });
  anchorProto.click = click;
  return uninstall;
}
