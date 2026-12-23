// #1184 — the ORDER in which a backend switch commits.
//
// `connectBackend()` used to commit the new backend to memory, to localStorage and to the
// UI, and only then check whether the old provider's session could be durably invalidated.
// When that check failed it returned — leaving the panel persistently claiming a backend it
// had never connected to:
//
//   - `STORAGE_KEY_BACKEND` outlives the tab, and on reload the runtime pick WINS over the
//     saved Settings default, so the aborted choice is adopted permanently;
//   - prefs hold the new backend's model/effort while the old socket is live, which is the
//     stale cross-backend push the reseed exists to prevent;
//   - `endTurnLocally()` has already cleared the working indicator and MID_TASK_KEY for a
//     turn that may still be running on the old provider, and the `client.stop()` that
//     normally accompanies that never runs on this path.
//
// COMMIT LATER, DO NOT ROLL BACK. Rollback would have to restore every piece of state. Ordering the invalidate first leaves the
// failure path with nothing to undo, which is why this module is an ORDER rather than a
// repair.
//
// It is a module because the defect is an ordering property. Asserting order inside the
// 1.7MB panel IIFE is not possible, and an outcome-only test passes against the buggy order
// just as happily as against the fixed one.

// ---------------------------------------------------------------------------
// THE HANDOVER. Each backend keeps its own conversation and its own orchestrator-keyed
// session (mcp#884/#897), so a switch does two things to the outgoing side:
//
//   - its THREAD keeps its sessionId, so switching back resumes it. Only the TAB pointer
//     is cleared, because that one would leak across backends;
//   - whatever is armed for the next message is DROPPED. The new agent may belong to
//     another company, so it gets nothing of the earlier chat unless the user asks.
// ---------------------------------------------------------------------------

/** What a switch did, for the caller's disclosure and for tests. */
export const BACKEND_SWITCH = Object.freeze({
  SWITCHED: "switched",
  /** Not a switch at all: a first connect, or a re-pick of the live backend. */
  CONNECTED: "connected",
  /** The old provider's session could not be durably invalidated; nothing was committed. */
  INVALIDATE_FAILED: "invalidate_failed",
});

/**
 * Run a backend switch in an order where nothing is committed until it is legal.
 *
 * Every effect is injected so the panel can pass closures over its real state and a test
 * can pass recorders. The panel keeps its own intra-block ordering inside `commitSelection`
 * — `renderBackendChips` highlights on `selectedBackend` and `connectAgent` POSTs it, so
 * those writes must stay together and must precede the connect.
 *
 * @param {string} id the backend being switched to
 * @param {{
 *   liveBackend: () => string|null,   // `connectedBackend`, READ LATE (see below)
 *   pickedBackend: () => string|null, // `selectedBackend`
 *   invalidate: (opts: {preserveThreadSession: boolean}) => Promise<boolean>,
 *   seedPrefs: (id: string) => void,
 *   commitSelection: (id: string) => void,
 *   endTurn: () => void,
 *   disarm: () => void,               // drop everything armed for the next message
 *   teardownAndConnect: (id: string) => void,
 *   disclose: (reason: string) => void,
 * }} effects
 * @returns {Promise<{switched: boolean, reason: string}>}
 */
export async function runBackendSwitch(id, effects) {
  const {
    liveBackend,
    pickedBackend,
    invalidate,
    seedPrefs,
    commitSelection,
    endTurn,
    disarm,
    teardownAndConnect,
    disclose,
  } = effects;

  const startedOn = liveBackend();
  // Computed from `connectedBackend`, which none of the commits below touch — it is written
  // only at its declaration and by the `onModels` handshake. That is what makes deciding
  // this before committing anything equivalent to deciding it after.
  const switching = startedOn !== null && startedOn !== id;
  // Which backend is live once the await (if any) is done. Same as `startedOn` unless a
  // handshake landed underneath us.
  let landedOn = startedOn;

  if (switching) {
    // THE ONLY AWAIT BEFORE A COMMIT, and the non-switching path must never reach it: a
    // first connect and a re-pick of the live backend stay fully synchronous, so neither is
    // ever gated on the history store's health.
    //
    // `preserveThreadSession` (mcp#884): the outgoing THREAD keeps its sessionId. The old
    // unconditional clear was correct when a switch meant the session was gone; now the
    // orchestrator keys sessions per backend, so the outgoing backend's session outlives
    // this switch and its thread must keep pointing at it. The TAB pointer is still cleared.
    const invalidated = await invalidate({ preserveThreadSession: true });

    // THE INVALIDATE IS DESTRUCTIVE BEFORE IT REPORTS, and an earlier version of this file
    // claimed the opposite. `invalidateDurableAgentSession` clears the session key, nulls
    // `thread.sessionId` and persists — and only THEN consults `flush()` for the boolean it
    // returns. So "it failed, therefore nothing happened" was never true: by the time we
    // learn the answer the old session's resume pointer is already gone, whatever it says.
    //
    // That is why the turn is ended HERE rather than with the commits below. The old order
    // ended it before the invalidate, so a failure left the two consistent. Ending it only
    // on success left MID_TASK_KEY armed against a session pointer that no longer exists,
    // and the mid-task nudge would later fire into a brand-new empty session telling the
    // agent it "resumed with full context" — the exact false-reassurance class this repo
    // keeps fixing. A turn whose session id has been destroyed cannot resume, so it ends,
    // and both abort paths below inherit that.
    endTurn();

    if (!invalidated) {
      // Honest now in a narrower sense than the first draft of this comment claimed: no
      // BACKEND state has been committed, so the panel is still on the old provider and
      // "reconnect is paused" is true of the switch. It is not true of the session, which
      // is already invalid — see #1198 for the part this ordering cannot fix.
      disclose(BACKEND_SWITCH.INVALIDATE_FAILED);
      return { switched: false, reason: BACKEND_SWITCH.INVALIDATE_FAILED };
    }
    // RE-READ, because awaiting opened a window this function did not have before: a
    // handshake landing during the invalidate writes `connectedBackend` underneath us.
    //
    // PROCEED, DO NOT ABORT — the first version of this guard returned here, and that was
    // worse than the race it was guarding. By this point the session has already been
    // invalidated, so aborting left the user with a destroyed session, no connect, and their
    // explicit pick silently dropped. An explicit click must not lose to a handshake that
    // happened to land during it.
    //
    // What the re-read is actually FOR is `switching`, which was decided against a backend
    // that may no longer be live. If the handshake landed on the very backend being asked
    // for, this is no longer a switch, and the result must say so. The commits below run
    // either way.
    landedOn = liveBackend();
  }
  const stillSwitching = switching && landedOn !== id;

  // From here everything commits, in the panel's original order.
  //
  // `pickedBackend()` is consulted ONLY when there is no live backend — and that is exactly
  // the path with no await, so nothing can move underneath it. Reading it before or after
  // the guard above is therefore unobservable, and it was briefly changed to a late read on
  // the theory that the `backends` auto-pick (which writes `selectedBackend` WITHOUT
  // `connectedBackend`, so it does slip past the supersede check) could stale it. It cannot:
  // when that writer can run, this expression has already resolved to `startedOn`.
  const prevBackend = startedOn || pickedBackend();
  if (id !== prevBackend) seedPrefs(id);
  commitSelection(id);

  // `prevBackend` as well as `switching`: after a reload a pick can change the agent
  // before there is a live one to switch from.
  if (switching || id !== prevBackend) disarm();

  teardownAndConnect(id);
  return { switched: stillSwitching, reason: stillSwitching ? BACKEND_SWITCH.SWITCHED : BACKEND_SWITCH.CONNECTED };
}
