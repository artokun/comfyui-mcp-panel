// #1709 — retain a node definition that graph_add_node already verified and used.
//
// This is deliberately narrower than the whole /object_info cache: it stores one detached
// class definition, and only for the exact backend epoch and graph/workflow binding that
// performed the verified add. A reconnect, an authoritative whole-schema answer, a tab
// switch, or a graph switch can therefore never authorize an add from an old entry.
//
// A same-connection refresh that NEVER ANSWERS is not one of those events. Destroying the
// proofs at refresh start turned a busy /object_info (panel_refresh_nodes returning
// refreshed:false) into a #458 refusal of a class this session already added on this
// connection. beginReplacement fences reuse while the replacement is unresolved;
// retainAfterReplacementFailure restores it when the live routes were silent;
// acceptReplacement drops the proofs only once a current whole map actually landed.

function usableContext(context) {
  return !!(
    context &&
    context.app &&
    context.graph &&
    context.rootGraph &&
    context.workflow
  );
}

function sameContext(a, b) {
  return (
    a.app === b.app &&
    a.graph === b.graph &&
    a.rootGraph === b.rootGraph &&
    a.workflow === b.workflow
  );
}

function usableEpoch(epoch) {
  return Number.isFinite(epoch);
}

// A successful per-type read after a failed catalog read can shorten the
// next probe in a burst. This stores no schema and grants no write authority.
const SCOPED_PROBE_HINT_MS = 15000;

export function createVerifiedNodeDefCache() {
  const entries = new Map();
  let generation = 0;
  let replacementPending = false;
  let probeHint = null;
  // The cache supplies one token per physical request. A joined read is still
  // cached evidence, but a peer accepting that SAME reply is not a refresh.
  const accepted = new WeakMap();
  const scopedReads = new WeakMap();
  const catalogOmissions = new Set();
  let omissionEpoch = null;
  let omissionGroup = null;

  function dropEntries() {
    probeHint = null;
    entries.clear();
    replacementPending = false;
  }

  return {
    generation() {
      return generation;
    },

    // Only a routing hint. No cached class definition can authorize a write.
    noteCatalogOmission(classType, epoch) {
      if (typeof classType !== "string" || !classType || !usableEpoch(epoch)) return;
      if (epoch !== omissionEpoch) catalogOmissions.clear();
      omissionEpoch = epoch;
      catalogOmissions.add(classType);
    },

    prefersScopedRead(classType, epoch) {
      return epoch === omissionEpoch && catalogOmissions.has(classType);
    },

    // Take once at physical request start. If neither route works next time,
    // restore the full budget without waiting for the hint to expire.
    takeShortProbe(epoch, now = performance.now()) {
      const hint = probeHint;
      probeHint = null;
      return !!hint && hint.epoch === epoch && hint.generation === generation &&
        now >= hint.at && now - hint.at < SCOPED_PROBE_HINT_MS;
    },

    // Edits that start before the first class lookup settles can share that
    // lookup and its invalidation. A later edit must ask again, even if the
    // node and the server connection have not changed.
    omittedClassGroup(epoch) {
      if (!omissionGroup?.current(epoch)) omissionGroup = this.scopedGroup(null, epoch);
      return omissionGroup;
    },

    // All callers of one failed whole read share their individual class
    // probes. Retire older per-class and whole proofs once per observed class.
    // Only invalidations performed by this group advance its own generation.
    scopedGroup(observation, epoch) {
      const existing = observation && scopedReads.get(observation);
      if (existing) return existing;
      let expected = generation;
      const observed = new Set();
      const group = {
        pending: new Map(),
        finishRead() {
          if (omissionGroup === group) omissionGroup = null;
        },
        current: currentEpoch => epoch === currentEpoch && expected === generation,
        noteSuccess(now = performance.now()) {
          if (expected === generation && observed.size && usableEpoch(epoch) && Number.isFinite(now)) {
            probeHint = { epoch, generation, at: now };
          }
        },
        accept(classType) {
          if (expected !== generation || observed.has(classType)) return false;
          observed.add(classType);
          entries.delete(classType);
          generation += 1;
          expected = generation;
          return true;
        },
      };
      if (observation) scopedReads.set(observation, group);
      return group;
    },

    observeWhole({ observation, issued, epoch, currentEpoch, provenance, hasDefs, authoritativeEmpty }) {
      if (epoch !== currentEpoch || provenance === "retired" || provenance === "reconnected" ||
          (observation && !observation.current())) return { current: false, acceptedLive: false };
      const shared = observation && accepted.get(observation);
      if (shared) {
        const current = hasDefs && shared.from === issued && shared.to === generation && shared.epoch === epoch;
        return { current, acceptedLive: false };
      }
      if (issued !== generation) return { current: false, acceptedLive: false };
      if (provenance !== "live" || !(hasDefs || authoritativeEmpty)) {
        return { current: true, acceptedLive: false };
      }

      // Advance once per live whole answer, including a verified empty one.
      // An intervening invalidate, refresh or reconnect still retires all peers.
      generation += 1;
      dropEntries();
      if (hasDefs && observation) accepted.set(observation, { from: issued, to: generation, epoch });
      return { current: true, acceptedLive: true };
    },

    isReplacementPending() {
      return replacementPending;
    },

    get(classType, { epoch, context, generation: expectedGeneration } = {}) {
      if (
        replacementPending ||
        typeof classType !== "string" ||
        !usableEpoch(epoch) ||
        !usableContext(context) ||
        expectedGeneration !== generation
      ) {
        return undefined;
      }
      const entry = entries.get(classType);
      if (!entry || entry.epoch !== epoch || !sameContext(entry.context, context)) return undefined;
      return entry.def;
    },

    set(classType, def, { epoch, context, generation: expectedGeneration } = {}) {
      if (
        replacementPending ||
        typeof classType !== "string" ||
        !classType ||
        !def ||
        typeof def !== "object" ||
        Array.isArray(def) ||
        !usableEpoch(epoch) ||
        !usableContext(context) ||
        expectedGeneration !== generation
      ) {
        return false;
      }
      entries.set(classType, {
        def,
        epoch,
        context: {
          app: context.app,
          graph: context.graph,
          rootGraph: context.rootGraph,
          workflow: context.workflow,
        },
      });
      return true;
    },

    // Fence reuse without destroying proofs. Generation advances so an in-flight probe
    // issued before this refresh cannot file or reuse under the new generation; the
    // entries stay so a silent replacement can restore them.
    beginReplacement() {
      generation += 1;
      replacementPending = true;
    },

    // An authoritative current whole map landed. Proofs are superseded; do not bump
    // generation again — the refresh that observed this answer is still current.
    acceptReplacement() {
      dropEntries();
    },

    // The replacement never answered. Re-enable remaining proofs whose epoch still
    // matches. A down socket or unreadable epoch discards them instead.
    retainAfterReplacementFailure({ epoch: currentEpoch, socketDown = false } = {}) {
      replacementPending = false;
      if (socketDown || !usableEpoch(currentEpoch)) {
        entries.clear();
        return false;
      }
      for (const [classType, entry] of entries) {
        if (entry.epoch !== currentEpoch) entries.delete(classType);
      }
      return entries.size > 0;
    },

    // An authoritative absence or any schema/backend invalidation drops the type. The
    // class key is global because an observed backend absence is not workflow-specific.
    // Advance the generation even when the requested entry is already absent: an in-flight
    // writer must not repopulate proof after this invalidation.
    invalidate(classType) {
      generation += 1;
      if (typeof classType === "string" && classType) entries.delete(classType);
      else entries.clear();
    },

    clear() {
      generation += 1;
      dropEntries();
    },
  };
}
