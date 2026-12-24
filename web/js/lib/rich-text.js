// Turns HTML that somebody else wrote (an agent's reply, a model description) into
// HTML the panel may show.
//
// DOMPurify removes scripts. The rules here add one thing: the text cannot make the
// browser contact another address by itself. A picture, sound or video from this
// ComfyUI is shown. One from anywhere else becomes a link, so it loads only when the
// user opens it.

const PLAIN_HTML = { USE_PROFILES: { html: true }, FORBID_TAGS: ["style", "form"] };
const LOADS_BY_ITSELF = ["srcset", "poster", "background"];
const STYLE_FUNCTIONS = new Set(["rgb", "rgba", "hsl", "hsla", "calc", "var"]);

const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/;

/** The address the page may load without being asked, or null: a file from this ComfyUI's
 *  own /view route or the panel's CivitAI pictures, or data in the page. An agent may write
 *  127.0.0.1 where the page says localhost. That becomes the page's own address, so the
 *  browser still contacts nothing else. */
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
  if (!/\/(view|comfyui_mcp_panel\/civitai\/media)$/.test(url.pathname)) return null;
  if (url.origin === page.origin) return value;
  const sameComputer = url.protocol === page.protocol && url.port === page.port
    && LOOPBACK.test(url.hostname) && LOOPBACK.test(page.hostname);
  return sameComputer ? page.origin + url.pathname + url.search : null;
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
    const src = node.getAttribute("src");
    if (src === null) return;
    const own = ownMedia(src, pageUrl);
    if (own !== null) {
      if (own !== src) node.setAttribute("src", own);
      return;
    }
    node.removeAttribute("src");
    node.setAttribute("hidden", "");
    if (src.trim()) linkInstead(node, src, pageUrl);
  });
}

export function sanitizeRichText(DOMPurify, html) {
  return DOMPurify.sanitize(html, PLAIN_HTML);
}
