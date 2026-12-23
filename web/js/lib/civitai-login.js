// The callback listener on the ComfyUI computer normally handles the code. The
// panel receives an opaque attempt id so closing one browser can never cancel a
// newer login. A browser on another computer cannot reach that listener, so there
// comfyui-mcp beside the browser receives the return (catchReturn), or the user
// pastes the address. ComfyUI redeems it. The code in it is useless without the
// PKCE verifier, which never leaves ComfyUI.
const ROOT = "/comfyui_mcp_panel/civitai/oauth";
const LOGIN_MS = 240000;
const REMOTE_LOGIN_MS = 600000;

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

export async function signInToCivitai(api, popup, {
  staySignedIn = false, remote = false, catchReturn, onStarted, signal, wait = waitForPoll, now = Date.now,
}) {
  if (!popup) return { status: "blocked" };
  let attempt;
  let complete = false;
  let retired = false;
  let catcher = null;
  let redeem;
  function cancel() {
    if (!complete && attempt && !retired) {
      retired = true;
      // The listener has its own expiry even if this browser has disconnected.
      try {
        void api.fetchApi(ROOT + "/cancel?attempt=" + attempt, {
          method: "POST", signal: AbortSignal.timeout(5000),
        }).catch(() => {});
      } catch { /* best effort */ }
    }
  }
  const deadline = now() + (remote ? REMOTE_LOGIN_MS : LOGIN_MS);
  try {
    popup.opener = null;
    if (remote && catchReturn) {
      try { catcher = await catchReturn((address) => { redeem?.(address).catch(() => {}); }); }
      catch { /* the address can still be pasted */ }
      if (signal.aborted) return { status: "cancelled" };
    }
    const res = await api.fetchApi(ROOT + "/start?stay_signed_in=" + (staySignedIn ? "1" : "0") +
      (catcher ? "&callback_port=" + catcher.port : ""), {
      method: "POST", signal: AbortSignal.timeout(12000),
    });
    if (res.status === 403) return { status: "rejected" };
    if (!res.ok) return { status: "failed" };
    const start = await res.json();
    if (typeof start.attempt !== "string" || !start.attempt) return { status: "failed" };
    attempt = encodeURIComponent(start.attempt);
    if (signal.aborted) return { status: "cancelled" };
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
    popup.location.replace(target.href);

    // Wait for each status read before starting another. A failed read must
    // not hang the flow or falsely label it signed out.
    while (!signal.aborted && now() < deadline) {
      await wait(Math.min(2000, deadline - now()), signal);
      if (signal.aborted) break;
      try {
        const reply = await api.fetchApi(ROOT + "/status?attempt=" + attempt, {
          signal: AbortSignal.timeout(12000), cache: "no-store",
        });
        if (!reply.ok) continue;
        const state = await reply.json();
        if (signal.aborted) break;
        if (state.signed_in === true) {
          complete = true;
          return { status: "signed_in", refreshable: !!state.refreshable };
        }
        if (state.pending === false && now() < deadline) return { status: "failed" };
      } catch { /* A transient disconnect still has the same deadline. */ }
    }
    return { status: signal.aborted ? "cancelled" : "timeout" };
  } catch {
    return { status: "failed" };
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    catcher?.stop();
    try { popup.close(); } catch { /* provider may have isolated the window */ }
  }
}
