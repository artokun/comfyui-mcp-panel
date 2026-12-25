// Turns HTML that somebody else wrote (an agent's reply, a model description) into
// HTML the panel may show.
//
// DOMPurify removes scripts. The rules here add one thing: the text cannot make the
// browser contact another address by itself. A result of ComfyUI or a CivitAI picture is
// asked for at the page's own address, whatever host the text names. Everything else
// becomes a link, so it loads only when the user opens it.

const PLAIN_HTML = { USE_PROFILES: { html: true }, FORBID_TAGS: ["style", "form"] };
const LOADS_BY_ITSELF = ["srcset", "poster", "background"];
const STYLE_FUNCTIONS = new Set(["rgb", "rgba", "hsl", "hsla", "calc", "var"]);

const MEDIA_TAGS = new Set(["IMG", "VIDEO", "AUDIO", "SOURCE"]);
const FOLDERS = new Set(["output", "input", "temp"]);
const CIVITAI_PICTURE = /^\/xG1nkqKTMzGDvpLrqFT7WA\/([0-9a-f-]{36})(?:\/([A-Za-z0-9_=,-]{1,200}))?\/[^/]*?(?:\.(\w+))?$/i;
const CIVITAI_TYPES = new Set(["jpeg", "jpg", "png", "webp", "gif", "mp4", "webm"]);
/** Holds the address as the text gave it, for the link if our server has no such file. */
const WRITTEN = "data-cmcp-written";

/** The parameters of a /view request for a result, or null if they aren't plainly that. */
function resultFile(query, defaultType) {
  const filename = query.get("filename") ?? "";
  const subfolder = query.get("subfolder") ?? "";
  const type = query.get("type") ?? defaultType;
  // eslint-disable-next-line no-control-regex
  if (!filename || /[/\\\x00-\x1f]|\.\.|^blake3:/.test(filename) || !FOLDERS.has(type)) return null;
  // eslint-disable-next-line no-control-regex
  if (/^[/\\]|^\w:|[\x00-\x1f]/.test(subfolder) || subfolder.split(/[/\\]/).includes("..")) return null;
  return { filename, subfolder, type };
}

function civitaiPicture(url) {
  if (url.protocol !== "https:" || url.host !== "image.civitai.com") return null;
  let path;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  const [, uuid, transform = "original=true", ext = "jpeg"] = CIVITAI_PICTURE.exec(path) ?? [];
  return uuid && CIVITAI_TYPES.has(ext.toLowerCase()) ? { uuid, transform, ext: ext.toLowerCase() } : null;
}

/** The address the page may load without being asked, or null. A result of ComfyUI (/view)
 *  or a CivitAI picture is requested anew from this page's own server, from the checked
 *  parameters only, so the host in the text is never contacted: the agent may know this
 *  ComfyUI by another address than the browser. Data in the page is kept as it is. */
export function ownMedia(value, pageUrl) {
  let url;
  let page;
  try {
    page = new URL(pageUrl);
    url = new URL(value, page);
  } catch {
    return null;
  }
  if (url.protocol === "blob:") return value;
  if (url.protocol === "data:") return /^data:(image|audio|video)\//i.test(url.href) ? value : null;
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  let route = "api/view";
  let params = null;
  if (/\/view$/.test(url.pathname)) {
    params = resultFile(url.searchParams, url.origin === page.origin ? "output" : "");
  } else {
    route = "api/comfyui_mcp_panel/civitai/media";
    params = url.pathname.endsWith("/comfyui_mcp_panel/civitai/media")
      ? Object.fromEntries(["uuid", "transform", "ext"].filter((k) => url.searchParams.has(k)).map((k) => [k, url.searchParams.get(k)]))
      : civitaiPicture(url);
  }
  if (!params) return null;
  const own = new URL(route, page);
  own.search = new URLSearchParams(params).toString();
  return own.href;
}

/** Whether an inline style only sets plain values. Any function that is not a colour or
 *  a calculation could name an address, and so could an escaped character. */
export function isPlainStyle(css) {
  if (css.includes("\\")) return false;
  return [...css.matchAll(/([\w-]*)\s*\(/g)].every((m) => STYLE_FUNCTIONS.has(m[1].toLowerCase()));
}

function linkInstead(node, address, pageUrl) {
  let url;
  try {
    url = new URL(address, pageUrl);
  } catch {
    return;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return;
  const inLink = !!node.closest("a");
  const note = node.ownerDocument.createElement(inLink ? "span" : "a");
  note.textContent = node.getAttribute("alt") || url.href;
  if (!inLink) {
    note.setAttribute("href", url.href);
    note.setAttribute("title", url.href);
  }
  node.after(note);
}

/** Takes the address off a picture or player. With nothing left to show, a link follows it. */
function dropMedia(node, address, pageUrl) {
  node.removeAttribute("src");
  const player = (node.tagName === "SOURCE" && node.closest("video,audio")) || node;
  if (player !== node && (player.hasAttribute("src") || player.querySelector("source[src]"))) return;
  player.setAttribute("hidden", "");
  player.setAttribute("style", "display:none"); // a display rule for pictures would beat "hidden"
  if (address.trim()) linkInstead(player, address, pageUrl);
}

/** Our server had no such file: show the address that the text named. */
function onMediaError({ target }) {
  const written = target?.getAttribute?.(WRITTEN);
  if (!written) return;
  target.removeAttribute(WRITTEN);
  dropMedia(target, written, written);
}

/** Adds the rules to a DOMPurify instance. Call once. */
export function addRichTextRules(DOMPurify, pageUrl) {
  DOMPurify.addHook("afterSanitizeAttributes", (node) => {
    if (node.tagName === "A") {
      node.setAttribute("target", "_blank");
      node.setAttribute("rel", "noopener noreferrer nofollow");
    }
    for (const name of LOADS_BY_ITSELF) node.removeAttribute(name);
    if (node.hasAttribute("style") && !isPlainStyle(node.getAttribute("style"))) {
      node.removeAttribute("style");
    }
    node.removeAttribute(WRITTEN); // only we may set it
    const src = node.getAttribute("src");
    if (src === null) return;
    const own = MEDIA_TAGS.has(node.tagName) ? ownMedia(src, pageUrl) : null;
    if (own === null) {
      dropMedia(node, src, pageUrl);
    } else if (own !== src) {
      node.setAttribute("src", own);
      node.setAttribute(WRITTEN, new URL(src, pageUrl).href);
    }
  });
}

export function sanitizeRichText(DOMPurify, html) {
  return DOMPurify.sanitize(html, PLAIN_HTML);
}

/** Shows the text in `el`. Error events don't bubble, so they are caught on the way down. */
export function showRichText(DOMPurify, el, html) {
  el.addEventListener("error", onMediaError, true); // the same function is added only once
  el.innerHTML = sanitizeRichText(DOMPurify, html);
}
