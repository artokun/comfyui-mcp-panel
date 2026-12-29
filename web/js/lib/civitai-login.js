// Signing in to CivitAI over the bridge. comfyui-mcp starts the sign-in, receives
// CivitAI's return on a 127.0.0.1 port of its own computer and redeems it. A browser on
// another computer cannot reach that port, so there the user pastes the address. The code
// in it is useless without the PKCE verifier, which never leaves comfyui-mcp. The panel
// holds an opaque attempt id, so closing one browser can never cancel a newer login.
import { CivitaiBridgeError } from "./civitai-bridge.js";

const LOGIN_MS = 600000;
const SLOW_MS = 3000;
// comfyui-mcp keeps one attempt, and a new start ends the running one. So a start that
// was given up on must have been answered before the next one is asked for.
let lastStart = Promise.resolve();

function waitForPoll(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/** The window CivitAI opens in. Call open() and show() inside the click, or the
 *  browser blocks them. Until CivitAI's address is known it shows `text`. */
export function signInWindow(text) {
  let win = null;
  let href = null;
  const load = () => {
    try {
      // CivitAI's page must not be able to reach this one. From here on the browser
      // no longer lets this page bring that window to the front, either.
      win.opener = null;
      // A link of the window's own, or CivitAI hears this page's address as the Referer.
      const link = win.document.createElement("a");
      link.rel = "noreferrer";
      link.href = href;
      win.document.body.append(link);
      link.click();
    } catch { /* closed by the user: show() opens it again */ }
  };
  function open() {
    try { win = window.open("", "_blank", "width=520,height=720"); } catch { win = null; }
    if (!win) return false;
    if (href) { load(); return true; }
    try {
      // Opening the document from here gives it this page's address, not about:blank.
      const doc = win.document;
      doc.open();
      doc.close();
      doc.title = text;
      doc.documentElement.lang = document.documentElement.lang;
      const look = getComputedStyle(document.documentElement);
      const color = (name, fallback) => look.getPropertyValue(name).trim() || fallback;
      doc.body.style.cssText = "margin:0;min-height:100vh;display:grid;place-items:center;" +
        "font:16px system-ui,sans-serif;text-align:center";
      // ComfyUI's own palette: the panel's tokens are not defined on <html>.
      doc.body.style.background = color("--comfy-menu-bg", "#18181b");
      doc.body.style.color = color("--fg-color", "#fafafa");
      const line = doc.createElement("p");
      line.dir = "auto";
      line.setAttribute("role", "status");
      line.textContent = text;
      doc.body.append(line);
    } catch { /* an empty window still works */ }
    return true;
  }
  return {
    open,
    show() {
      if (href || !win || win.closed) return open();
      win.focus();
      return true;
    },
    say(message) {
      if (href) return;
      try { win.document.querySelector("p").textContent = message; } catch { /* closed */ }
    },
    // Only until CivitAI loads. Afterwards its pages may be isolated, and then the
    // browser calls a window closed that is still open.
    get closed() { return !href && !!win?.closed; },
    location: { replace(url) { href = url; load(); } },
    // Once CivitAI is in it the browser refuses this. The return page closes it then.
    close() { try { win.close(); } catch { /* already gone */ } },
  };
}

/** `request(op, fields)` asks comfyui-mcp (civitai-bridge.js). */
export async function signInToCivitai(request, popup, {
  staySignedIn = false, onStarted, onSlow, signal, wait = waitForPoll, now = Date.now,
}) {
  if (!popup) return { status: "blocked" };
  let attempt;
  let complete = false;
  let watch;
  // The attempt has its own expiry even if this browser has disconnected.
  const retire = (id) => { request("signin_cancel", { attempt: id }).catch(() => {}); };
  function cancel() {
    if (!complete && attempt) retire(attempt);
    attempt = null;
  }
  // Says so while comfyui-mcp takes long over an answer. Resolves to null on cancel.
  async function answered(answer) {
    let stop;
    const cancelled = new Promise((resolve) => { stop = () => resolve(null); });
    signal.addEventListener("abort", stop, { once: true });
    let slow = false;
    const timer = setTimeout(() => { slow = true; onSlow?.(true); }, SLOW_MS);
    try { return await Promise.race([answer, cancelled]); }
    finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      if (slow && !signal.aborted) onSlow?.(false);
    }
  }
  try {
    const started = lastStart.then(() => (signal.aborted ? null : request("signin_start", { stay_signed_in: staySignedIn })));
    lastStart = started.then(() => {}, () => {});
    // Closing the window while it still waits for comfyui-mcp ends the sign-in.
    const closed = new Promise((resolve) => {
      watch = setInterval(() => { if (popup.closed) resolve(null); }, 250);
    });
    const start = await answered(Promise.race([started, closed]));
    clearInterval(watch);
    if (signal.aborted || popup.closed) {
      // comfyui-mcp may still be about to open this attempt.
      started.then((late) => { if (late?.attempt) retire(late.attempt); }).catch(() => {});
      return signal.aborted ? { status: "cancelled" } : { status: "failed", reason: "window_closed" };
    }
    if (typeof start.attempt !== "string" || !start.attempt) return { status: "failed" };
    const mine = attempt = start.attempt;
    signal.addEventListener("abort", cancel, { once: true });
    const target = new URL(start.authorize_url);
    if (target.origin !== "https://auth.civitai.com" || target.pathname !== "/api/auth/oauth/authorize" ||
        target.username || target.password) return { status: "failed" };
    // Resolves once comfyui-mcp took the address, rejects why not. `wrong_address` asks
    // for it again; any other refusal ends the attempt, which the poll below reports.
    onStarted?.((address) => request("signin_complete", { attempt: mine, address }));
    // For a plain window. signInWindow() is a wrapper: its load() cuts the real link.
    popup.opener = null;
    popup.location.replace(target.href);
    const deadline = now() + LOGIN_MS;

    // Wait for each status read before starting another. A failed read must
    // not hang the flow or falsely label it signed out.
    while (!signal.aborted && now() < deadline) {
      await wait(Math.min(2000, deadline - now()), signal);
      if (signal.aborted) break;
      try {
        const state = await answered(request("status", { attempt: mine }));
        if (signal.aborted) break;
        if (state.signed_in === true) {
          complete = true;
          return { status: "signed_in", refreshable: !!state.refreshable };
        }
        if (state.pending === false && now() < deadline) return { status: "failed", reason: "ended" };
      } catch { /* A transient disconnect still has the same deadline. */ }
    }
    return { status: signal.aborted ? "cancelled" : "timeout" };
  } catch (error) {
    return error instanceof CivitaiBridgeError ? { status: "failed", error } : { status: "failed" };
  } finally {
    clearInterval(watch);
    signal.removeEventListener("abort", cancel);
    cancel();
    try { popup.close(); } catch { /* provider may have isolated the window */ }
  }
}
