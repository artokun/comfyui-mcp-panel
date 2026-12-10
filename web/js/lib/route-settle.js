// Waiting for the bridge route to catch up with the canvas before a chat message
// is dispatched.
//
// A first save re-keys this tab's route (`tmp:<id>` → `wf:<path>`), and the
// grounding save before a first chat message IS a first save. The orchestrator
// learns the new route from the next hello, which the 600 ms workflow poll sends.
// A `user_message` carries no tab id, so the bridge client refuses to write one
// while the advertised route is stale (#1095) — correctly: it would be routed by
// the binding the socket still has.
//
// The composer dispatched straight after the save, inside that window, on every
// first message from an unsaved tab. The refusal is a plain "not sent" with no
// retry, so the message sat in the pending tray as failed under a thinking
// indicator that nothing was ever going to end.
//
// So the composer waits for the route here instead: bounded, and asking for the
// re-advertise once rather than leaving it to the next poll tick. A wait that runs
// out changes nothing — the send is attempted, refused, and reported as before.

export const ROUTE_SETTLE_TIMEOUT_MS = 5000;
export const ROUTE_SETTLE_INTERVAL_MS = 40;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const defaultNow = () =>
  typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();

/**
 * Resolve once the advertised route is current.
 *
 * @param {{
 *   isStale: () => boolean,   is the socket still advertised under an old route?
 *   kick?: () => void,        ask for the re-advertise now (called once, only if stale)
 *   sleep?: (ms: number) => Promise<void>,
 *   now?: () => number,       monotonic clock
 *   timeoutMs?: number,
 *   intervalMs?: number,
 * }} deps
 * @returns {Promise<boolean>} true when the route is current, false when the wait ran out
 */
export async function awaitAdvertisedRoute({
  isStale,
  kick,
  sleep = defaultSleep,
  now = defaultNow,
  timeoutMs = ROUTE_SETTLE_TIMEOUT_MS,
  intervalMs = ROUTE_SETTLE_INTERVAL_MS,
} = {}) {
  // An unreadable route is not a route known to be stale: fail open, as the gate does.
  const stale = () => {
    try {
      return isStale?.() === true;
    } catch {
      return false;
    }
  };
  if (!stale()) return true;
  try {
    kick?.();
  } catch {
    // The poll re-advertises on its own; a failed nudge only costs time.
  }
  const deadline = now() + timeoutMs;
  while (stale()) {
    if (now() >= deadline) return false;
    await sleep(intervalMs);
  }
  return true;
}
