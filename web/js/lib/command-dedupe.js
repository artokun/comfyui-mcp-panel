// Rid dedupe ledger for inbound agent commands (#517).
//
// The bridge correlates every command frame by `rid`. A mutation that times out
// bridge-side may STILL apply here, and when the apparently-failed command is
// retried under the SAME request id (a replayed frame after a reconnect, or the
// orchestrator deliberately re-dispatching the SAME logical command under its
// original rid after a timeout) the panel must not execute it a second time —
// a re-applied graph_add_node / graph_remove_node is how a timed-out mutation
// plus its retry lands twice (duplicate / orphan nodes).
//
// This ledger makes every rid-correlated command IDEMPOTENT at the point of
// application: the FIRST delivery of a rid executes and its reply is recorded;
// any later delivery of the same rid is answered with that ORIGINAL reply —
// awaited first if the first execution is still in flight — and never runs the
// executor again (so no second mutation and no duplicate activity card).
//
// The dedupe identity is optional OWNER SCOPE + rid + PAYLOAD FINGERPRINT
// (commandFingerprint below: the frame minus `rid` and `retry_of`,
// canonical-stringified). The panel's owner scope is the server-issued session
// epoch: the same process can reconnect and dedupe safely, while a retained rid
// from a restarted process is unknown. Within a scope, the
// bridge's re-dispatch of the SAME logical command reproduces the frame exactly,
// so it dedupes — but a rid arriving with a MISMATCHED fingerprint is NOT the
// same command (a genuinely new command that happens to reuse a prior rid:
// re-targeted or replaced socket, different workflow). It is never answered
// from the ledger: it executes fresh, and the reuse is logged once via
// onRidReuse (the bridge should only ever re-dispatch the SAME command under a
// reused rid).
//
// #694 — the orchestrator NEVER reuses rids (#683/#687): a timed-out command is
// retried under a FRESH rid plus `retry_of` pointing at the original rid.
// `retry_of` is correlation metadata, the same class as `rid`, so it is
// excluded from the fingerprint too — a retry fingerprints IDENTICALLY to the
// command it retries, and the handler answers it from the original's ledger
// entry (with the rid rewritten to the retry's, which is what the
// orchestrator's pending map is waiting on). A genuinely fresh command with
// identical args carries no `retry_of`: it shares the fingerprint but misses
// on its new rid, so it executes.
//
// Bounded: oldest-first eviction of SETTLED entries — swept on every begin AND
// every settle (a past-cap burst of concurrent in-flight commands has nothing
// evictable at begin; only a settle-time sweep re-applies the bound as those
// entries complete) — keeps a long session from growing it without limit. An
// IN-FLIGHT entry is NEVER evicted — dropping an unsettled command would let
// its replay re-execute and double-apply a mutation — so past `cap` CONCURRENT
// in-flight commands the ledger simply grows (bounded by real concurrency,
// which is tiny); the settled cap still applies. Keep recent edit replies
// ahead of read traffic. On a miss, only the dispatcher knows whether this
// is new work or an explicit mutation retry that needs proof.
//
// Dependency-free (no LiteGraph, no DOM). Unit-testable with plain fixtures.

/** Recursively key-sorted JSON so equality is independent of key insertion order. */
function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

/**
 * Fingerprint of a command frame's IDENTITY: every field except the transport
 * `rid` and the retry-correlation `retry_of` (#694 — both are metadata, not
 * command identity), i.e. cmd + all args + the bridge-stamped workflow_uuid,
 * canonicalized so key insertion order doesn't matter. The bridge's re-dispatch
 * of the SAME logical command yields an identical fingerprint — including a
 * retry under a FRESH rid, which differs from the original ONLY in rid +
 * retry_of — while any genuinely different command, even one differing only in
 * workflow_uuid, differs here too.
 */
export function commandFingerprint(msg) {
  const identity = { ...msg };
  delete identity.rid; // transport correlation only — NOT part of command identity
  delete identity.retry_of; // #694 — retry correlation only — same class as rid
  return stableStringify(identity);
}

/**
 * @param {number} cap  max remembered SETTLED entries (recent edits preferred;
 *    swept on begin and on settle)
 * @param {(message: string) => void} [onRidReuse]  called once when a rid
 *    arrives under a DIFFERENT fingerprint than a remembered entry — i.e. the
 *    bridge reused a request id for different work (anomalous; worth a log).
 * @returns {{
 *   get(rid: string, fingerprint: string, scope?: unknown): object | Promise<object> | undefined,
 *   lookupRetry(rid: string, fingerprint: string, scope?: unknown): { status: "match", reply: object | Promise<object> } | { status: "mismatch" } | { status: "unknown" },
 *   settledMutation(rid: string, scope: unknown, owner: object): object | undefined,
 *   begin(rid: string, fingerprint: string, scope?: unknown, mutation?: boolean, owner?: object): (reply: object) => void,
 * }} get() returns undefined for a fresh rid+fingerprint, the settled reply
 *    object once the command completed, or a promise of it while the first
 *    execution is still in flight. lookupRetry() additionally distinguishes an
 *    unknown/evicted token from a remembered token for different work. begin()
 *    records a fresh rid+fingerprint as in-flight and returns its settle(reply)
 *    function. `scope` is an optional owner dimension. The panel supplies the
 *    orchestrator session epoch, so a retained rid from a predecessor process
 *    is unknown in the new process.
 */
export function createCommandDedupeLedger(cap = 200, onRidReuse) {
  // JSON tuple `[scope, rid, fingerprint]` →
  // { scope, rid, inflight: true, promise } in-flight |
  // { scope, rid, inflight: false, reply } settled. The scope is deliberately
  // an owned ledger dimension rather than part of the command fingerprint: a
  // predecessor session's retry token must be unknown in a new session, not a
  // retained token with a mismatched fingerprint. Map preserves insertion
  // order, so the oldest entry is always the first key.
  const entries = new Map();
  const keyFor = (scope, rid, fingerprint) => JSON.stringify([scope, rid, fingerprint]);

  // Evict oldest-first while over cap, but NEVER an in-flight entry (see
  // header): with every entry in flight this grows the ledger past cap
  // instead of evicting, which is the safe direction. Called on begin AND on
  // settle — a burst of >cap concurrent in-flight commands is only trimmable
  // once its entries start settling.
  const evictSettled = () => {
    if (entries.size <= cap) return;
    // #517: a long series of outline reads must not erase the outcome of
    // the edit they are inspecting. Reserve up to 32 settled edits WITHIN
    // the cap. Reads and older edits still age out, and in-flight commands
    // take precedence over every settled reply.
    const recent = [];
    for (const [key, entry] of entries) {
      if (entries.size <= cap) return;
      if (entry.inflight) continue;
      if (entry.mutation) {
        recent.push(key);
        if (recent.length > 32) entries.delete(recent.shift());
      } else {
        entries.delete(key);
      }
    }
    for (const key of recent) {
      if (entries.size <= cap) break;
      entries.delete(key);
    }
  };

  return {
    get(rid, fingerprint, scope) {
      const key = keyFor(scope, rid, fingerprint);
      const entry = entries.get(key);
      if (entry === undefined) return undefined;
      // LRU touch: a replayed entry is by definition still relevant — keep it
      // from ageing out while the bridge may still re-deliver it.
      entries.delete(key);
      entries.set(key, entry);
      return entry.inflight ? entry.promise : entry.reply;
    },
    lookupRetry(rid, fingerprint, scope) {
      const reply = this.get(rid, fingerprint, scope);
      if (reply !== undefined) return { status: "match", reply };
      // A retry token that is still retained but has no entry for this
      // fingerprint names different work. It must not fail open onto whichever
      // workflow is active now. Unknown tokens may still have a late receipt.
      for (const entry of entries.values()) {
        if (entry.scope === scope && entry.rid === rid) return { status: "mismatch" };
      }
      return { status: "unknown" };
    },
    // #517: a read-only probe has just the original request ID. Restrict
    // it to one unambiguous edit from this socket and epoch. Never join
    // work, touch the LRU, or expose interactive replies (including secrets).
    settledMutation(rid, scope, owner) {
      if (!owner || typeof rid !== "string" || !rid) return undefined;
      let hit;
      for (const entry of entries.values()) {
        if (entry.scope !== scope || entry.rid !== rid) continue;
        if (hit || entry.owner !== owner || !entry.mutation || entry.inflight) return undefined;
        hit = entry;
      }
      return hit?.reply?.rid === rid ? hit.reply : undefined;
    },
    begin(rid, fingerprint, scope, mutation = false, owner) {
      // begin() only runs after get() missed, so any same-rid entry exists
      // under a DIFFERENT fingerprint — the bridge reused a request id for
      // different work. Warn ONCE: this new entry dedupes its own replays, so
      // a retry of THIS command can't re-fire the warning.
      for (const e of entries.values()) {
        if (e.scope === scope && e.rid === rid) {
          onRidReuse?.(
            `[comfyui-mcp-panel] bridge rid "${rid}" reused for a DIFFERENT command payload — ` +
              `treating it as a new command (the original reply stays bound to its own payload)`,
          );
          break;
        }
      }
      const key = keyFor(scope, rid, fingerprint);
      let settle;
      entries.set(key, { scope, rid, mutation, owner, inflight: true, promise: new Promise((resolve) => { settle = resolve; }) });
      evictSettled();
      let settled = false;
      return (reply) => {
        if (settled) return; // settle exactly once — later calls can't rewrite history
        settled = true;
        settle(reply);
        // Collapse to the settled reply itself so later replays read it
        // synchronously (and `await` on either form is the same). The entry is
        // provably still present — in-flight entries are never evicted.
        const entry = entries.get(key);
        if (entry !== undefined) {
          entry.inflight = false;
          entry.reply = reply;
          delete entry.promise;
        }
        // A past-cap burst of concurrent in-flight commands grows the ledger
        // (nothing evictable at begin) — re-apply the bound as entries settle.
        evictSettled();
      };
    },
  };
}
