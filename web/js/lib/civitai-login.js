// Only the local callback listener handles the code. The panel receives an
// opaque attempt id so closing one browser can never cancel a newer login.
const ROOT = "/comfyui_mcp_panel/civitai/oauth";
const LOGIN_MS = 240000;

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
  staySignedIn = false, signal, wait = waitForPoll, now = Date.now,
}) {
  if (!popup) return { status: "blocked" };
  let attempt;
  let complete = false;
  let retired = false;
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
  const deadline = now() + LOGIN_MS;
  try {
    popup.opener = null;
    const res = await api.fetchApi(ROOT + "/start?stay_signed_in=" + (staySignedIn ? "1" : "0"), {
      method: "POST", signal: AbortSignal.timeout(12000),
    });
    if (res.status === 403) return { status: "local" };
    if (!res.ok) return { status: "failed" };
    const start = await res.json();
    if (typeof start.attempt !== "string" || !start.attempt) return { status: "failed" };
    attempt = encodeURIComponent(start.attempt);
    if (signal.aborted) return { status: "cancelled" };
    signal.addEventListener("abort", cancel, { once: true });
    const target = new URL(start.authorize_url);
    if (target.origin !== "https://auth.civitai.com" || target.pathname !== "/api/auth/oauth/authorize" ||
        target.username || target.password) return { status: "failed" };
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
    try { popup.close(); } catch { /* provider may have isolated the window */ }
  }
}
