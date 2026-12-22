// Run-completion lifecycle tracker.
//
// ComfyUI fires `executed` once PER output node, so a multi-output run would
// otherwise inject several fragmented image turns into the agent. We BUFFER a
// run's inline image refs (and video descriptors) by prompt_id as `executed`
// events arrive, then deliver ONE consolidated completion when that prompt
// *authoritatively* finishes.
//
// "Authoritative" is the whole point. Completion is keyed on the ComfyUI
// execution lifecycle for a SPECIFIC prompt_id — NOT on a debounce timer. The
// prior implementation flushed on a 1.5s debounce, which fired mid-run whenever
// two output nodes were >1.5s apart (a fast PreviewImage upstream of a slow
// KSampler is the normal shape of many graphs), producing partial batches, wrong
// durations, a prior run's buffer delivered as the current prompt's result, and
// the correct batch being dropped so the agent never resumed (#293/#224/#200/
// #269/#468).
//
// Model (the invariants that make partial/misattributed completion unreachable):
//   • A prompt is ACTIVE from the first sign it is running — `execution_start`
//     OR `executing(node)` (which always precedes that node's `executed`). This
//     is what closes the "missed execution_start" hole: even if the start frame
//     is dropped, the per-node `executing` marks the prompt active before any
//     output is buffered.
//   • The debounce timer NEVER flushes an ACTIVE prompt. While active it simply
//     re-arms (bounded, purely to cap timer churn) and then stops — it never
//     emits a partial batch, so a legitimately long run (video gen can far
//     exceed any fixed cutoff) is always completed by its real end signal with
//     the full batch and correct duration.
//   • The timer's ONLY flush is a last-resort safety net for an ORPHAN buffer we
//     have NO evidence is running (outputs arrived but no start and no
//     executing(node) — i.e. heavily dropped frames). Normal runs are always
//     active, so this path never fires for them.
//   • Authoritative flush triggers, each scoped to ONE prompt_id and carrying the
//     full buffered set: `execution_success(prompt_id)` (primary), the queue
//     going idle via `executing:null` (per-prompt end signal — ComfyUI emits it
//     exactly once at prompt end, never mid-run), and a NEW run starting (which
//     means every prior sequential run is done — flush them first so nothing
//     bleeds into the new run, including a legacy __no_prompt__ buffer).
//   • duration = finish − start, both from the same clock, anchored on the run
//     start and read at flush; a missing start yields a null (omitted) duration,
//     never a bogus 0.0s.
//
// The module owns ONLY lifecycle + buffering + timing. Presentation (note text,
// metadata fetch, sendFrame, video storyboard) stays with the caller via the
// `onFlush` callback, which receives the full, correctly-scoped batch — plus the
// prompt_id `key` for machine-readable attribution — exactly once per completion.

import { mediaSignature, createCompletionDeduper } from "./completion-dedupe.js";
import { parseHistoryEntry } from "./history-reconcile.js";
import { mergeAudioMedia, mergeModel3dMedia, mergeWithheldMedia } from "./node-output-media.js";

export const NO_PROMPT_KEY = "__no_prompt__";

/**
 * Mint a per-queue completion identity. The route/session are diagnostic
 * ownership metadata; the nonce is the generation fence that keeps a reused
 * prompt id from looking like the previous run.
 */
export function createRunCompletionKey(routeId, sessionId, promptId, nonce = null) {
  const route = typeof routeId === "string" ? routeId.trim() : "";
  const prompt = promptId == null ? "" : String(promptId).trim();
  if (!route || !prompt) return null;
  const salt =
    typeof nonce === "string" && nonce.trim()
      ? nonce.trim()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return JSON.stringify([route, sessionId == null ? null : String(sessionId), prompt, salt]);
}

/**
 * @param {object} opts
 * @param {(payload:{key:string, promptId:(string|null), images:any[], videos:any[], durationMs:number|null, finishedAt:(number|null), completionKey?:string, reconciled?:boolean, replayed?:boolean}) => void} opts.onFlush
 *   `finishedAt` is epoch ms. On the LIVE paths it is the flush clock; on the
 *   RECONCILED path (`reconciled:true`) it is the run's real execution_success
 *   time recovered from /history, or **null** when that entry records none —
 *   never the delivery time, which would present a stale replay as fresh (#1199).
 *   Called exactly once per completed prompt that buffered ≥1 image or video,
 *   with the FULL batch for that prompt_id, the correct start→finish duration,
 *   and the prompt_id (`key`/`promptId`) so the delivery can be attributed.
 * @param {() => number} [opts.now]        Clock (injectable for tests).
 * @param {(promptId:(string|null)) => void} [opts.onRepend]  Called after
 *   markUndelivered() re-pends a run, so the wiring can re-arm recovery
 *   (the safety sweep) for the ledger the run just re-entered (#1739).
 * @param {(entries:Array<object>) => void} [opts.onTerminalCompletionStateChange]
 *   Called when a completion released without its prompt-scoped key changes
 *   state, so teardown/reload can preserve the exact media batch.
 * @param {(fn:Function, ms:number) => any} [opts.setTimer]
 * @param {(t:any) => void} [opts.clearTimer]
 * @param {number} [opts.debounceMs]       Orphan-flush / re-arm interval (default 1500).
 * @param {number} [opts.maxRearms]        Re-arm churn cap for an active buffer (default 40).
 */
export function createRunCompletionTracker({
  onFlush,
  onReconcileError,
  onReconcileInterrupted,
  onReconcileGiveUp,
  onCompletionStateChange,
  onTerminalCompletionStateChange,
  // comfyui-mcp#1739 — called AFTER markUndelivered() has re-pended a run. The
  // pending ledger is recovery-driven (reconnect edges + the safety sweep, which
  // SELF-DISARMS the moment it observes an empty ledger), and flush() retires a
  // run OPTIMISTICALLY before the async compose+send resolves — so a send that
  // then fails re-pends a run into a ledger nothing is sweeping. This hook is how
  // the wiring re-arms recovery; without it the re-pend is a silent dead end.
  onRepend,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (t) => clearTimeout(t),
  debounceMs = 1500,
  maxRearms = 40,
  reconcileRetryMs = 3000,
  maxReconcileRetries = 5,
  // #986 — injected so the dedupe window is testable and the tracker keeps no
  // second source of truth for time.
  duplicateWindowMs = 5 * 60 * 1000,
} = {}) {
  if (typeof onFlush !== "function") {
    throw new TypeError("createRunCompletionTracker requires an onFlush callback");
  }
  // INGESTION-BOUNDARY NORMALIZATION: every prompt_id becomes a STRING the instant
  // it enters the tracker (a numeric /prompt id, e.g. 7, would otherwise never
  // `=== "7"` the string ids in /history keys and /queue rows, so a running render
  // would look absent and be given up — codex P1). Because this is the single
  // choke-point for map keys AND the stored ledger id, EVERY downstream comparison
  // (history key lookup, queue row match, fences, delivery) is string-vs-string,
  // closing the whole number-vs-string class at the source. A null/undefined id
  // (no real prompt) collapses to the shared NO_PROMPT_KEY.
  const key = (id) => (id == null ? NO_PROMPT_KEY : String(id));
  const promptIdOf = (k) => (k === NO_PROMPT_KEY ? null : k);
  const deduper = createCompletionDeduper({ ttlMs: duplicateWindowMs, now });
  const buffers = new Map(); // key -> { images: any[], videos: any[], audio: any[], models3d: any[], timer, rearms }
  // A live PreviewImage completion is retained until the caller CONFIRMS its
  // frame reached the agent. If the bridge send fails after execution_success,
  // replay this exact executed batch before falling back to /history. This
  // matters when a remote proxy permits the panel websocket but rejects the
  // separate history request: the panel already has the temp reference and
  // must not throw it away with the failed send.
  //
  // #2234 — VIDEO batches are retained for the same reason, plus a second one:
  // each compose mints a storyboard identity and uploads a unique temp PNG.
  // Rebuilding the batch from /history every sweep would mint a new identity
  // and write another pair of files even though the source video has not
  // changed. Replaying the same video records lets produce() reuse the
  // identity and skip the re-upload. SaveImage (output stills) recovery still
  // uses /history: those refs do not spawn derived temp files.
  const liveReplays = new Map(); // key -> onFlush payload (temp images and/or videos)
  const active = new Set(); // keys ComfyUI currently reports as running
  const starts = new Map(); // key -> start timestamp
  // Keys whose start came from a real lifecycle signal, not a fallback (#986).
  const startObserved = new Set();
  // #370 reconciliation state. A run is PENDING from its first liveness signal
  // until its completion is CONFIRMED delivered to the agent. If the connection
  // drops (WS lost → execution_success missed, OR bridge down → the composed
  // frame silently dropped by sendFrame), the run stays pending and can be
  // recovered on reconnect by reconciling its prompt_id against `/history`.
  const pending = new Map(); // key -> { promptId, at }  (real prompt_ids only)
  // #356 Bug 2 — keys the PANEL queued, populated ONLY by onQueued.
  //
  // Deliberately NOT `pending`: that is populated by the lifecycle too
  // (onExecutionStart and onExecuted both call trackPending), so it holds every run
  // observed on the socket, including ones the user started on the canvas. The
  // media-less completion below exists to honour panel_run's "end your turn and
  // wait" promise, and only a run the panel queued was ever given that promise —
  // so only those may wake the agent when they finish empty.
  const panelQueued = new Set();
  // Two SEPARATE fences, deliberately distinct (codex P1):
  //
  //  • `terminal` — the LIFECYCLE REPLAY fence. A key is here once the prompt has
  //    reached a terminal outcome (success/error/reconcile), and it STAYS here even
  //    if delivery of that outcome is later re-pended for retry. It suppresses a
  //    late/replayed WS lifecycle event (execution_start / executed /
  //    execution_success / execution_error) from re-opening a completed run — which
  //    matters most for execution_start, whose sequential-flush would otherwise
  //    truncate a DIFFERENT currently-active prompt's buffer (#293/#370).
  //
  //  • `delivered` — the DELIVERY / RECONCILE-dedup fence. A key is here once its
  //    completion frame is CONFIRMED delivered. markUndelivered REMOVES it (only
  //    this one) so a bridge-down completion is re-reconciled and re-delivered.
  //
  // Conflating the two (the previous single `delivered` map) meant markUndelivered
  // deleted the replay fence too, so a re-pended prompt's late execution_start was
  // no longer fenced and clobbered a live run. Keeping them separate closes that.
  // Both are `key -> ts` so they can be pruned by AGE (never evicting a fence still
  // doing its job) to bound memory.
  const terminal = new Map();
  const delivered = new Map();
  // A success can arrive before the panel's delayed /prompt response registers
  // this run as panel-queued. Keep only the media-less success that still needs
  // the panel_run promise applied; onQueued consumes it exactly once.
  const terminalNoMediaSuccess = new Map(); // key -> { promptId, durationMs, finishedAt, at }
  // A panel_run completion can finish before the delayed /prompt response gives
  // us the id's route-scoped delivery key. Hold the complete payload until
  // onQueued can attach that key; otherwise the ordinary unkeyed path marks it
  // delivered and the later prompt receipt has nothing to replay.
  const terminalNoKeyCompletion = new Map(); // key -> payload
  // The timeout fallback may already have emitted an unkeyed frame, but it must
  // remain recoverable until the delayed /prompt identity binds it.
  const terminalNoKeyFlushed = new Set(); // keys whose unkeyed fallback was sent
  // A dispatch owns its own bounded hold and delayed-receipt grace window. The
  // production path can overlap two queuePrompt calls, so a receipt for one
  // token must never release candidates observed while another token was live.
  const PANEL_RUN_DISPATCH_HOLD_MS = 30_000;
  const PANEL_RUN_DISPATCH_RECEIPT_GRACE_MS = 30_000;
  const PANEL_RUN_DISPATCH_CANDIDATE_TTL_MS =
    PANEL_RUN_DISPATCH_HOLD_MS + PANEL_RUN_DISPATCH_RECEIPT_GRACE_MS;
  const MAX_PANEL_RUN_DISPATCHES = 16;
  const MAX_PANEL_RUN_DISPATCH_CANDIDATES = 64;
  const panelRunDispatches = new Map(); // token -> dispatch state
  // Prompt ids with a retained terminal replay remain associated with that
  // dispatch after the 30-second timer expires. A live keyed panel handoff is
  // represented by its exact completion record below.
  // Provisional ids seen before the /prompt receipt live in the separate
  // candidate set below so unrelated canvas work can be released.
  const panelRunCompletionKeys = new Set();
  // Before a delayed /prompt response identifies the panel-owned prompt, a
  // lifecycle id is provisional. The reverse index keeps every candidate tied
  // to every dispatch that could have observed it. A receipt releases only the
  // candidates no other unresolved token could own. `at` plus the size cap make
  // this ambiguity window explicitly bounded.
  const panelRunDispatchCandidates = new Map(); // prompt key -> { tokens, claimed, at }
  const panelRunCandidateReleaseScheduled = new Set(); // tokens awaiting microtask finalization
  // A panel_run completion is not retired when the browser socket accepts the
  // frame. Keep every exact route+agent-session+prompt+nonce identity with the
  // run so restored same-prompt rows cannot overwrite one another.
  const completionKeys = new Map(); // composite identity -> completion key
  const completionMeta = new Map(); // composite identity -> { promptId, completionKey, routeId, sessionId }
  const completionIdentitiesByPrompt = new Map(); // prompt key -> Set(composite identity)

  function completionIdentity(k, routeId, sessionId, completionKey) {
    const route = routeId == null ? "" : String(routeId).trim();
    const session = sessionId == null ? null : String(sessionId).trim();
    const exactKey = typeof completionKey === "string" ? completionKey.trim() : "";
    if (!route || !exactKey) return null;
    return JSON.stringify([route, session, k, exactKey]);
  }

  function completionRecords(k) {
    const identities = completionIdentitiesByPrompt.get(k);
    if (!identities) return [];
    return [...identities]
      .map((identity) => completionMeta.get(identity))
      .filter(Boolean);
  }

  function hasCompletionRecords(k) {
    return completionRecords(k).length > 0;
  }

  // A route-scoped panel_run has its completion receipt key already, or its
  // terminal replay is retained in panelRunCompletionKeys while the receipt is
  // delayed. Bare legacy registrations (without route/session identity) retain
  // the old orphan salvage behavior; the current production path is keyed and
  // must wait for the authoritative end signal (#365).
  function panelRunAwaitsAuthoritativeCompletion(k) {
    return panelQueued.has(k) && (hasCompletionRecords(k) || panelRunCompletionKeys.has(k));
  }

  function panelRunHandoffPending(k) {
    return panelRunCompletionKeys.has(k) || panelRunDispatchCandidates.has(k);
  }

  function addCompletionRecord(k, { routeId, sessionId, completionKey }) {
    const identity = completionIdentity(k, routeId, sessionId, completionKey);
    if (!identity || completionKeys.has(identity)) return false;
    // #1837 — the identity tuple includes route/session, so the SAME completion key
    // re-registered under a different route/session would land as a second record and
    // flush a byte-identical duplicate frame. One key is one receipt no matter which
    // context re-registers it; distinct SUPPLIED keys still get their own record.
    if (completionRecords(k).some((record) => record.completionKey === String(completionKey).trim())) {
      return false;
    }
    const route = String(routeId).trim();
    const session = sessionId == null ? null : String(sessionId).trim();
    const exactKey = String(completionKey).trim();
    completionKeys.set(identity, exactKey);
    completionMeta.set(identity, {
      promptId: promptIdOf(k),
      completionKey: exactKey,
      routeId: route,
      sessionId: session,
    });
    let identities = completionIdentitiesByPrompt.get(k);
    if (!identities) {
      identities = new Set();
      completionIdentitiesByPrompt.set(k, identities);
    }
    identities.add(identity);
    return true;
  }

  function removeCompletionRecord(k, completionKey) {
    const identities = completionIdentitiesByPrompt.get(k);
    if (!identities) return false;
    let removed = false;
    for (const identity of [...identities]) {
      const meta = completionMeta.get(identity);
      if (meta?.completionKey !== completionKey) continue;
      completionKeys.delete(identity);
      completionMeta.delete(identity);
      identities.delete(identity);
      removed = true;
    }
    if (!identities.size) completionIdentitiesByPrompt.delete(k);
    return removed;
  }

  function clearCompletionRecords(k) {
    const identities = completionIdentitiesByPrompt.get(k);
    if (!identities) return;
    for (const identity of identities) {
      completionKeys.delete(identity);
      completionMeta.delete(identity);
    }
    completionIdentitiesByPrompt.delete(k);
  }

  function completionRecordFor(k, routeId, sessionId) {
    const records = completionRecords(k);
    if (routeId === undefined && sessionId === undefined) return records.at(-1) ?? null;
    const route = routeId == null ? null : String(routeId).trim();
    const session = sessionId == null ? null : String(sessionId).trim();
    return records.find((record) => record.routeId === route && record.sessionId === session) ?? null;
  }

  function retainReplayBatch(k, payload) {
    if (k === NO_PROMPT_KEY || !payload || typeof payload !== "object") return;
    const images = payload.images;
    const videos = payload.videos;
    const hasTempImage = Array.isArray(images) && images.some((image) => image?.type === "temp");
    const hasVideo = Array.isArray(videos) && videos.length > 0;
    if (hasTempImage || hasVideo) liveReplays.set(k, payload);
  }

  function flushWithCompletionRecords(k, payload) {
    retainReplayBatch(k, payload);
    const records = completionRecords(k);
    if (!records.length) {
      onFlush(payload);
      return false;
    }
    for (const record of records) {
      // #1842 — every KEYED frame leaving here is a potential agent turn, and it
      // is retired only by a receipt, so it spends one of this run's bounded
      // delivery slots. Counted at the single funnel deliberately: a later emit
      // site added upstream cannot quietly escape the bound.
      noteUnackedDelivery(k);
      onFlush({ ...payload, completionKey: record.completionKey });
    }
    return true;
  }
  // Far beyond any realistic WS-replay-after-reconnect delay, so pruning an entry
  // older than this can never re-open the double-delivery window it guards.
  const deliveredTtlMs = 10 * 60 * 1000;
  // #370 P1-3: reconnect only fires reconcile on its EDGE. If `/history` is
  // transiently unavailable at that instant (503/empty while the server catches
  // up), a run whose ENTIRE lifecycle happened during the drop would be stranded
  // until the next reconnect that may never come. So a transient/non-terminal
  // reconcile result schedules a bounded self-repolling retry that delivers once
  // /history turns terminal — still exactly once, via the same `delivered` fence.
  const retryTimers = new Map(); // key -> timer
  const retryCounts = new Map(); // key -> attempts already made

  // Pending is a RECOVERY LEDGER, not a debounce cache: it holds exactly the runs
  // whose completion has NOT been confirmed delivered. Ordinary canvas frames can
  // retire it after transport confirmation; a keyed panel_run stays here until
  // the orchestrator receipt, so a long render or lost ack remains recoverable.
  // It is deliberately NOT size-capped: evicting an entry would permanently
  // forfeit the ONLY record that lets a completion be recovered on reconnect,
  // defeating #370 for that prompt (codex P1). Entries are tiny ({promptId, at});
  // a large batch simply registers each accepted prompt_id and drains them as they
  // finish — ledger depth mirrors the actual ComfyUI queue depth.
  function trackPending(id) {
    if (id == null) return; // no prompt_id ⇒ not reconcilable against /history
    const k = key(id);
    // A prompt that already reached terminal must not be re-pended by a stray
    // liveness signal — its pending state is owned by markDelivered/markUndelivered.
    if (terminal.has(k)) return;
    // Store the NORMALIZED string id (k), so reconcile passes a string to
    // fetchHistory/fetchQueued and every downstream compare stays string-vs-string.
    if (!pending.has(k)) pending.set(k, { promptId: k, at: now() });
  }

  // Drop entries older than the TTL. Each fence is kept in strict last-touched
  // order (setters re-insert, below); an entry the `retain` predicate keeps is
  // skipped (not deleted) but scanning continues, and we still stop at the first
  // FRESH entry (recency order). O(scanned) — bounded by the retained prefix +
  // one fresh entry.
  function pruneFence(map, cutoff, retain) {
    for (const [dk, at] of map) {
      if (at >= cutoff) break;
      if (retain && retain(dk)) continue; // still needed — do NOT age it out
      map.delete(dk);
    }
  }
  function pruneFences() {
    const cutoff = now() - deliveredTtlMs;
    // NEVER age out a `terminal` replay fence while its run is STILL PENDING
    // recovery. A bridge-down completion can stay pending well past the TTL (long
    // outage); pruning its fence would strip the replay guard out from under a
    // still-pending prompt, and a later replayed execution_start for it would run
    // the sequential-start loop and clobber a DIFFERENT active run's buffer (codex
    // P1). The fence is refreshed when the run is finally delivered, then ages
    // normally; a `delivered` entry is never in `pending`, so it needs no guard.
    pruneFence(terminal, cutoff, (k) => pending.has(k));
    pruneFence(delivered, cutoff);
    for (const [k, entry] of terminalNoMediaSuccess) {
      if (entry.at < cutoff) terminalNoMediaSuccess.delete(k);
    }
    // `unconfirmedDelivery` is deliberately NOT pruned here — see its declaration:
    // ageing the flag out would turn "we don't know whether the agent was told"
    // back into a claim that it was. It is size-capped instead.
  }

  // Age fences out even when NO further completion arrives (idle): a single
  // self-disarming sweep that re-arms only while fences remain, so memory is
  // bounded without a perpetual timer.
  let fencePruneTimer = null;
  function scheduleFencePrune() {
    if (fencePruneTimer != null) return;
    fencePruneTimer = setTimer(() => {
      fencePruneTimer = null;
      pruneFences();
      if (terminal.size || delivered.size) scheduleFencePrune();
    }, deliveredTtlMs);
  }

  // Re-insert a key at the end of a fence map so it stays in strict recency order.
  function touchFence(map, k) {
    map.delete(k);
    map.set(k, now());
  }

  // Record that `id` reached a TERMINAL outcome — the replay fence. Set whether or
  // not its delivery is confirmed, and NEVER cleared by markUndelivered, so a late
  // execution_start for it stays fenced across a re-pend (codex P1).
  function markTerminal(id) {
    const k = key(id);
    if (k === NO_PROMPT_KEY) return; // reused key — never fence id-less runs (#224)
    pruneFences();
    touchFence(terminal, k);
    scheduleFencePrune();
  }

  function markDelivered(id) {
    const k = key(id);
    // NO_PROMPT_KEY is a SHARED, reused key for every id-less run — it is never
    // reconcilable and must never enter either fence, or the first id-less run
    // would permanently block all later ones (back-to-back id-less runs must still
    // each deliver, #224). It's also never in `pending` (trackPending skips null
    // ids), so there is nothing to retire here for it.
    if (k === NO_PROMPT_KEY) return;
    // A confirmed delivery IS a terminal outcome — set BOTH fences.
    markTerminal(id);
    touchFence(delivered, k);
    pending.delete(k);
    // #1842 — the replay budget is scoped to runs still in `pending`; a key
    // retired from it can never be re-composed by reconcile, so drop the record
    // rather than let the map outlive what it counts. Deliberately does NOT
    // touch `awaitingDelivery`/`unconfirmedDelivery` — see the note below on why
    // this optimistic retire must not release the #585 delivery hold.
    clearUnackedDeliveries(k);
    // #356 Bug 2 — panelQueued deliberately SURVIVES this. `markDelivered` here is
    // OPTIMISTIC (flush/execution_success/reconcile all call it before the caller has
    // confirmed the frame reached the agent), and markUndelivered can re-pend the run.
    // Retiring the panel-queued mark here would make that re-pend unrecoverable for a
    // media-less run: the recovery re-checks panelQueued and would find it already
    // gone, so a bridge-down completion could never be redelivered — the exact stall
    // this issue is about, reintroduced one layer down. It is retired instead on
    // CONFIRMED delivery (the public markDelivered) and on eviction, which bound it.
    clearReconcileRetry(k); // a delivery (any path) cancels a scheduled /history retry
    // NB: this deliberately does NOT clear the delivery hold below. It is called
    // from the tracker's own lifecycle (flush, execution_success, reconcile) where
    // "delivered" is OPTIMISTIC — only the caller can confirm the frame actually
    // reached the agent, so only the PUBLIC markDelivered/markUndelivered release
    // the hold.
  }

  // ── "Has the agent actually been told?" (#585) ────────────────────────────
  // `pending` answers "not yet confirmed delivered" ONLY in the reconcile sense:
  // flush() calls markDelivered OPTIMISTICALLY, *before* the caller's async
  // compose+send resolves, purely so a racing reconcile can't double-deliver. So
  // there is a real window in which a run is out of `pending` while no frame has
  // reached the agent yet — and a restart-resume nudge sent in that window arrives
  // BEFORE the completion, which is precisely what makes the agent re-queue the
  // render (#585). Track the dispatched-but-unconfirmed runs separately so
  // `isSettled()` can answer the delivery question honestly.
  const awaitingDelivery = new Map(); // key -> self-clear timer
  // …and the runs whose delivery was never confirmed at all: the caller's
  // compose/send promise never settled within the watchdog below. Keeping them
  // pinned as "in flight" forever would suppress a restart-resume for good — the
  // SILENT failure. But quietly reclassifying them as DELIVERED would be a lie
  // that reopens the duplicate render (the resume would tell the agent its result
  // "was already delivered" when no frame ever reached it). So they graduate to an
  // explicit third state: settled enough not to block, flagged so the caller can
  // resume with a DISCLOSURE instead of a false reassurance.
  //
  // This map is deliberately NOT aged out on the fence TTL. The flag is EVIDENCE
  // that a consumer uses to choose an honest message, and its consumers hold open
  // decision windows longer than that TTL (the restart-resume backstop is 15
  // minutes vs. the 10-minute fence TTL) — expiring it would silently convert
  // "we don't know whether the agent was told" back into "it was delivered",
  // which is the false reassurance that invites the duplicate render (codex P1).
  // It is not size-capped either, for the same reason: evicting the oldest entry
  // to save bytes would silently restore the false "it was delivered" answer for
  // exactly the run whose evidence is oldest, i.e. the one most likely to still be
  // under a consumer's decision window (codex R3-P1). An entry is created ONLY by
  // an abandoned compose/send promise — a leak orders of magnitude larger than the
  // ~40-byte record of it — and is removed the moment the caller confirms, denies,
  // or re-dispatches. So the map's growth is bounded by the same pathology that
  // would already be the real problem, and trading a correctness property for that
  // is a bad trade.
  const unconfirmedDelivery = new Map(); // key -> ts
  // ── #1842: BOUND the pre-receipt reconcile REPLAY ─────────────────────────
  //
  // A keyed panel_run completion deliberately STAYS in `pending` until the
  // orchestrator's receipt, and #1824 deliberately lets a /history reconcile
  // REPLAY that completion under the SAME completion key before the receipt
  // arrives — that is how a frame lost in transit is recovered, and the key is
  // what makes the replay idempotent downstream.
  //
  // What was missing is a BOUND. `reconcileKey`'s only entry guard was
  // `delivered.has(k) || !pending.has(k)`, and a run awaiting a receipt
  // satisfies neither — so `hasPending()` stayed true forever, the 20-second
  // safety sweep re-armed forever, and the same finished run was re-composed and
  // re-emitted on EVERY tick, for as long as the panel was open. Six such runs
  // became the reported forty-plus consecutive agent turns of nothing but
  // replays, continuing long after the agent stopped calling panel_run.
  //
  // The premise the unbounded replay rests on — "the key makes it idempotent
  // downstream" — is a property of the OTHER process, and it was simply false
  // for the orchestrator the reporters were running: comfyui-mcp did not send
  // `ack {kind:"completion"}` at all before v0.52.122, so no receipt could ever
  // arrive and every replay minted a fresh agent turn. A retry whose success
  // depends on a peer capability it cannot observe must be bounded, or a peer
  // that never answers turns it into an infinite loop.
  //
  // #2150 — AND AN OLD ORCHESTRATOR IS NOT THE ONLY WAY TO GET NO RECEIPT. That
  // is the reading the paragraph above invites, and a reporter took it: they saw
  // this budget spent in full on comfyui-mcp 0.52.146, read "before v0.52.122",
  // concluded the ack path must be present-but-blocked, and filed a panel bug for
  // an orchestrator one. On a CURRENT orchestrator the ack is gated on
  // `acceptsCompletionReceipt()`, which needs a live ticket for the prompt id
  // that is not `reused`, passes `ownsRun()`, and carries THIS completion key.
  // A completion can be journaled, delivered to the agent, and still fail every
  // one of those — the ticket was evicted (mcp caps at 64), the tab id or
  // conversation churned across a reconnect, or a remount re-minted the key.
  // The same check drives the agent-facing "its origin is UNDETERMINED" banner,
  // so that banner and a spent budget are one condition, not two symptoms.
  // Tracked upstream as comfyui-mcp#2700, which is where the fix belongs: the
  // panel cannot tell a declined receipt from a frame lost in transit, because
  // both look like silence, and recovering the lost one is what this replay is
  // FOR. So the bound stays, and it stays at three.
  //
  // So: the replay stays, and what is counted is the only thing that can
  // actually reach the agent — a completion frame the TRANSPORT ACCEPTED for
  // this run which no receipt has retired. Past the budget the panel stops
  // re-sending; the run simply remains pending-and-unconfirmed, which the #585
  // machinery already reports honestly (isDeliveryUnconfirmed).
  //
  // A transport REFUSAL (markUndelivered) DECREMENTS this by one; it must never
  // reset it. A refused frame never left the browser, so it must not spend
  // budget — but it is not evidence about the frames that DID leave, and
  // treating it as such is how a bound becomes decorative: with a reset, a
  // flapping bridge (refuse → accept → refuse → accept …) mints one fresh agent
  // turn per flap, forever, which is the exact failure this exists to stop
  // (codex gate R1 P1). Decrementing yields precisely the wanted quantity —
  // emissions minus known failures, i.e. frames that plausibly reached someone —
  // so a run whose frames are ALWAYS refused is retried without limit (#370 /
  // #1739 untouched: nothing ever landed), while the number that can LAND is
  // capped however the transport behaves.
  //
  // Cleared outright only when the run is retired: a confirmed delivery
  // (markDelivered / acknowledgeDelivery) or an eviction. Nothing else may clear
  // it, because nothing else is evidence about frames already accepted.
  //
  // Deliberately NOT keyed off `awaitingDelivery`: that is a 120s watchdog whose
  // expiry is a #585 DISCLOSURE signal, not permission to compose another frame.
  const unackedDeliveries = new Map(); // key -> frames accepted, none acked yet
  // Three (~60s at RUN_RECONCILE_SWEEP_MS: one live delivery + two sweeps) is a
  // generous allowance for a frame genuinely lost in transit and still finite. A
  // fourth would not recover anything the first three did not — nothing about
  // the run changes between ticks except the clock.
  const maxUnackedDeliveries = 3;
  function clearUnackedDeliveries(k) {
    unackedDeliveries.delete(k);
  }
  /** A completion frame for `k` has just been handed to the caller. */
  function noteUnackedDelivery(k) {
    if (k === NO_PROMPT_KEY) return;
    if (!hasCompletionRecords(k)) return; // an unkeyed run is retired by its caller
    unackedDeliveries.set(k, (unackedDeliveries.get(k) ?? 0) + 1);
  }
  /** …and the caller has reported that THAT one never left the browser. */
  function releaseUnackedDelivery(k) {
    const outstanding = unackedDeliveries.get(k);
    if (outstanding === undefined) return;
    if (outstanding <= 1) unackedDeliveries.delete(k);
    else unackedDeliveries.set(k, outstanding - 1);
  }
  function unackedDeliveriesExhausted(k) {
    return (unackedDeliveries.get(k) ?? 0) >= maxUnackedDeliveries;
  }
  // Bound the in-flight window well past any realistic compose (metadata HEADs +
  // video storyboard sampling).
  const deliveryConfirmTimeoutMs = 120000;
  function clearAwaitingDelivery(k) {
    const t = awaitingDelivery.get(k);
    if (t != null) clearTimer(t);
    awaitingDelivery.delete(k);
    unconfirmedDelivery.delete(k);
  }
  function flagUnconfirmedDelivery(k) {
    if (k === NO_PROMPT_KEY) return;
    unconfirmedDelivery.delete(k);
    unconfirmedDelivery.set(k, now());
  }
  /** A completion frame for `k` has been handed to the caller; delivery unconfirmed. */
  function markDispatched(k) {
    if (k === NO_PROMPT_KEY) return; // id-less runs are never gated on
    clearAwaitingDelivery(k);
    awaitingDelivery.set(
      k,
      setTimer(() => {
        awaitingDelivery.delete(k);
        // Never confirmed, never re-pended ⇒ we do NOT know the agent was told.
        flagUnconfirmedDelivery(k);
      }, deliveryConfirmTimeoutMs),
    );
  }

  function releaseUnkeyedCompletion(k, payload, { retire = false } = {}) {
    if (terminalNoKeyFlushed.has(k)) {
      if (retire) {
        terminalNoKeyCompletion.delete(k);
        terminalNoKeyFlushed.delete(k);
        markDelivered(k);
        notifyTerminalCompletionStateChange();
      }
      return;
    }
    if (k !== NO_PROMPT_KEY && !pending.has(k)) {
      pending.set(k, { promptId: k, at: now() });
    }
    terminalNoKeyFlushed.add(k);
    markTerminal(k);
    markDispatched(k);
    onFlush({
      ...payload,
      key: k,
      promptId: payload.promptId ?? promptIdOf(k),
      awaitingCompletionKey: true,
    });
    if (retire) {
      terminalNoKeyCompletion.delete(k);
      terminalNoKeyFlushed.delete(k);
      markDelivered(k);
    }
    notifyTerminalCompletionStateChange();
  }

  function hasOpenPanelRunDispatches() {
    for (const dispatch of panelRunDispatches.values()) {
      // A terminal candidate must remain unkeyed until every dispatch that could
      // own it has either supplied its receipt or let its bounded grace expire.
      // `endPanelRun` closes normal queue admission, but its late-candidate phase
      // is still an unresolved receipt window; releasing here would send the same
      // payload once unkeyed and again when onQueued supplies its completion key.
      if (
        dispatch.holdsUnkeyedCompletions ||
        dispatch.acceptsCandidates ||
        dispatch.acceptsLateCandidates
      ) return true;
    }
    return false;
  }

  function forgetPanelRunCandidate(k) {
    const candidate = panelRunDispatchCandidates.get(k);
    if (!candidate) return null;
    panelRunDispatchCandidates.delete(k);
    for (const token of candidate.tokens) {
      panelRunDispatches.get(token)?.candidates.delete(k);
    }
    candidate.tokens.clear();
    return candidate;
  }

  function releaseUnclaimedPanelRunCandidate(k) {
    const candidate = forgetPanelRunCandidate(k);
    if (!candidate || candidate.claimed) return;
    // A candidate may already have crossed the bounded hold and been sent
    // without a key. Once every dispatch that could have owned it is resolved,
    // that candidate is ordinary canvas work: retire its provisional replay
    // record instead of leaving it waiting for a panel receipt it can never have.
    const held = terminalNoKeyCompletion.get(k);
    if (held) {
      const alreadyFlushed = terminalNoKeyFlushed.has(k);
      terminalNoKeyCompletion.delete(k);
      terminalNoKeyFlushed.delete(k);
      panelRunCompletionKeys.delete(k);
      if (alreadyFlushed) {
        markDelivered(k);
      } else {
        releaseUnkeyedCompletion(k, held, { retire: true });
      }
      notifyTerminalCompletionStateChange();
    }
    const buf = buffers.get(k);
    if (!buf) return;
    // Once the panel receipt identifies its own prompt, an unclaimed canvas
    // candidate returns to the ordinary orphan/active lifecycle immediately.
    if (active.has(k)) {
      if (!buf.timer) arm(k);
    } else if (hasBufferedMedia(k)) {
      flush(k);
    }
  }

  function detachPanelRunCandidate(k, token) {
    const dispatch = panelRunDispatches.get(token);
    dispatch?.candidates.delete(k);
    const candidate = panelRunDispatchCandidates.get(k);
    if (!candidate) return;
    candidate.tokens.delete(token);
    if (candidate.tokens.size) return;
    if (candidate.claimed) forgetPanelRunCandidate(k);
    else releaseUnclaimedPanelRunCandidate(k);
  }

  function claimPanelRunCandidate(k, token) {
    const candidate = panelRunDispatchCandidates.get(k);
    if (!candidate) return;
    candidate.claimed = true;
    detachPanelRunCandidate(k, token);
  }

  function finalizePanelRunDispatchReceipt(token) {
    const dispatch = panelRunDispatches.get(token);
    if (!dispatch || !dispatch.receiptSeen) return;
    dispatch.acceptsCandidates = false;
    dispatch.acceptsLateCandidates = false;
    for (const candidate of [...dispatch.candidates]) {
      detachPanelRunCandidate(candidate, token);
    }
  }

  function releaseUnclaimedPanelRunCandidatesFor(token) {
    finalizePanelRunDispatchReceipt(token);
    const dispatch = panelRunDispatches.get(token);
    // Once queuePrompt has settled, an authoritative receipt closes this
    // token's ambiguity window. Keep the microtask boundary above so a batch
    // response can claim all of its prompt ids, then retire the token and its
    // timers; late lifecycle for a known prompt is fenced by its completion key.
    if (dispatch && !dispatch.holdsUnkeyedCompletions) expirePanelRunDispatch(token);
  }

  function scheduleUnclaimedPanelRunCandidateRelease(token) {
    if (!token || panelRunCandidateReleaseScheduled.has(token)) return;
    panelRunCandidateReleaseScheduled.add(token);
    const release = () => {
      panelRunCandidateReleaseScheduled.delete(token);
      releaseUnclaimedPanelRunCandidatesFor(token);
    };
    if (typeof queueMicrotask === "function") queueMicrotask(release);
    else Promise.resolve().then(release);
  }

  function expirePanelRunDispatch(token) {
    const dispatch = panelRunDispatches.get(token);
    if (!dispatch) return;
    if (dispatch.holdTimer != null) clearTimer(dispatch.holdTimer);
    if (dispatch.graceTimer != null) clearTimer(dispatch.graceTimer);
    panelRunDispatches.delete(token);
    for (const candidate of [...dispatch.candidates]) {
      detachPanelRunCandidate(candidate, token);
    }
    releaseHeldUnkeyedCompletions();
  }

  function expirePanelRunDispatchHold(token) {
    const dispatch = panelRunDispatches.get(token);
    if (!dispatch || dispatch.holdExpired) return;
    dispatch.holdExpired = true;
    dispatch.holdsUnkeyedCompletions = false;
    // A response can arrive after the 30-second hold. Keep accepting late
    // lifecycle ids only in this token's receipt-grace window so its exact
    // receipt can still distinguish panel output from canvas output.
    dispatch.acceptsCandidates = false;
    dispatch.acceptsLateCandidates = !dispatch.receiptSeen;
    dispatch.holdTimer = null;
    if (dispatch.receiptSeen) {
      finalizePanelRunDispatchReceipt(token);
      expirePanelRunDispatch(token);
      return;
    }
    const graceMs = Math.max(0, dispatch.holdExpiresAt + PANEL_RUN_DISPATCH_RECEIPT_GRACE_MS - now());
    dispatch.graceTimer = setTimer(() => expirePanelRunDispatch(token), graceMs);
    releaseHeldUnkeyedCompletions();
  }

  function releaseHeldUnkeyedCompletions() {
    if (hasOpenPanelRunDispatches()) return;
    for (const [k, payload] of [...terminalNoKeyCompletion]) {
      releaseUnkeyedCompletion(k, payload);
    }
  }

  function trimPanelRunDispatchCandidates() {
    const cutoff = now() - PANEL_RUN_DISPATCH_CANDIDATE_TTL_MS;
    for (const [k, candidate] of panelRunDispatchCandidates) {
      if (candidate.at >= cutoff) continue;
      releaseUnclaimedPanelRunCandidate(k);
    }
    while (panelRunDispatchCandidates.size > MAX_PANEL_RUN_DISPATCH_CANDIDATES) {
      const oldest = panelRunDispatchCandidates.keys().next().value;
      releaseUnclaimedPanelRunCandidate(oldest);
    }
  }

  function notePanelRunLifecycle(k) {
    if (k === NO_PROMPT_KEY) return;
    // Once the exact receipt or terminal replay is known, this prompt is already
    // fenced by its own keyed state. It must not be reclassified as a candidate
    // for a later overlapping dispatch.
    if (panelRunAwaitsAuthoritativeCompletion(k) || panelRunCompletionKeys.has(k)) return;
    const openDispatches = [...panelRunDispatches.entries()].filter(([, dispatch]) =>
      dispatch.acceptsCandidates || dispatch.acceptsLateCandidates,
    );
    if (!openDispatches.length) return;
    let candidate = panelRunDispatchCandidates.get(k);
    if (!candidate) {
      candidate = { tokens: new Set(), claimed: false, at: now() };
      panelRunDispatchCandidates.set(k, candidate);
    }
    for (const [token, dispatch] of openDispatches) {
      candidate.tokens.add(token);
      dispatch.candidates.add(k);
    }
    trimPanelRunDispatchCandidates();
  }

  function completionMetadataSnapshot() {
    return [...completionMeta.values()].map((value) => ({ ...value }));
  }

  function terminalCompletionMetadataSnapshot() {
    return [...terminalNoKeyCompletion.entries()].map(([promptId, payload]) => ({
      promptId,
      payload: {
        promptId,
        images: Array.isArray(payload?.images) ? [...payload.images] : [],
        videos: Array.isArray(payload?.videos) ? [...payload.videos] : [],
        // #2126 (codex gate P1) — a held completion is replayed to the agent after a
        // reload, so dropping the audio here restores the images and silently loses
        // the file the run also produced. The frame would then name outputs it did
        // attach and none of the one it could not, which is the same half-truth the
        // rest of this change removes.
        ...(payload?.audio?.length ? { audio: [...payload.audio] } : {}),
        // #2128 — and the 3D refs, for the identical reason. A panel_run whose
        // /prompt response is delayed past the dispatch hold has its batch retained
        // for replay; dropping these here restores the previews and silently loses
        // the .glb, leaving the frame naming only the outputs it could attach.
        ...(payload?.models3d?.length ? { models3d: [...payload.models3d] } : {}),
        durationMs: Number.isFinite(payload?.durationMs) ? payload.durationMs : null,
        finishedAt: Number.isFinite(payload?.finishedAt) ? payload.finishedAt : null,
        ...(typeof payload?.duplicateOf === "string" ? { duplicateOf: payload.duplicateOf } : {}),
        ...(typeof payload?.looksCached === "boolean" ? { looksCached: payload.looksCached } : {}),
      },
      unkeyedFlushed: terminalNoKeyFlushed.has(promptId),
    }));
  }

  function notifyCompletionStateChange() {
    if (typeof onCompletionStateChange !== "function") return;
    try {
      onCompletionStateChange(completionMetadataSnapshot());
    } catch {
      /* persistence is best-effort and must never affect delivery */
    }
  }

  function notifyTerminalCompletionStateChange() {
    if (typeof onTerminalCompletionStateChange !== "function") return;
    try {
      onTerminalCompletionStateChange(terminalCompletionMetadataSnapshot());
    } catch {
      /* persistence is best-effort and must never affect delivery */
    }
  }

  function clearReconcileRetry(k) {
    const t = retryTimers.get(k);
    if (t != null) clearTimer(t);
    retryTimers.delete(k);
    retryCounts.delete(k);
  }

  function markStart(id, { observed = true } = {}) {
    const k = key(id);
    // #986 (codex): remember whether this start was OBSERVED or FABRICATED. When
    // execution_start and executing(node) are both dropped, the start is invented at
    // the FINAL output event, so a genuine ten-minute render reports a sub-second
    // duration. The dedupe gate reads duration as evidence of a cache hit, and an
    // invented duration is not evidence of anything.
    // The trust bit belongs to the TIMESTAMP, and only the first signal sets one.
    // A later observed signal must NOT upgrade a fabricated start (codex): with the
    // start frame and the first node's `executing` both lost, `onExecuted` invents a
    // timestamp, and a subsequent `executing` for a second output node would then mark
    // that invented value trusted — making a genuine long multi-output render look
    // sub-second and trusted, which is exactly the shape that gets suppressed. Once
    // fabricated, untrusted for the life of the run.
    if (!starts.has(k)) {
      starts.set(k, now());
      if (observed) startObserved.add(k);
      else startObserved.delete(k);
    }
    // Bound the map so a run that never signals end can't leak entries — and retire
    // the trust bit WITH it, or the set outlives the map it describes.
    if (starts.size > 20) {
      const oldest = starts.keys().next().value;
      if (oldest !== k) {
        starts.delete(oldest);
        startObserved.delete(oldest);
      }
    }
  }

  function arm(k) {
    const buf = buffers.get(k);
    if (!buf) return;
    if (buf.timer) clearTimer(buf.timer);
    buf.timer = setTimer(() => {
      const b = buffers.get(k);
      if (!b) return;
      b.timer = null;
      // A panel_run can receive its first `executed` websocket frame before the
      // `/prompt` response registers the prompt id. While that dispatch hold is
      // open, this key is only a provisional candidate; do not let that
      // response-order race turn the first output into a completion (#365).
      const panelRunDispatchPending = panelRunDispatchCandidates.has(k);
      if (active.has(k) || panelRunAwaitsAuthoritativeCompletion(k) || panelRunDispatchPending) {
        // The prompt is (still) running per ComfyUI — NEVER flush a partial batch
        // (#293/#200). A panel_run prompt is also fenced here even when both
        // lifecycle-start frames were lost: its prompt_id was accepted by
        // ComfyUI, and the run must wait for execution_success or /history rather
        // than letting the first executed payload become a premature completion
        // (#365). Re-arm only an actively observed run, purely to cap timer churn;
        // a known panel_run with no active signal retains its buffer for the
        // authoritative end/reconcile path. Re-arm only while an observed run or
        // the bounded pre-receipt dispatch hold is still live; once that hold ends,
        // the existing orphan fallback may make its best-effort delivery.
        if ((active.has(k) || panelRunDispatchPending) && b.rearms < maxRearms) {
          b.rearms += 1;
          arm(k);
        }
        return;
      }
      // Not active: we have NO evidence this prompt is running (no start, no
      // executing(node)) yet outputs arrived — an orphan from dropped frames.
      // Flush it as a last resort so images are never permanently stranded.
      flush(k);
    }, debounceMs);
  }

  function flush(k) {
    const buf = buffers.get(k);
    if (!buf) return;
    if (buf.timer) clearTimer(buf.timer);
    buffers.delete(k);
    // Read + retire the start synchronously so a concurrent flush can't
    // double-count it. A missing start ⇒ null duration (never a bogus 0.0s).
    const startTs = starts.get(k);
    // Read the trust flag BEFORE retiring it — the dedupe gate below needs to know
    // whether this duration came from a real lifecycle signal or was invented at the
    // final output event. Retiring first made every duration untrusted, which the
    // integration tests caught by refusing to suppress the reported burst.
    const durationTrusted = startObserved.has(k);
    starts.delete(k);
    startObserved.delete(k);
    const durationMs = startTs != null ? now() - startTs : null;
    if (!buf.images.length && !buf.videos.length) return;
    // #986 — the same finished output was re-announced six times in ~30s, each under
    // a DIFFERENT prompt id, because the user re-queued from the canvas and ComfyUI
    // served it from cache (hence the 0.1s "renders"). The `delivered` fence above is
    // keyed by prompt id, so it cannot collapse genuinely different prompts; what is
    // the same is the OUTPUT, so that is what this compares.
    //
    // Only for runs the panel did NOT queue. `panel_run` promises the agent it will
    // be notified and tells it to end its turn — suppressing one of those would wedge
    // it waiting for a message that never comes, which is worse than the duplicates.
    const signature = mediaSignature(buf.images, buf.videos);
    const verdict = deduper.consider({
      signature,
      panelQueued: panelQueued.has(k),
      promptId: promptIdOf(k),
      durationMs,
      durationTrusted,
    });
    // A panel-queued delivery still records its signature, so a canvas re-queue of
    // the SAME output afterwards is recognised rather than getting one free pass.
    if (panelQueued.has(k)) deduper.record({ signature, promptId: promptIdOf(k) });
    // A successful browser write is not proof the orchestrator received the
    // completion. Keep panel_run in pending until the matching completion ack;
    // the stable key makes every /history replay idempotent downstream.
    const hasCompletionKey = hasCompletionRecords(k);
    const payload = {
      key: k,
      promptId: promptIdOf(k),
      images: buf.images,
      videos: buf.videos,
      durationMs,
      finishedAt: now(),
      ...(buf.audio?.length ? { audio: buf.audio } : {}),
      ...(buf.models3d?.length ? { models3d: buf.models3d } : {}),
      ...(buf.withheld ? { withheld: buf.withheld } : {}),
      // #986 — the agent is TOLD this output was already announced, never denied it.
      // Which of a replay or a fast re-render it is cannot be proven, so the panel
      // reports what it observed and lets the reader decide.
      ...(verdict.duplicateOf
        ? { duplicateOf: verdict.duplicateOf, looksCached: !!verdict.looksCached }
        : {}),
    };
    if (
      !hasCompletionKey &&
      panelRunHandoffPending(k) &&
      k !== NO_PROMPT_KEY
    ) {
      // Do not retire this as an ordinary canvas completion while a panel_run
      // dispatch is waiting for its delayed prompt receipt. The bounded dispatch
      // hold lets onQueued re-key the exact media batch; its timer is the explicit
      // compatibility fence for a legacy/aborted queue response.
      terminalNoKeyCompletion.set(k, payload);
      markTerminal(k);
      notifyTerminalCompletionStateChange();
      // Once the bounded hold has expired, release the unkeyed best-effort
      // frame immediately but retain the terminal record for keyed replay.
      if (!hasOpenPanelRunDispatches()) releaseUnkeyedCompletion(k, payload);
      return;
    }
    markTerminal(k);
    markDispatched(k);
    if (!hasCompletionKey) markDelivered(k);
    flushWithCompletionRecords(k, payload);
  }

  /**
   * #356 Bug 2 — does this key hold any image/video the flush would deliver?
   *
   * Asks about CONTENT, not buffer existence: an `executed` carrying only text
   * never reaches ensureBuffer, but a buffer can also exist and be empty, and both
   * mean the same thing to the agent — nothing is coming.
   */
  function hasBufferedMedia(k) {
    const buf = buffers.get(k);
    return !!buf && (buf.images.length > 0 || buf.videos.length > 0);
  }

  function ensureBuffer(k) {
    let buf = buffers.get(k);
    if (!buf) {
      buf = { images: [], videos: [], audio: [], models3d: [], withheld: null, timer: null, rearms: 0 };
      buffers.set(k, buf);
    }
    return buf;
  }

  // Reconcile ONE pending prompt against `/history`. Idempotent: a no-op (returns
  // null) if the prompt was resolved (delivered/removed) meanwhile, incl. across
  // the fetch await (TOCTOU). Delivers a terminal SUCCESS via onFlush exactly
  // once. Returns a status row; `retriable:true` means the outcome isn't known
  // yet (transient /history miss or still-running) so the caller should schedule
  // a retry rather than strand it.
  async function reconcileKey(promptId, fetchHistory, fetchQueued, isVideo, backlog = null) {
    const k = key(promptId);
    if (delivered.has(k) || !pending.has(k)) return null;
    // #1842 — this run's bounded number of completion frames have already been
    // handed over and no receipt has retired any of them. Refuse BEFORE the
    // /history probe, so an orchestrator that never acks stops costing a fetch
    // AND an agent turn on every sweep tick, forever. A frame the transport
    // REFUSED does not count against this (markUndelivered gives that one slot
    // back), so a run nothing ever accepted is still retried without limit —
    // see `unackedDeliveries` for why that is a decrement and never a reset.
    if (unackedDeliveriesExhausted(k)) return null;
    // A timeout-released panel_run already owns the exact media batch, but its
    // delayed /prompt identity has not supplied the completion key yet. Do not
    // replace that recoverable record with an unkeyed /history delivery: the
    // later onQueued callback must still be able to bind and replay it.
    if (terminalNoKeyCompletion.has(k) && !hasCompletionRecords(k)) {
      return { promptId, status: "success", delivered: false };
    }
    // #1619 — a live executed batch is stronger than a remote history probe:
    // it is the exact output for this prompt, already observed on the panel's
    // authenticated websocket. Retain the temp PreviewImage descriptor when a
    // bridge send failed, and replay it without requiring /history to succeed.
    const liveReplay = liveReplays.get(k);
    if (liveReplay) {
      if (hasCompletionRecords(k)) markTerminal(k);
      else markDelivered(k);
      markDispatched(k);
      flushWithCompletionRecords(k, { ...liveReplay, replayed: true });
      return { promptId, status: "success", delivered: true };
    }
    let entry = null;
    let fetchThrew = false;
    try {
      entry = await fetchHistory(promptId);
    } catch {
      fetchThrew = true;
    }
    // Re-check AFTER the await: a live execution_success/error may have delivered
    // and retired this prompt while /history was in flight — never double-deliver.
    if (delivered.has(k) || !pending.has(k)) return null;

    // parseHistoryEntry returns null for null/undefined/non-object entries.
    // `now` is threaded through so the future-skew rejection on the entry's own
    // timestamps is measured against the SAME clock the tracker uses (#1199).
    const parsed = fetchThrew ? null : parseHistoryEntry(entry, { isVideo, now });

    // ── NON-terminal outcomes (never deliver here; decide retry vs give-up) ──
    if (!parsed || !parsed.terminal) {
      // /history unreachable (503/threw) ⇒ uncertain; keep polling, never give up.
      if (fetchThrew) return { promptId, status: "running", retriable: true };
      // STRICT: only a `null` entry is a clean 200-with-no-entry (give-up eligible
      // below). ANYTHING else that isn't a terminal record — a present-but-non-
      // terminal record (status running/pending), a malformed/unparseable record,
      // OR an unexpected `undefined`/other value from a custom fetchHistory — is
      // NOT a confirmed clean absence, so treat it as running/uncertain and NEVER
      // give up (codex P1: it must not be evicted/fenced); keep polling so its live
      // lifecycle / a later terminal record delivers it.
      if (entry !== null) return { promptId, status: "running", retriable: true };
      // entry === null ⇒ CLEANLY ABSENT from /history. Absence is NORMAL for a
      // QUEUED/RUNNING prompt (ComfyUI writes /history only on task_done), so consult
      // /queue to tell a still-in-flight render apart from a genuinely gone one.
      let queued = null; // null = couldn't determine; true/false = definitive
      if (typeof fetchQueued === "function") {
        try {
          queued = await fetchQueued(promptId);
        } catch {
          queued = null;
        }
        if (delivered.has(k) || !pending.has(k)) return null; // re-check after 2nd await
      }
      // DEFINITIVELY absent from BOTH /history (clean null) AND /queue ⇒ genuinely
      // gone (cancelled / interrupted). This is the ONLY give-up-eligible state.
      if (queued === false) return { promptId, status: "unknown", retriable: true };
      // Still queued/running, OR queue membership couldn't be confirmed — keep
      // polling and NEVER give up (a live/uncertain render must not be evicted).
      return { promptId, status: "running", retriable: true };
    }

    // #2272. A slow history lookup or a video storyboard between two
    // events lets the agent start a new turn for every row. Stage only small
    // terminal records and send them together after this pass. A recent
    // individual result keeps its media. Never stage live WS completions.
    if (backlog) {
      const success = parsed.status === "success";
      const hasMedia = parsed.images.length > 0 || parsed.videos.length > 0;
      const old = parsed.finishedAt == null || now() - parsed.finishedAt >= 60_000;
      // A keyed error or cancellation also needs the ordinary receipt path
      // if it is the only outstanding row left after a partial delivery.
      const defer = success
        ? backlog.multiple && old && (hasMedia || panelQueued.has(k))
        : backlog.multiple || hasCompletionRecords(k);
      if (defer) {
        clearReconcileRetry(k);
        backlog.rows.push({
          k, promptId, info: pending.get(k), status: parsed.status, finishedAt: parsed.finishedAt,
          signature: success ? mediaSignature(parsed.images, parsed.videos) : null,
          delivery: awaitingDelivery.get(k),
        });
        return null;
      }
    }
    return finishHistory(k, promptId, parsed);
  }

  function finishHistory(k, promptId, parsed, compact = false) {
    // ── Terminal. Retire ALL live state for this key so a stale partial buffer (from
    // pre-drop `executed` events) can't double-deliver later. The terminal fence is
    // marked before onFlush; keyed panel_run delivery remains pending until its ack.
    const buf = buffers.get(k);
    if (buf?.timer) clearTimer(buf.timer);
    buffers.delete(k);
    active.delete(k);
    const startTs = starts.get(k);
    starts.delete(k);
    startObserved.delete(k);
    // #356 Bug 2 — read BEFORE markDelivered, which retires the key from BOTH
    // `pending` and `panelQueued`. Checking after would always see false, so the
    // media-less recovery below would never fire — the mistake this line exists to
    // prevent, and the one the reconcile test caught.
    const wasPanelQueued = panelQueued.has(k);
    const hasCompletionKey = hasCompletionRecords(k);
    const holdsForCompletionAck =
      wasPanelQueued && (parsed.status === "success" || compact) && hasCompletionKey;
    if (holdsForCompletionAck) {
      // The terminal fence is needed to suppress late ComfyUI lifecycle events,
      // but the recovery ledger must remain until the orchestrator receipt.
      markTerminal(k);
      clearReconcileRetry(k);
    } else {
      markDelivered(k); // also clears any scheduled retry for this key
    }
    if (compact) {
      if (parsed.status === "success") deduper.record({ signature: parsed.signature, promptId });
      markDispatched(k);
      flushWithCompletionRecords(k, {
        key: k, promptId, images: [], videos: [], reconciled: true,
        finishedAt: parsed.finishedAt, recoveryOutcome: parsed.status,
      });
      return { promptId, status: parsed.status, ...(parsed.status === "success" ? { delivered: true } : {}) };
    }

    if (parsed.status === "error") {
      // Deliver the terminal error through the SAME hook whether we're in the
      // reconcile loop OR a scheduled retry — otherwise a transient /history miss
      // that later resolves to an error (only discovered by a retry) would fence
      // the prompt but NEVER surface a run_error to the agent (codex P1). The hook
      // owns frame delivery (+ mute/re-pend); the returned row is for diagnostics.
      if (typeof onReconcileError === "function") {
        try {
          onReconcileError({ promptId, ...(parsed.finishedAt ? { finishedAt: parsed.finishedAt } : {}) });
        } catch {
          /* presentation error must never wedge reconciliation */
        }
      }
      return { promptId, status: "error" };
    }
    if (parsed.status === "interrupted") {
      // A manual stop is terminal, but it is not a failed run. Keep it on a
      // distinct hook so reconnect never routes it through the urgent
      // run_error/panel_get_errors path (#582).
      if (typeof onReconcileInterrupted === "function") {
        try {
          onReconcileInterrupted({ promptId, ...(parsed.finishedAt ? { finishedAt: parsed.finishedAt } : {}) });
        } catch {
          /* presentation error must never wedge reconciliation */
        }
      }
      return { promptId, status: "interrupted" };
    }
    const hasBatch = parsed.images.length > 0 || parsed.videos.length > 0;
    // #356 Bug 2 — the /history safety net has to cover a media-less run too, or the
    // one mechanism built to recover a missed completion (#370/#468) structurally
    // cannot recover the very case that goes missing most quietly. Same scope as the
    // live path: only a run the PANEL queued carried the "end your turn and wait"
    // promise, so only that one is worth waking the agent for when it finished empty.
    const mediaLessQueued = !hasBatch && wasPanelQueued;
    if (hasBatch || mediaLessQueued) {
      // #1199 — a completion recovered from /history must report when the run
      // REALLY finished, not when the recovery happened. `now()` here is the
      // DELIVERY time: a reconcile edge (tab wake / reconnect) that swept seven
      // days-old prompts stamped every one of them with the same second, so the
      // agent announced long-since-moved files as "finished 7:45:29 AM". The
      // entry's own execution_success message carries the truthful moment; null
      // when this ComfyUI build records none, which the composer states as an
      // unknown rather than papering over with its own clock.
      const historyFinishedAt = parsed.finishedAt ?? null;
      // Duration is derived ONLY from two truthful wall-clock endpoints. The old
      // `now() - startTs` measured the RECONCILE GAP, not the render — for the
      // #1199 burst it reads "rendered in 2 days". Prefer the entry's own
      // start→success span; fall back to the start we OBSERVED only when a real
      // finish time bounds it. With neither, the duration is genuinely unknown
      // and is reported as unknown rather than invented (the #986 discipline:
      // a duration the tracker made up is not evidence of anything).
      const span = (from, to) =>
        from != null && to != null && Number.isFinite(from) && Number.isFinite(to) && to >= from
          ? to - from
          : null;
      const durationMs =
        span(parsed.startedAt ?? null, historyFinishedAt) ?? span(startTs, historyFinishedAt);
      // Same async-delivery hold as flush(): the reconciled batch is composed and
      // sent by the caller, so it is not "delivered" until the caller says so.
      markDispatched(k);
      // #986 (codex NO-SHIP): a reconciled delivery must RECORD its signature too.
      // Without this, a completion recovered from /history after a reconnect left no
      // trace, so the first canvas re-queue of that same cached output afterwards got
      // a free pass — the guarantee flush() makes was simply false on the #370 path.
      // Recorded, never suppressed: a reconcile exists to deliver something the agent
      // has NOT been told about, so it always goes through.
      deduper.record({ signature: mediaSignature(parsed.images, parsed.videos), promptId });
      flushWithCompletionRecords(k, {
        key: k,
        promptId,
        images: parsed.images,
        videos: parsed.videos,
        durationMs,
        // Epoch ms of the REAL finish, or null when history records none (#1199).
        finishedAt: historyFinishedAt,
        reconciled: true,
        ...(parsed.audio?.length ? { audio: parsed.audio } : {}),
        ...(parsed.models3d?.length ? { models3d: parsed.models3d } : {}),
        ...(parsed.withheld ? { withheld: parsed.withheld } : {}),
        ...(mediaLessQueued ? { noMedia: true } : {}),
      });
    }
    return { promptId, status: "success", delivered: hasBatch || mediaLessQueued };
  }

  // GIVE UP on a prompt confirmed absent from BOTH /history AND /queue after the
  // retry budget is spent (P1 memory leak) — i.e. genuinely cancelled/gone, NOT a
  // still-queued/running render (which reconcileKey reports as "running", never
  // reaching here). Without this, a truly-gone prompt would sit in `pending`
  // forever — and because the fence prune RETAINS a terminal fence while its run is
  // pending, both `pending` and `terminal` would grow without bound. Evicting the
  // entry (once, with a one-time "couldn't confirm — safe to requeue" notice) keeps
  // the ledger bounded; the terminal fence we stamp here is then no longer pinned,
  // so it ages out normally.
  function giveUpReconcile(promptId) {
    const k = key(promptId);
    // ONE-TIME ownership claim: two concurrent reconcile()/retry paths can each
    // return "unknown" for the same gone prompt and both reach here — but only the
    // FIRST (which still sees it in `pending`) may retire state + fire the notice.
    // Any later caller finds it already evicted and no-ops, so onReconcileGiveUp
    // (and the eviction) happen exactly once (codex P1). Synchronous from here on,
    // so the has→delete claim is atomic.
    if (!pending.has(k)) return;
    clearReconcileRetry(k);
    // Retire ALL live state for this key, exactly as a terminal outcome would.
    // Otherwise a stale PARTIAL buffer left from pre-drop `executed` events would
    // be flushed by the NEXT different execution_start's sequential-flush — emitting
    // stale output that contradicts "status unknown", and leaking the buffered media
    // until then (codex P1).
    const buf = buffers.get(k);
    if (buf?.timer) clearTimer(buf.timer);
    buffers.delete(k);
    active.delete(k);
    starts.delete(k);
    startObserved.delete(k);
    pending.delete(k); // EVICT — bounds the ledger
    clearUnackedDeliveries(k); // #1842 — the run is gone; nothing left to bound
    panelQueued.delete(k); // #356 Bug 2 — evicted with it
    liveReplays.delete(k);
    clearCompletionRecords(k);
    panelRunCompletionKeys.delete(k);
    forgetPanelRunCandidate(k);
    terminalNoKeyCompletion.delete(k);
    terminalNoKeyFlushed.delete(k);
    notifyTerminalCompletionStateChange();
    markTerminal(promptId); // fence any stray late execution_start; ages out (not pinned)
    if (typeof onReconcileGiveUp === "function") {
      try {
        onReconcileGiveUp({ promptId });
      } catch {
        /* presentation error must never wedge reconciliation */
      }
    }
  }

  // Decide what to do with a reconcileKey result. Terminal/resolved ⇒ stop. Still
  // retriable with budget left ⇒ schedule another poll. Budget SPENT this episode
  // without a terminal outcome ⇒ an "unknown" (confirmed absent from BOTH /history
  // AND /queue ⇒ genuinely gone) is GIVEN UP + evicted so the ledger stays bounded,
  // while a "running" render (still in /queue, or membership uncertain) is left
  // PENDING for the live path / next reconnect — never fenced or dropped (codex P1).
  // Centralizing the decision here makes it fire even when maxReconcileRetries===0
  // (give up immediately for a confirmed-gone prompt) — codex P2.
  function afterReconcileRow(row, promptId, fetchHistory, fetchQueued, isVideo) {
    const k = key(promptId);
    if (!row || !row.retriable) {
      clearReconcileRetry(k); // resolved (terminal / delivered)
      return;
    }
    if ((retryCounts.get(k) ?? 0) >= maxReconcileRetries) {
      if (row.status === "unknown") giveUpReconcile(promptId); // gone ⇒ evict
      else clearReconcileRetry(k); // still "running" ⇒ leave pending, stop polling
      return;
    }
    scheduleReconcileRetry(promptId, fetchHistory, fetchQueued, isVideo);
  }

  // Arm one bounded, self-repolling retry for a prompt whose /history is not yet
  // terminal (P1-3). The budget/give-up decision lives in afterReconcileRow; this
  // just schedules the next poll. Uses the injected timer so it's deterministic
  // under test.
  function scheduleReconcileRetry(promptId, fetchHistory, fetchQueued, isVideo) {
    const k = key(promptId);
    if (k === NO_PROMPT_KEY) return; // id-less runs aren't reconcilable
    if (delivered.has(k) || !pending.has(k)) {
      clearReconcileRetry(k);
      return;
    }
    if (retryTimers.has(k)) return; // one retry in flight per key
    const timer = setTimer(async () => {
      retryTimers.delete(k);
      retryCounts.set(k, (retryCounts.get(k) ?? 0) + 1);
      if (delivered.has(k) || !pending.has(k)) {
        clearReconcileRetry(k);
        return;
      }
      const row = await reconcileKey(promptId, fetchHistory, fetchQueued, isVideo);
      afterReconcileRow(row, promptId, fetchHistory, fetchQueued, isVideo);
    }, reconcileRetryMs);
    retryTimers.set(k, timer);
  }

  return {
    /** ComfyUI `execution_start` — authoritative run-start for a prompt. */
    onExecutionStart(id) {
      const k = key(id);
      // Idempotency fence (P1-2, codex): a late / replayed execution_start for a
      // prompt that already reached TERMINAL must be IGNORED — it must not run the
      // sequential-flush below, which would truncate a DIFFERENT, currently-active
      // prompt's buffer (delivering it partial) and clear active, losing that live
      // run's final output (#293 buffering regression). This fences on `terminal`,
      // NOT `delivered`, so it holds even when the terminal prompt's delivery is
      // being RE-PENDED for retry (markUndelivered clears `delivered` but not
      // `terminal`). NO_PROMPT_KEY is never in `terminal`, so id-less runs proceed.
      if (terminal.has(k)) return;
      notePanelRunLifecycle(k);
      // Runs are sequential: a new run beginning means EVERY prior run has ended
      // (even one whose end signal we missed). Flush every existing buffer under
      // ITS OWN key/timing first, so an older buffer — including a legacy
      // __no_prompt__ one from the previous run — can never bleed into, or be
      // misreported as, this new run (#224). A run cannot have buffered output
      // before its own start, so nothing belonging to THIS run is lost here.
      //
      // NB: a prior run whose end signal was missed is flushed here with whatever
      // it buffered — the #224 safe default of "deliver what we have" — because a
      // missed end is USUALLY a dropped frame on a live connection with no
      // reconnect (hence no /history reconcile) ever coming. flush() marks it
      // delivered, so a LATER reconcile for that prompt is correctly a no-op; the
      // drop-with-reconnect case (where the next run does NOT start before the
      // reconnect) is still recovered in full by reconcile.
      for (const other of [...buffers.keys()]) {
        // A keyed panel_run is still owed its full batch even when another
        // prompt starts first. The sequential sweep remains the legacy salvage
        // path for canvas/orphan buffers, but it must not turn panel prompt A's
        // first preview into completion merely because prompt B started (#365).
        if (panelRunAwaitsAuthoritativeCompletion(other) || panelRunDispatchCandidates.has(other)) continue;
        flush(other);
      }
      active.clear();
      markStart(id);
      active.add(k);
      trackPending(id);
    },

    /**
     * ComfyUI `executed` (per output node) — buffer this prompt's outputs.
     * @param {string|null} id
     * @param {{images?: any[], videos?: any[], audio?: any[], models3d?: any[], withheld?: { count:number, keys:string[], types:string[] }|null}} outputs
     */
    onExecuted(id, { images = [], videos = [], audio = [], models3d = [], withheld = null } = {}) {
      const extra = withheld?.count > 0 ? withheld : null;
      // #2126 — ComfyUI's `audio` bag. Buffered like `withheld`: it is CONTENT the
      // completion frame has to report, but it is never attached, so it must not be
      // the reason an otherwise-empty batch flushes.
      const audioRefs = Array.isArray(audio) ? audio.filter((m) => m && m.filename) : [];
      // #2128 — the 3D bags, on exactly those terms.
      const model3dRefs = Array.isArray(models3d) ? models3d.filter((m) => m && m.filename) : [];
      if (!images.length && !videos.length && !audioRefs.length && !model3dRefs.length && !extra) return;
      // Idempotency fence: if this prompt already reached TERMINAL (a /history
      // reconcile beat the live WS, which then replayed a late `executed`), do NOT
      // re-buffer it — otherwise the trailing execution_success would flush a
      // second, duplicate completion for the same run (codex P1). Fences on
      // `terminal` so it still holds if delivery is being re-pended for retry.
      if (terminal.has(key(id))) return;
      // Fallback render-start if execution_start was missed (no-op otherwise).
      // Does NOT mark active: `executing(node)` is the run-liveness signal, so an
      // output with no start AND no executing(node) is treated as an orphan.
      // FABRICATED (#986): invented at the final output, so any duration derived from
      // it is meaningless and must never be read as a cache-hit signal.
      markStart(id, { observed: false });
      trackPending(id);
      const k = key(id);
      notePanelRunLifecycle(k);
      const buf = ensureBuffer(k);
      if (images.length) buf.images.push(...images);
      if (videos.length) buf.videos.push(...videos);
      if (audioRefs.length) buf.audio = mergeAudioMedia(buf.audio, audioRefs);
      if (model3dRefs.length) buf.models3d = mergeModel3dMedia(buf.models3d, model3dRefs);
      if (extra) buf.withheld = mergeWithheldMedia(buf.withheld, extra);
      // Withheld-only must not arm the orphan timer: flush() of an empty
      // images/videos batch deletes the buffer and would drop the count
      // before execution_success can report it. Audio-only is the same shape
      // for the same reason (#2126) — its refs live on the buffer that flush()
      // would delete without emitting, so onExecutionSuccess is what reports it.
      // 3D-only likewise (#2128): a Save3DAdvanced attaches nothing either.
      if (images.length || videos.length) arm(k);
    },

    /** ComfyUI `execution_success` — the authoritative flush for THIS prompt. */
    onExecutionSuccess(id) {
      const k = key(id);
      active.delete(k);
      // Already terminal (e.g. delivered via reconcile, even if its delivery is
      // being re-pended) — a late/replayed success must not re-flush or re-mark
      // (which would clear the re-pend and lose the retry). Just retire residual
      // live state (codex P1 idempotency fence; `terminal`, not `delivered`).
      if (terminal.has(k)) {
        starts.delete(k);
    startObserved.delete(k);
        return;
      }
      notePanelRunLifecycle(k);
      // #356 Bug 2 — a run that produced NO image and NO video buffers nothing
      // (onExecuted discards a media-less `executed`), so flush() returns at its
      // `!buf` guard and the agent is never told the run finished. For a canvas run
      // the user started, that silence is harmless. For a run the PANEL queued it is
      // an indefinite stall, because panel_run told the agent "you will be notified
      // automatically — do NOT poll — end your turn now and wait". The PROMISE is
      // what turns a silent completion into a wedged agent, which is why this is
      // scoped to the runs that carried it: `pending` holds exactly the panel-queued
      // ones (onQueued populates it), so a user's own UI run stays silent and no new
      // wakeups are introduced.
      //
      // Both reads happen BEFORE flush(): a flush that delivers an ordinary canvas
      // completion calls markDelivered (removing the key from `pending`) and retires
      // the duration start. A keyed panel_run remains pending until its receipt.
      // Snapshot this before flush(): flush() consumes the media buffers, so
      // checking hasBufferedMedia(k) afterwards would misclassify a media run
      // as a late media-less success. Withheld CompareFrames bags live on the
      // same buffer and must be read here too — flush() of an empty images/
      // videos batch returns without emitting, which is what we want (attach
      // none) but would otherwise drop the count (#1934).
      const hasMedia = hasBufferedMedia(k);
      const withheld = buffers.get(k)?.withheld ?? null;
      // #2126 — read with `withheld`, and for the same reason: flush() drops an
      // images/videos-empty buffer, so an audio-only run's refs have to be taken
      // BEFORE it or the completion frame reports a run that produced nothing.
      const audio = buffers.get(k)?.audio ?? null;
      // #2128 — same read, same reason: a Save3DAdvanced-only run buffers no
      // images/videos, so flush() drops the buffer without emitting and these refs
      // have to be taken off it first or the frame reports a run that produced
      // nothing while a 16 MB .glb sits in output/3D/.
      const models3d = buffers.get(k)?.models3d ?? null;
      const mediaLess = !hasMedia && panelQueued.has(k);
      const mediaLessStart = mediaLess ? starts.get(k) : null;
      flush(k);
      // `flush` deliberately held this media batch because the panel_run
      // dispatch had not received its delayed prompt id yet. It is not an
      // ordinary unkeyed canvas completion and must not be marked delivered
      // before onQueued can replay it with the stable key.
      if (terminalNoKeyCompletion.has(k)) {
        starts.delete(k);
        startObserved.delete(k);
        return;
      }
      if (mediaLess) {
        // Keep the panel_run in the recovery ledger until the orchestrator
        // acknowledges this exact completion. The terminal fence still blocks
        // late lifecycle events while /history reconciliation remains active.
        markTerminal(k);
        clearReconcileRetry(k);
        markDispatched(k);
        flushWithCompletionRecords(k, {
          key: k,
          promptId: promptIdOf(k),
          images: [],
          videos: [],
          durationMs: mediaLessStart != null ? now() - mediaLessStart : null,
          finishedAt: now(),
          noMedia: true,
          ...(audio?.length ? { audio } : {}),
          ...(models3d?.length ? { models3d } : {}),
          ...(withheld ? { withheld } : {}),
        });
        terminalNoMediaSuccess.delete(k);
      } else if (!hasMedia) {
        // The success was terminal, but onQueued may still be waiting for the
        // delayed /prompt response. Do not emit for an ordinary canvas run;
        // retain the success so a late panel receipt can apply the promise.
        const finishedAt = now();
        terminalNoMediaSuccess.set(k, {
          promptId: promptIdOf(k),
          durationMs: starts.has(k) ? finishedAt - starts.get(k) : null,
          finishedAt,
          at: finishedAt,
          ...(audio?.length ? { audio } : {}),
          ...(models3d?.length ? { models3d } : {}),
          ...(withheld ? { withheld } : {}),
        });
      }
      // Retire start for runs that buffered nothing (flush early-returns then).
      starts.delete(k);
    startObserved.delete(k);
      // A panel_run remains owed until the orchestrator explicitly acknowledges
      // the completion frame. Ordinary canvas runs retain the legacy transport
      // confirmation behavior.
      if (!hasCompletionRecords(k)) markDelivered(k);
    },

    /** ComfyUI `execution_error` — drop this prompt's buffer, deliver no batch. */
    onExecutionFailed(id) {
      const k = key(id);
      active.delete(k);
      const buf = buffers.get(k);
      if (buf?.timer) clearTimer(buf.timer);
      buffers.delete(k);
      terminalNoMediaSuccess.delete(k);
      starts.delete(k);
    startObserved.delete(k);
      // If already terminal (reconcile surfaced this run's outcome), don't re-mark
      // (which would clear a re-pend). The caller uses wasTerminal() BEFORE calling
      // this to suppress a duplicate run_error frame (codex P1).
      if (!terminal.has(k)) {
        panelRunCompletionKeys.delete(k);
        forgetPanelRunCandidate(k);
        terminalNoKeyCompletion.delete(k);
        terminalNoKeyFlushed.delete(k);
        notifyTerminalCompletionStateChange();
        markDelivered(k);
      }
    },

    /**
     * Legacy/secondary run-end: `executing` with node===null (queue idle).
     *
     * This flushes ONLY buffers whose prompt is NOT currently active — it can
     * never truncate a run ComfyUI still reports as in-flight (#200/#224). On
     * modern ComfyUI the authoritative `execution_success` has already cleared
     * `active` and flushed the buffer, so this is a no-op there; its remaining job
     * is a backstop for an ORPHAN/non-active leftover (e.g. a legacy __no_prompt__
     * buffer). Deliberately NOT trusting a possibly-spurious null to end an active
     * run is what makes an early/partial completion from a stray null unreachable.
     */
    onExecutingNull() {
      for (const k of [...buffers.keys()]) {
        // #2126 (codex gate P1) — only a buffer with something to ATTACH has
        // anything to salvage here. flush() of an images/videos-empty batch cannot
        // emit; all it does is DELETE the buffer, taking the audio/models3d/withheld
        // refs that onExecutionSuccess reads off it for the completion frame. The 3D
        // channel (#2128) depends on this guard exactly as the audio one does: a
        // Save3DAdvanced-only run buffers nothing attachable either. Queue-idle
        // routinely arrives before execution_success for a run whose start and
        // `executing(node)` frames were dropped, and destroying the refs there
        // re-creates the reported defect exactly: a run that produced a file,
        // reported to the agent as producing none. Reproduced by execution before
        // this guard existed — onQueued/onExecuted(audio)/onExecutingNull/
        // onExecutionSuccess flushed `{audio: null, noMedia: true}`.
        //
        // Retention is bounded: onExecuted put the key in `pending`, so reconcile
        // or the give-up eviction deletes the buffer if no terminal signal ever
        // comes, the next run's sequential flush in onExecutionStart clears it (and
        // there the refs ARE recoverable — that run reconciles from /history), and
        // execution_success itself deletes it via flush()'s empty-batch path.
        const panelRunDispatchPending = panelRunDispatchCandidates.has(k);
        if (!active.has(k) && !panelRunAwaitsAuthoritativeCompletion(k) && !panelRunDispatchPending && hasBufferedMedia(k)) flush(k);
      }
    },

    /**
     * `executing` with a node id. Anchors the render-start AND marks the prompt
     * active — this is the run-liveness signal that closes the "missed
     * execution_start" hole (it always precedes that node's `executed`), so the
     * timer can never early-flush a run whose start frame was dropped.
     */
    onExecutingNode(id) {
      if (id == null) return;
      // A late `executing` for an already-terminal run must not re-open it.
      if (terminal.has(key(id))) return;
      markStart(id);
      active.add(key(id));
      trackPending(id);
    },

    /**
     * Has this prompt already reached a TERMINAL outcome (via live success/error or
     * a /history reconcile)? The caller checks this BEFORE surfacing a live
     * execution_error so a reconciled/completed outcome isn't duplicated by a late
     * WS event — true even while its delivery is being re-pended for retry.
     */
    wasTerminal(id) {
      return terminal.has(key(id));
    },

    /**
     * Register a prompt_id the instant it is QUEUED (from the POST /prompt
     * response), before any WS lifecycle event. Closes the worst-case #370 hole:
     * a run that STARTS AND FINISHES entirely inside a connection drop — no
     * execution_start/executing/executed ever reaches us — is still reconcilable
     * against /history because we recorded its prompt_id at queue time.
     */
    onQueued(id, { routeId, sessionId = null, completionKey, dispatchToken = null } = {}) {
      const k = key(id);
      trackPending(id);
      let nextKey = null;
      const dispatch = dispatchToken ? panelRunDispatches.get(dispatchToken) : null;
      const isDispatchReceipt = !!dispatch && !dispatch.expired;
      if (isDispatchReceipt) {
        // The response names a prompt owned by THIS dispatch. Mark only this
        // token's receipt and claim only this id; candidates shared with an
        // overlapping dispatch remain fenced until that other token resolves.
        dispatch.receiptSeen = true;
        claimPanelRunCandidate(k, dispatchToken);
        // RegisterPromptId can call onQueued once per prompt in a batch. Defer
        // this token's candidate cleanup one microtask so all ids in that
        // response can claim their own candidates before the remaining ids are
        // released.
        scheduleUnclaimedPanelRunCandidateRelease(dispatchToken);
      }
      // #356 Bug 2 — records that THIS run carried panel_run's wait-for-it promise.
      if (id != null) {
        panelQueued.add(k);
        const suppliedKey = typeof completionKey === "string" && completionKey.trim() ? completionKey.trim() : null;
        // #1837 — retaining several SUPPLIED identities for one prompt is deliberate:
        // each one is a receipt the orchestrator opened, and each is owed its own
        // frame. Minting is different. createRunCompletionKey salts with
        // Date.now()+Math.random(), so a repeat registration of a run we already hold
        // would invent an identity NO orchestrator ticket knows — and since the flush
        // emits one frame per record, that invented row becomes a second agent turn
        // for a single finished run. Reuse what the run already carries instead.
        // This is the term 4641ed01 added alongside the salt, replacing a key its own
        // comment called "deterministic across retries"; #1833 dropped it.
        const existingKey = completionRecordFor(k)?.completionKey ?? null;
        nextKey = suppliedKey || existingKey || createRunCompletionKey(routeId, sessionId, k);
        if (nextKey) {
          if (addCompletionRecord(k, { completionKey: nextKey, routeId, sessionId })) {
            notifyCompletionStateChange();
          }
        }
      }
      const lateMedia = id != null ? terminalNoKeyCompletion.get(k) : null;
      if (lateMedia) {
        terminalNoKeyCompletion.delete(k);
        terminalNoKeyFlushed.delete(k);
        panelRunCompletionKeys.delete(k);
        notifyTerminalCompletionStateChange();
        delivered.delete(k);
        if (hasCompletionRecords(k)) {
          if (!pending.has(k)) pending.set(k, { promptId: k, at: now() });
          markTerminal(k);
          clearReconcileRetry(k);
          markDispatched(k);
          flushWithCompletionRecords(k, { ...lateMedia, key: k });
        } else {
          releaseUnkeyedCompletion(k, lateMedia, { retire: true });
        }
      }
      // #1728 P2 — execution_success can win the race with the delayed /prompt
      // response. The terminal fence correctly blocks re-pending, but before this
      // handoff the media-less decision had already observed panelQueued=false.
      // Consume the retained terminal success once, then use the same onFlush /
      // delivery-fence path as an on-time panel queue.
      const lateSuccess = id != null ? terminalNoMediaSuccess.get(k) : null;
      if (lateSuccess) {
        terminalNoMediaSuccess.delete(k);
        panelRunCompletionKeys.delete(k);
        delivered.delete(k);
        if (hasCompletionRecords(k)) {
          if (!pending.has(k)) pending.set(k, { promptId: k, at: now() });
          markTerminal(k);
          clearReconcileRetry(k);
        } else {
          markDelivered(k);
        }
        markDispatched(k);
        flushWithCompletionRecords(k, {
          key: k,
          promptId: lateSuccess.promptId,
          images: [],
          videos: [],
          durationMs: lateSuccess.durationMs,
          finishedAt: lateSuccess.finishedAt,
          noMedia: true,
          ...(lateSuccess.audio?.length ? { audio: lateSuccess.audio } : {}),
          ...(lateSuccess.models3d?.length ? { models3d: lateSuccess.models3d } : {}),
          ...(lateSuccess.withheld ? { withheld: lateSuccess.withheld } : {}),
        });
      }
      return nextKey;
    },

    /**
     * Caller reports the completion frame for `id` was confirmed delivered to the
     * agent (legacy transport confirmation, an empty batch, or the keyed
     * orchestrator receipt). Retires it from pending and drops any retained replay.
     */
    markDelivered(id, completionKey) {
      const k = key(id);
      const exactKey = typeof completionKey === "string" && completionKey.trim() ? completionKey.trim() : null;
      if (exactKey) {
        if (!removeCompletionRecord(k, exactKey)) return;
        if (hasCompletionRecords(k)) {
          notifyCompletionStateChange();
          return;
        }
      } else {
        clearCompletionRecords(k);
      }
      // The CALLER confirming delivery is the only proof the agent was told, so
      // this — not the tracker's own optimistic retire — is what releases the
      // delivery hold isSettled() reports on (#585).
      clearAwaitingDelivery(k);
      // #356 Bug 2 — and it is the only point at which the panel-queued mark can be
      // retired safely, for the same reason: before this, a re-pend is still possible.
      panelQueued.delete(k);
      liveReplays.delete(k);
      terminalNoKeyCompletion.delete(key(id));
      terminalNoKeyFlushed.delete(key(id));
      panelRunCompletionKeys.delete(key(id));
      forgetPanelRunCandidate(key(id));
      notifyCompletionStateChange();
      notifyTerminalCompletionStateChange();
      markDelivered(id);
    },

    /**
     * The orchestrator accepted this exact completion frame. A prompt id alone
     * is insufficient: a stale receipt must not retire a newer route's run.
     */
    acknowledgeDelivery(id, completionKey) {
      if (id == null || typeof completionKey !== "string") return false;
      const k = key(id);
      if (!removeCompletionRecord(k, completionKey)) return false;
      if (hasCompletionRecords(k)) {
        notifyCompletionStateChange();
        return true;
      }
      clearAwaitingDelivery(k);
      panelQueued.delete(k);
      liveReplays.delete(k);
      terminalNoKeyCompletion.delete(k);
      terminalNoKeyFlushed.delete(k);
      panelRunCompletionKeys.delete(k);
      forgetPanelRunCandidate(k);
      notifyCompletionStateChange();
      notifyTerminalCompletionStateChange();
      markDelivered(k);
      return true;
    },

    /**
     * Caller reports the completion frame for `id` could NOT be delivered (bridge
     * down when the flush fired). Re-pend it so the next reconnect first replays
     * the live batch, then falls back to /history when the lifecycle output was
     * not observed (#370/#1619).
     */
    markUndelivered(id, completionKey) {
      if (id == null) return;
      const k = key(id);
      const exactKey = typeof completionKey === "string" && completionKey.trim() ? completionKey.trim() : null;
      if (exactKey && !completionRecords(k).some((record) => record.completionKey === exactKey)) return;
      // Clear ONLY the delivery/reconcile fence so the outcome is re-reconciled and
      // re-delivered. The `terminal` REPLAY fence is deliberately LEFT intact: the
      // run already completed, so a late/replayed execution_start for it must stay
      // fenced (or it would clobber a different live run's buffer — codex P1). Also
      // cancel any in-flight retry so the re-pend restarts cleanly on the next edge.
      delivered.delete(k);
      clearReconcileRetry(k);
      // #1842 — that frame never left the browser, so it must not spend a
      // delivery slot. Give exactly IT back, and nothing more: a refusal says
      // nothing about the frames that DID leave, and resetting the count on one
      // would let a flapping transport mint an unbounded number of agent turns
      // for one finished run — the bound this change exists to impose.
      releaseUnackedDelivery(k);
      // It is back to being OWED, not in-flight — drop the delivery hold so the
      // 120s backstop can't be what decides isSettled() for it (#585).
      clearAwaitingDelivery(k);
      if (!pending.has(k)) pending.set(k, { promptId: k, at: now() }); // normalized string id
      notifyCompletionStateChange();
      // comfyui-mcp#1739 — the re-pend is only half the recovery: the ledger the
      // run just re-entered may have NO sweeper left (the safety sweep disarmed
      // during the optimistic-retire window), so notify the wiring to re-arm it.
      if (typeof onRepend === "function") onRepend(promptIdOf(k));
    },

    /** Mark a panel_run dispatch as active before queuePrompt starts. */
    beginPanelRun() {
      const token = `panel-run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
      while (panelRunDispatches.size >= MAX_PANEL_RUN_DISPATCHES) {
        const oldest = panelRunDispatches.keys().next().value;
        if (oldest == null) break;
        expirePanelRunDispatch(oldest);
      }
      const dispatch = {
        acceptsCandidates: true,
        // `endPanelRun` closes normal queue admission, but a late websocket
        // lifecycle frame can still precede the delayed /prompt receipt. Keep
        // only this bounded provisional-candidate phase for that race.
        acceptsLateCandidates: false,
        holdsUnkeyedCompletions: true,
        receiptSeen: false,
        holdExpired: false,
        holdExpiresAt: now() + PANEL_RUN_DISPATCH_HOLD_MS,
        holdTimer: null,
        graceTimer: null,
        candidates: new Set(),
      };
      dispatch.holdTimer = setTimer(
        () => expirePanelRunDispatchHold(token),
        PANEL_RUN_DISPATCH_HOLD_MS,
      );
      panelRunDispatches.set(token, dispatch);
      return token;
    },

    /** End a known dispatch without disturbing prompt ids already registered. */
    endPanelRun(token) {
      const dispatch = token ? panelRunDispatches.get(token) : null;
      if (!dispatch) return;
      // Stop admitting new lifecycle ids once queuePrompt has settled, but keep
      // this token's candidates and receipt window until its original bounded
      // hold expires. A delayed response may still bind the exact prompt.
      dispatch.acceptsCandidates = false;
      dispatch.holdsUnkeyedCompletions = false;
      if (dispatch.receiptSeen) finalizePanelRunDispatchReceipt(token);
      else dispatch.acceptsLateCandidates = true;
      releaseHeldUnkeyedCompletions();
    },

    /** Stable key used by the matching run_receipt control frame. */
    completionKeyFor(id, routeId, sessionId) {
      return completionRecordFor(key(id), routeId, sessionId)?.completionKey ?? null;
    },

    /** Persistable route/session/key metadata for pending panel-run ids. */
    completionMetadata() {
      return completionMetadataSnapshot();
    },

    /** Persistable terminal media held for a delayed prompt-scoped key. */
    terminalCompletionMetadata() {
      return terminalCompletionMetadataSnapshot();
    },

    /** Restore one held terminal record after teardown/reload. */
    restoreTerminalCompletion(entry) {
      const k = key(entry?.promptId);
      const payload = entry?.payload;
      if (
        k === NO_PROMPT_KEY ||
        !payload ||
        typeof payload !== "object" ||
        (!Array.isArray(payload.images) && !Array.isArray(payload.videos)) ||
        (!payload.images?.length && !payload.videos?.length)
      ) {
        return false;
      }
      terminalNoKeyCompletion.set(k, {
        key: k,
        promptId: k,
        images: Array.isArray(payload.images) ? [...payload.images] : [],
        videos: Array.isArray(payload.videos) ? [...payload.videos] : [],
        // #2126 — restored only when it is genuinely an array of refs; a persisted
        // record from an older build simply has no `audio` key, and must not become
        // an `audio: []` the composer then reasons about.
        ...(Array.isArray(payload.audio) && payload.audio.length
          ? { audio: [...payload.audio] }
          : {}),
        // #2128 — restored on the same terms: only from a genuine non-empty array,
        // so a record persisted by a build without the key does not gain a
        // `models3d: []` the composer then reasons about.
        ...(Array.isArray(payload.models3d) && payload.models3d.length
          ? { models3d: [...payload.models3d] }
          : {}),
        durationMs: Number.isFinite(payload.durationMs) ? payload.durationMs : null,
        finishedAt: Number.isFinite(payload.finishedAt) ? payload.finishedAt : null,
        ...(typeof payload.duplicateOf === "string" ? { duplicateOf: payload.duplicateOf } : {}),
        ...(typeof payload.looksCached === "boolean" ? { looksCached: payload.looksCached } : {}),
      });
      if (entry.unkeyedFlushed === true) terminalNoKeyFlushed.add(k);
      else terminalNoKeyFlushed.delete(k);
      panelRunCompletionKeys.add(k);
      if (!pending.has(k)) pending.set(k, { promptId: k, at: now() });
      markTerminal(k);
      return true;
    },

    dispose() {
      for (const dispatch of panelRunDispatches.values()) {
        try { if (dispatch.holdTimer != null) clearTimer(dispatch.holdTimer); } catch {}
        try { if (dispatch.graceTimer != null) clearTimer(dispatch.graceTimer); } catch {}
      }
      panelRunDispatches.clear();
      panelRunDispatchCandidates.clear();
      panelRunCandidateReleaseScheduled.clear();
    },

    /**
     * True when NO completion frame is still owed to the agent for `id` — the run
     * is neither pending recovery NOR mid-delivery. For legacy canvas runs,
     * `hasPending()` can go false when flush() optimistically retires the run,
     * before async compose+send resolves; keyed panel_run completions remain in
     * pending until the orchestrator receipt. #585 gates the post-restart resume
     * nudge on this so it can never overtake the completion it is waiting for.
     * An id the tracker has never heard of is settled (nothing is owed).
     */
    isSettled(id) {
      const k = key(id);
      return !pending.has(k) && !awaitingDelivery.has(k);
    },

    /**
     * True when this run's completion frame was dispatched to the caller and the
     * caller NEVER confirmed (or denied) delivery within the watchdog window. The
     * run no longer blocks — isSettled() is true for it, so it can't strand a
     * restart-resume — but the agent may never have been told, so a caller that
     * gates on delivery must DISCLOSE the uncertainty rather than assert that the
     * result was delivered (#585).
     */
    isDeliveryUnconfirmed(id) {
      return unconfirmedDelivery.has(key(id));
    },

    /**
     * Caller reports that a run's ONLY agent-facing outcome could not be sent, and
     * there is nothing left to re-pend — the give-up path, which evicts the run
     * from the recovery ledger before firing its one-time notice. Without this the
     * run would read as cleanly settled and a delivery-gated caller would assert
     * the agent had been told (#585). Flagging it keeps it non-blocking but makes
     * the uncertainty visible.
     */
    markDeliveryUnconfirmed(id) {
      if (id == null) return;
      flagUnconfirmedDelivery(key(id));
    },

    /**
     * True when this tracker has any record of `id` — pending, mid-delivery, or
     * already terminal. Lets a caller re-adopt a run id recovered from persistent
     * state (e.g. the #585 reboot marker after a frontend reload) WITHOUT
     * resurrecting one this mount has already resolved.
     */
    isKnown(id) {
      const k = key(id);
      // `unconfirmedDelivery` is included deliberately: the `terminal` replay fence
      // ages out after its TTL, and without this a still-flagged run could be
      // re-adopted later in the SAME mount and have its completion dispatched a
      // second time. A new mount (fresh tracker) knows none of these and re-adopts
      // it — which is the intended RECOVERY of an unconfirmed frame.
      return pending.has(k) || awaitingDelivery.has(k) || unconfirmedDelivery.has(k) || terminal.has(k);
    },

    /**
     * Every real prompt_id that is still owed a completion frame. Snapshotted when
     * a reboot is armed so the post-restart resume can be correlated to THOSE runs
     * specifically, never to a global "is anything pending" count — which an
     * unrelated workflow's render would make true, swallowing a legitimate resume
     * (#585).
     */
    unsettledPromptIds() {
      const ids = [];
      const seen = new Set();
      const add = (k) => {
        if (k === NO_PROMPT_KEY || seen.has(k)) return;
        seen.add(k);
        ids.push(k);
      };
      for (const k of pending.keys()) add(k);
      for (const k of awaitingDelivery.keys()) add(k);
      // Runs whose delivery was never confirmed belong here too. They are "settled"
      // only in the sense that they no longer BLOCK — we still do not know the agent
      // was told. Omitting them would leave a reboot armed after the 120s watchdog
      // with no id to reason about, and the resume would fall back to the plain
      // "your result was already delivered" wording: the exact false reassurance the
      // unconfirmed state exists to prevent.
      for (const k of unconfirmedDelivery.keys()) add(k);
      return ids;
    },

    /**
     * Reconcile every still-pending prompt against ComfyUI's `/history` and
     * deliver any terminal outcome exactly once. Call on reconnect (WS back OR
     * bridge back).
     *
     * @param {object} args
     * @param {(promptId:string)=>Promise<object|null>} args.fetchHistory  Resolves
     *   the per-prompt `/history/<id>` entry (already unwrapped from `{[id]:…}`), or
     *   null when absent.
     * @param {(promptId:string)=>Promise<boolean|null>} [args.fetchQueued]  Resolves
     *   whether the prompt is still in ComfyUI's `/queue` (running OR pending): true
     *   present, false definitively absent, null couldn't determine. Consulted only
     *   when /history is non-terminal, to tell a still-running render apart from a
     *   genuinely gone one — a running render is NEVER given up (codex P1).
     * @param {(m:object)=>boolean} [args.isVideo]  Output classifier (see parse).
     * @param {()=>boolean} [args.recoveryCurrent] Opt into grouped recovery
     *   while the original route and conversation still own this pass.
     * @returns {Promise<Array<{promptId:string, status:string, delivered?:boolean}>>}
     *   One row per pending prompt inspected — the caller surfaces error/unknown
     *   notices; SUCCESS batches are delivered here via onFlush.
     */
    async reconcile({ fetchHistory, fetchQueued, isVideo, recoveryCurrent } = {}) {
      const summary = [];
      pruneFences(); // reconnect is a natural sweep point for old fences
      const canFetchHistory = typeof fetchHistory === "function";
      const backlog = typeof recoveryCurrent === "function" ? { multiple: pending.size > 1, rows: [] } : null;
      for (const [, info] of [...pending.entries()]) {
        const promptId = info.promptId;
        if (promptId == null) continue;
        if (!canFetchHistory && !liveReplays.has(key(promptId))) continue;
        const row = await reconcileKey(promptId, fetchHistory, fetchQueued, isVideo, backlog);
        if (!row) continue; // resolved by a live event meanwhile — nothing to report
        const clean = { promptId: row.promptId, status: row.status };
        if (row.delivered !== undefined) clean.delivered = row.delivered;
        summary.push(clean);
        // A not-yet-terminal outcome (transient /history miss OR still running)
        // must not be stranded: this reconcile call is a FRESH episode (a reconnect
        // edge / explicit poll), so reset the retry budget first — a prompt stranded
        // by one episode's exhausted budget gets a fresh set of attempts on the
        // next. afterReconcileRow then either schedules a bounded retry, gives up +
        // evicts an absent-history prompt, or leaves a running one pending (P1-3,
        // and the memory-leak give-up — fires even when maxReconcileRetries===0).
        if (row.retriable) retryCounts.delete(key(promptId));
        afterReconcileRow(row, promptId, fetchHistory, fetchQueued, isVideo);
      }
      // No awaits here. Check ownership and re-check each pending record:
      // a live completion, acknowledgement, retry or id reuse can win while
      // another prompt is still being read. Leave moved routes pending.
      if (backlog?.rows.length && recoveryCurrent()) {
        for (const row of backlog.rows) {
          const { k, promptId, info, delivery } = row;
          if (!info || pending.get(k) !== info || delivered.has(k) || liveReplays.has(k) ||
              awaitingDelivery.get(k) !== delivery || unackedDeliveriesExhausted(k)) continue;
          summary.push(finishHistory(k, promptId, row, true));
        }
      }
      return summary;
    },

    /** Synchronous start lookup (diagnostics / fallbacks). */
    startFor(id) {
      return starts.get(key(id));
    },

    /**
     * True while ANY run's completion has not yet been confirmed delivered — i.e.
     * the recovery ledger is non-empty. Drives the panel's periodic SAFETY-SWEEP
     * reconcile (panel#356 Bug 2): the reconnect reconcile is EDGE-triggered
     * (ComfyUI `reconnected` / bridge back), so a completion that lands during an
     * UNOBSERVED WS reconnect in an idle gap between agent turns is never recovered.
     * A sweep that re-runs `reconcile()` while this stays true closes that hole, and
     * self-disarms the instant the ledger drains (so an idle panel keeps no timer).
     */
    hasPending() {
      return pending.size > 0;
    },

    // Introspection for tests / diagnostics.
    _active: active,
    _buffers: buffers,
    _liveReplays: liveReplays,
    _starts: starts,
    _pending: pending,
    _delivered: delivered,
    _terminal: terminal,
    _awaitingDelivery: awaitingDelivery,
    _unconfirmedDelivery: unconfirmedDelivery,
    _unackedDeliveries: unackedDeliveries,
    _terminalNoKeyCompletion: terminalNoKeyCompletion,
    _terminalNoKeyFlushed: terminalNoKeyFlushed,
    _panelRunCompletionKeys: panelRunCompletionKeys,
    _panelRunDispatches: panelRunDispatches,
    _panelRunDispatchCandidates: panelRunDispatchCandidates,
  };
}
