// Direct local bridge — an https pod page reaching the comfyui-mcp on THIS computer
// without the tunnel.
//
// THE PROBLEM. On an https page (a remote pod) the panel used only the wss:// tunnel
// the user's comfyui-mcp advertises. A quick tunnel's hostname is not usable until
// Cloudflare publishes it, which has been seen to take five minutes, and every start of
// comfyui-mcp (a restart, a self-update) makes a new tunnel. All that time the panel sat
// unconnected, although in the usual setup the browser and comfyui-mcp are on the same
// computer and a loopback dial reaches it at once: browsers exempt loopback from
// mixed-content blocking, and the panel's own token-less fallback dial was already
// arriving there — and being refused only because it carried no token.
//
// WHAT THIS DOES. The advertisement carries two things: the tunnel URL with the bridge
// token in its query (`url`), and the loopback address comfyui-mcp bound (`local_url`).
// Once the tunnel URL's pairing signature has verified, this builds the loopback URL
// with that same token. The orchestrator's listener is the one the tunnel forwards to,
// so it accepts the token whichever way the connection arrives. The panel dials that
// first and uses the tunnel when it does not open.
//
// WHAT IS SENT WHERE. The token goes to a loopback port on the browser's own computer
// and nowhere else. A bridge that asks for a proof (`proof=1`) puts its port in the URL
// that is signed, as `local`, and only that port is dialled, so nobody else can pick
// where the proof goes. An older bridge has only `local_url`, which is not signed: from
// it just the host and port are taken, and no proof is ever sent there. Nothing is built
// at all until the tunnel URL has verified under this browser's pairing code.
//
// ONE KNOWN LIMIT. A listener that takes any token cannot be told apart from the paired
// comfyui-mcp. If the browser's computer runs its own token-less (local-mode)
// orchestrator on the advertised port while the paired one runs on ANOTHER computer,
// this dial reaches the local one. That is the same thing the panel's token-less
// fallback dial has always done on an https page; here it happens first instead of last.

import { acceptableLoopbackBridgeUrl } from "./advertised-bridge-url.js";

/** How long a direct dial may stay unopened. A loopback connect answers in
 *  milliseconds; the wait is for a browser permission prompt nobody has answered. */
export const DIRECT_LOCAL_OPEN_TIMEOUT_MS = 3000;

/** How long a failed direct URL is left alone before it is tried again. */
export const DIRECT_LOCAL_RETRY_MS = 5 * 60 * 1000;

/**
 * The loopback URL that reaches the same bridge as a VERIFIED tunnel URL, or null.
 *
 * `secureUrl` must be the wss:// URL whose pairing signature the caller verified; its
 * `token` is the credential. `localUrl` contributes its origin only.
 */
export function directLocalBridgeUrl({ secureUrl, localUrl } = {}) {
  if (typeof secureUrl !== "string" || !secureUrl.startsWith("wss://")) return null;
  let token;
  let origin;
  try {
    const { searchParams } = new URL(secureUrl);
    token = searchParams.get("token");
    const port = searchParams.get("local");
    // A bridge that wants a proof names its port inside the signed URL.
    const signed = searchParams.get("proof") === "1";
    const local = acceptableLoopbackBridgeUrl(
      signed ? (/^\d{1,5}$/.test(port ?? "") ? `ws://127.0.0.1:${port}` : null) : localUrl,
    );
    if (!local) return null;
    const parsed = new URL(local);
    origin = `ws://${parsed.host}`;
  } catch {
    return null;
  }
  if (!token) return null;
  return `${origin}/?token=${encodeURIComponent(token)}`;
}

/**
 * Chooses between the direct URL and the tunnel, and remembers which direct URLs failed.
 *
 * A failure is remembered per direct URL, which embeds the session token: a restarted
 * comfyui-mcp has a new token, so it is tried afresh, while a browser on a different
 * computer stops redialling a port nobody answers for `retryMs`.
 */
export function createDirectLocalPlanner({
  now = () => Date.now(),
  retryMs = DIRECT_LOCAL_RETRY_MS,
  maxEntries = 16,
} = {}) {
  /** direct URL → the verified wss:// URL it stands in for */
  const tunnelOf = new Map();
  /** direct URL → when its last dial failed */
  const failedAt = new Map();
  const remember = (map, key, value) => {
    map.delete(key);
    map.set(key, value);
    while (map.size > maxEntries) map.delete(map.keys().next().value);
  };
  return {
    /**
     * The URL an https page should dial for this advertisement: the direct URL, the
     * tunnel when there is no direct URL or it failed recently, or null when the tunnel
     * URL itself is not usable (unverified, absent).
     */
    choose({ secureUrl, localUrl } = {}) {
      if (typeof secureUrl !== "string" || !secureUrl.startsWith("wss://")) return null;
      const direct = directLocalBridgeUrl({ secureUrl, localUrl });
      if (!direct) return secureUrl;
      const failed = failedAt.get(direct);
      if (failed !== undefined && now() - failed < retryMs) return secureUrl;
      remember(tunnelOf, direct, secureUrl);
      return direct;
    },
    /** True for a URL `choose` handed out as a direct URL. */
    isDirect(url) {
      return tunnelOf.has(url);
    },
    /**
     * Record how a dial ended. Returns the tunnel URL to use instead when a direct dial
     * did not open, otherwise null.
     */
    noteDial(url, opened) {
      const tunnel = tunnelOf.get(url);
      if (tunnel === undefined) return null;
      if (opened) return null;
      remember(failedAt, url, now());
      return tunnel;
    },
  };
}

/**
 * Reports, exactly once, how one dial ended: `report(true)` when it opened,
 * `report(false)` when it closed without opening or sat unopened past `allowanceMs`.
 *
 * The bridge client makes one of these per socket and calls `opened()` / `closed()`
 * from that socket's events. `allowanceMs` of 0 means no time limit (every URL except a
 * direct one). `isCurrent` says whether the socket is still the client's active one, so
 * a socket that was replaced while it hung does not report against its successor.
 */
export function trackDial({
  allowanceMs = 0,
  isCurrent = () => true,
  report = () => {},
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  // Latched by the first report; everything after it is ignored.
  let reported = false;
  let timer = null;
  const finish = (opened) => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    if (reported) return;
    reported = true;
    report(opened);
  };
  if (allowanceMs > 0) {
    timer = setTimer(() => {
      timer = null;
      if (isCurrent()) finish(false);
    }, allowanceMs);
  }
  return {
    opened() {
      finish(true);
    },
    /** The socket closed. A failure only if nothing was reported yet, i.e. it never opened. */
    closed() {
      finish(false);
    },
  };
}
