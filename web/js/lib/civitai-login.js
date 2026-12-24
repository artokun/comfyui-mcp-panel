// The callback listener on the ComfyUI computer normally handles the code. The
// panel receives an opaque attempt id so closing one browser can never cancel a
// newer login. A browser on another computer cannot reach that listener, so there
// comfyui-mcp beside the browser receives the return (catchReturn), or the user
// pastes the address. ComfyUI redeems it. The code in it is useless without the
// PKCE verifier, which never leaves ComfyUI.
const ROOT = "/comfyui_mcp_panel/civitai/oauth";
const LOGIN_MS = 240000;
const REMOTE_LOGIN_MS = 600000;
// A busy ComfyUI can take half a minute to answer. That is slow, not failed.
const START_MS = 240000;
export const READ_MS = 60000;
const SLOW_MS = 3000;
// ComfyUI keeps one attempt, and a new start ends the running one. So a start that
// was given up on must have been answered before the next one is sent.
let lastStart = Promise.resolve();

/** Whether CivitAI's return to 127.0.0.1 can reach ComfyUI from this page. */
export function isLocalComfy(hostname = location.hostname) {
  return ["localhost", "127.0.0.1", "[::1]", "::1"].includes(hostname);
}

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
      win.location.replace(href);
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
    // Once CivitAI is in it the browser refuses this. ComfyUI's return page closes it then.
    close() { try { win.close(); } catch { /* already gone */ } },
  };
}

export async function signInToCivitai(api, popup, {
  staySignedIn = false, remote = false, catchReturn, onStarted, onSlow, signal, wait = waitForPoll, now = Date.now,
}) {
  if (!popup) return { status: "blocked" };
  let attempt;
  let complete = false;
  let retired = false;
  let catcher = null;
  let redeem;
  let watch;
  function retire(id) {
    // The listener has its own expiry even if this browser has disconnected.
    try {
      void api.fetchApi(ROOT + "/cancel?attempt=" + id, {
        method: "POST", signal: AbortSignal.timeout(READ_MS),
      }).catch(() => {});
    } catch { /* best effort */ }
  }
  function cancel() {
    if (!complete && attempt && !retired) {
      retired = true;
      retire(attempt);
    }
  }
  // Says so while ComfyUI takes long over an answer. Resolves to null on cancel.
  async function answered(request) {
    let stop;
    const cancelled = new Promise((resolve) => { stop = () => resolve(null); });
    signal.addEventListener("abort", stop, { once: true });
    let slow = false;
    const timer = setTimeout(() => { slow = true; onSlow?.(true); }, SLOW_MS);
    try { return await Promise.race([request, cancelled]); }
    finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      if (slow && !signal.aborted) onSlow?.(false);
    }
  }
  async function requestStart() {
    const res = await api.fetchApi(ROOT + "/start?stay_signed_in=" + (staySignedIn ? "1" : "0") +
      (catcher ? "&callback_port=" + catcher.port : ""), {
      method: "POST", signal: AbortSignal.timeout(START_MS),
    });
    return { code: res.status, start: res.ok ? await res.json() : null };
  }
  try {
    if (remote && catchReturn) {
      try { catcher = await catchReturn((address) => { redeem?.(address).catch(() => {}); }); }
      catch { /* the address can still be pasted */ }
      if (signal.aborted) return { status: "cancelled" };
    }
    const started = lastStart.then(() => (signal.aborted ? null : requestStart()));
    lastStart = started.then(() => {}, () => {});
    // Closing the window while it still waits for ComfyUI ends the sign-in.
    const closed = new Promise((resolve) => {
      watch = setInterval(() => { if (popup.closed) resolve(null); }, 250);
    });
    let answer;
    try { answer = await answered(Promise.race([started, closed])); }
    catch (error) {
      return { status: "failed", reason: error?.name === "TimeoutError" ? "no_answer" : "unreachable" };
    }
    clearInterval(watch);
    if (signal.aborted || popup.closed) {
      // ComfyUI may still be about to open this attempt.
      started.then((late) => { if (late?.start?.attempt) retire(encodeURIComponent(late.start.attempt)); }).catch(() => {});
      return signal.aborted ? { status: "cancelled" } : { status: "failed", reason: "window_closed" };
    }
    const { code, start } = answer;
    if (code === 403) return { status: "rejected" };
    if (!start) return { status: "failed", reason: "refused", code };
    if (typeof start.attempt !== "string" || !start.attempt) return { status: "failed" };
    attempt = encodeURIComponent(start.attempt);
    signal.addEventListener("abort", cancel, { once: true });
    const target = new URL(start.authorize_url);
    if (target.origin !== "https://auth.civitai.com" || target.pathname !== "/api/auth/oauth/authorize" ||
        target.username || target.password) return { status: "failed" };
    // Resolves true once ComfyUI accepted the address, false to ask for it again.
    // A refused exchange ends the attempt, which the poll below reports.
    redeem = async (address) => {
      const reply = await api.fetchApi(ROOT + "/complete", {
        method: "POST", signal: AbortSignal.timeout(45000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ attempt: start.attempt, address }),
      });
      return reply.status !== 422;
    };
    onStarted?.(redeem, { automatic: !!catcher });
    // For a plain window. signInWindow() is a wrapper: its load() cuts the real link.
    popup.opener = null;
    popup.location.replace(target.href);
    const deadline = now() + (remote ? REMOTE_LOGIN_MS : LOGIN_MS);

    // Wait for each status read before starting another. A failed read must
    // not hang the flow or falsely label it signed out.
    while (!signal.aborted && now() < deadline) {
      await wait(Math.min(2000, deadline - now()), signal);
      if (signal.aborted) break;
      try {
        const state = await answered(api.fetchApi(ROOT + "/status?attempt=" + attempt, {
          signal: AbortSignal.timeout(READ_MS), cache: "no-store",
        }).then((reply) => (reply.ok ? reply.json() : {})));
        if (signal.aborted) break;
        if (state.signed_in === true) {
          complete = true;
          return { status: "signed_in", refreshable: !!state.refreshable };
        }
        if (state.pending === false && now() < deadline) return { status: "failed", reason: "ended" };
      } catch { /* A transient disconnect still has the same deadline. */ }
    }
    return { status: signal.aborted ? "cancelled" : "timeout" };
  } catch {
    return { status: "failed" };
  } finally {
    clearInterval(watch);
    signal.removeEventListener("abort", cancel);
    cancel();
    catcher?.stop();
    try { popup.close(); } catch { /* provider may have isolated the window */ }
  }
}
