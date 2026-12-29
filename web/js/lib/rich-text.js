// Turns HTML that somebody else wrote (an agent's reply, a model description) into
// HTML the panel may show.
//
// DOMPurify removes scripts. The rules here add one thing: the text cannot make the
// browser contact another address by itself. A result of ComfyUI is asked for at the page's
// own address, whatever host the text names. A CivitAI picture is asked for at CivitAI's
// picture server, without a word about this page. Everything else becomes a link, so it
// loads only when the user opens it.

import { civitaiPicture, civitaiPictureParts } from "./civitai-direct.js";
import { dropMediaIn, showMedia } from "./civitai-media.js";

const PLAIN_HTML = { USE_PROFILES: { html: true }, FORBID_TAGS: ["style", "form"] };
const LOADS_BY_ITSELF = ["srcset", "poster", "background"];
const STYLE_FUNCTIONS = new Set(["rgb", "rgba", "hsl", "hsla", "calc", "var"]);

const MEDIA_TAGS = new Set(["IMG", "VIDEO", "AUDIO", "SOURCE"]);
const FOLDERS = new Set(["output", "input", "temp"]);
const CIVITAI_PICTURE = /^\/xG1nkqKTMzGDvpLrqFT7WA\/([0-9a-f-]{36})(?:\/([A-Za-z0-9_=,-]{1,200}))?\/[^/]*?(?:\.(\w+))?$/i;
/** The panel's own CivitAI address until 1.3.1. Old chats still hold it. */
const OLD_CIVITAI = "/comfyui_mcp_panel/civitai/media";
/** Holds the address as the text gave it, for the link if our server has no such file. */
const WRITTEN = "data-cmcp-written";
/** Holds the address of a CivitAI video, which must not load by itself (civitai-media.js). */
const VIDEO = "data-cmcp-civitai-video";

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

/** The checked address of a CivitAI picture or video that the text names, or null. */
function civitaiMedia(url) {
  if (url.pathname.endsWith(OLD_CIVITAI)) {
    const [uuid, transform, ext] = ["uuid", "transform", "ext"].map((name) => url.searchParams.get(name));
    return civitaiPicture(uuid ?? "", transform ?? "width=450", ext ?? "jpeg");
  }
  if (url.protocol !== "https:" || url.host !== "image.civitai.com") return null;
  let path;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  const [, uuid, transform = "original=true", ext = "jpeg"] = CIVITAI_PICTURE.exec(path) ?? [];
  return uuid ? civitaiPicture(uuid, transform, ext.toLowerCase()) : null;
}

/** The address the page may load without being asked, or null. A result of ComfyUI (/view)
 *  is requested anew from this page's own server, from the checked parameters only, so the
 *  host in the text is never contacted: the agent may know this ComfyUI by another address
 *  than the browser. A CivitAI picture is built anew too, for CivitAI's picture server.
 *  Data in the page is kept as it is. */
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
  if (!/\/view$/.test(url.pathname)) return civitaiMedia(url);
  const params = resultFile(url.searchParams, url.origin === page.origin ? "output" : "");
  if (!params) return null;
  const own = new URL("api/view", page);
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
  if (player !== node && (player.hasAttribute("src") || player.hasAttribute(VIDEO) || player.querySelector("source[src]"))) return;
  player.setAttribute("hidden", "");
  player.setAttribute("style", "display:none"); // a display rule for pictures would beat "hidden"
  if (address.trim()) linkInstead(player, address, pageUrl);
}

/** A picture goes to CivitAI without a Referer. A video always sends one, so its address is
 *  only noted, on the player, and showRichText() loads it. */
function placeCivitai(node, address, src, pageUrl) {
  node.removeAttribute("src");
  const written = new URL(src, pageUrl).href;
  if (node.tagName === "IMG") {
    node.setAttribute("referrerpolicy", "no-referrer"); // before the address
    node.setAttribute("src", address);
    node.setAttribute(WRITTEN, written);
    return;
  }
  const player = node.tagName === "SOURCE" ? node.closest("video") : node;
  if (player?.tagName !== "VIDEO") {
    dropMedia(node, src, pageUrl);
  } else if (!player.hasAttribute("src") && !player.hasAttribute(VIDEO)) {
    player.setAttribute(VIDEO, address);
    player.setAttribute(WRITTEN, written);
  }
}

/** The server had no such file: show the address that the text named. */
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
    for (const name of [WRITTEN, VIDEO, "referrerpolicy"]) node.removeAttribute(name); // only we may set them
    const src = node.getAttribute("src");
    if (src === null) return;
    const own = MEDIA_TAGS.has(node.tagName) ? ownMedia(src, pageUrl) : null;
    if (own === null) {
      dropMedia(node, src, pageUrl);
    } else if (civitaiPictureParts(own)) {
      placeCivitai(node, own, src, pageUrl);
    } else if (own !== src) {
      node.setAttribute("src", own);
      node.setAttribute(WRITTEN, new URL(src, pageUrl).href);
    }
  });
}

export function sanitizeRichText(DOMPurify, html) {
  return DOMPurify.sanitize(html, PLAIN_HTML);
}

/** Loads a noted video once it comes into view, so an old chat does not fetch all of its. */
let whenSeen = null;
function loadWhenSeen(video) {
  whenSeen ??= new IntersectionObserver((entries) => {
    for (const { isIntersecting, target } of entries) {
      if (!isIntersecting) continue;
      whenSeen.unobserve(target);
      showMedia(target, target.getAttribute(VIDEO));
    }
  });
  whenSeen.observe(video);
}

/** Shows the text in `el`. Error events don't bubble, so they are caught on the way down. */
export function showRichText(DOMPurify, el, html) {
  el.addEventListener("error", onMediaError, true); // the same function is added only once
  dropMediaIn(el);
  el.innerHTML = sanitizeRichText(DOMPurify, html);
  for (const video of el.querySelectorAll(`[${VIDEO}]`)) loadWhenSeen(video);
}
