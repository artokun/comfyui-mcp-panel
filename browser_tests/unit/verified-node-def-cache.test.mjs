import test from "node:test";
import assert from "node:assert/strict";

import { createVerifiedNodeDefCache } from "../../web/js/lib/verified-node-def-cache.js";

function context() {
  return {
    app: {},
    graph: {},
    rootGraph: {},
    workflow: {},
  };
}

test("#1709 reuses only a verified class on the same backend and graph binding", () => {
  const cache = createVerifiedNodeDefCache();
  const binding = context();
  const def = { input: { required: { seed: ["INT", {}] } } };
  const generation = cache.generation();

  assert.equal(cache.set("VRAM_Debug", def, { epoch: 3, context: binding, generation }), true);
  assert.equal(cache.get("VRAM_Debug", { epoch: 3, context: binding, generation }), def);
  assert.equal(cache.get("NeverVerified", { epoch: 3, context: binding, generation }), undefined);
  assert.equal(cache.get("VRAM_Debug", { epoch: 4, context: binding, generation }), undefined);
  assert.equal(
    cache.get("VRAM_Debug", { epoch: 3, context: { ...binding, workflow: {} }, generation }),
    undefined,
  );
  assert.equal(
    cache.get("VRAM_Debug", { epoch: 3, context: { ...binding, graph: {} }, generation }),
    undefined,
  );
});

test("#1709 a failed replacement restores fenced proof, and a successful one drops it", () => {
  const cache = createVerifiedNodeDefCache();
  const binding = context();
  const def = { input: { required: { seed: ["INT", {}] } } };
  const generation = cache.generation();

  assert.equal(cache.set("VRAM_Debug", def, { epoch: 0, context: binding, generation }), true);
  cache.beginReplacement();
  assert.equal(cache.isReplacementPending(), true);
  assert.ok(cache.generation() > generation, "replacement advances the write fence");
  assert.equal(
    cache.get("VRAM_Debug", { epoch: 0, context: binding, generation: cache.generation() }),
    undefined,
    "proof cannot authorize while the replacement is unresolved",
  );
  assert.equal(
    cache.set("Other", { input: { required: {} } }, { epoch: 0, context: binding, generation: cache.generation() }),
    false,
    "an in-flight writer cannot repopulate proof during replacement",
  );

  assert.equal(cache.retainAfterReplacementFailure({ epoch: 0, socketDown: false }), true);
  assert.equal(cache.isReplacementPending(), false);
  assert.equal(
    cache.get("VRAM_Debug", { epoch: 0, context: binding, generation: cache.generation() }),
    def,
    "a silent replacement restores the previously verified class",
  );

  cache.beginReplacement();
  cache.acceptReplacement();
  assert.equal(cache.isReplacementPending(), false);
  assert.equal(
    cache.get("VRAM_Debug", { epoch: 0, context: binding, generation: cache.generation() }),
    undefined,
    "an authoritative whole map retires per-class proof",
  );
});

test("#1709 a down socket during replacement discards proof instead of restoring it", () => {
  const cache = createVerifiedNodeDefCache();
  const binding = context();
  const generation = cache.generation();
  assert.equal(
    cache.set("VRAM_Debug", { input: { required: {} } }, { epoch: 3, context: binding, generation }),
    true,
  );
  cache.beginReplacement();
  assert.equal(cache.retainAfterReplacementFailure({ epoch: 3, socketDown: true }), false);
  assert.equal(
    cache.get("VRAM_Debug", { epoch: 3, context: binding, generation: cache.generation() }),
    undefined,
  );
});

test("#1709 invalidating a class removes its reuse proof, and invalid inputs never enter", () => {
  const cache = createVerifiedNodeDefCache();
  const binding = context();
  const def = { input: { required: {} } };
  const generation = cache.generation();

  assert.equal(cache.set("VRAM_Debug", def, { epoch: 0, context: binding, generation }), true);
  cache.invalidate("VRAM_Debug");
  assert.ok(cache.generation() > generation, "invalidation advances the write fence");
  assert.equal(cache.get("VRAM_Debug", { epoch: 0, context: binding, generation }), undefined);
  assert.equal(
    cache.set("Never", null, { epoch: 0, context: binding, generation: cache.generation() }),
    false,
  );
  assert.equal(
    cache.set("Never", {}, { epoch: 0, context: binding, generation }),
    false,
    "a late writer from before invalidation cannot repopulate proof",
  );
  const currentGeneration = cache.generation();
  assert.equal(
    cache.set("Never", {}, { epoch: 0, context: binding, generation: currentGeneration }),
    true,
  );
  cache.clear();
  assert.equal(
    cache.get("Never", { epoch: 0, context: binding, generation: currentGeneration }),
    undefined,
  );
});

test("#2281 the same concurrent class lookup retires per-class proofs once and never crosses a refresh", () => {
  const cache = createVerifiedNodeDefCache();
  const token = {};
  const a = cache.scopedGroup(token, 1);
  const b = cache.scopedGroup(token, 1);
  const other = cache.scopedGroup({}, 1);
  const start = cache.generation();
  assert.equal(a, b);
  assert.notEqual(a, other);
  assert.equal(a.current(1), true);
  assert.equal(a.current(2), false);
  assert.equal(a.accept("CLIPTextEncode"), true);
  assert.equal(b.accept("CLIPTextEncode"), false);
  assert.equal(b.current(1), true);
  assert.equal(other.current(1), false);
  assert.equal(b.accept("KSampler"), true);
  assert.equal(cache.generation(), start + 2);
  cache.beginReplacement();
  assert.equal(b.current(1), false);
  assert.equal(b.accept("NotInOriginalRead"), false);
});

test("#2280 a scoped success shortens one immediate probe, never a later generation", () => {
  const cache = createVerifiedNodeDefCache();
  const group = cache.scopedGroup({}, 3);
  group.noteSuccess(100);
  assert.equal(cache.takeShortProbe(3, 101), false);
  group.accept("KSampler");
  group.noteSuccess(100);
  assert.equal(cache.takeShortProbe(3, 101), true);
  assert.equal(cache.takeShortProbe(3, 102), false);
  group.noteSuccess(200);
  assert.equal(cache.takeShortProbe(4, 201), false);
  group.noteSuccess(300);
  assert.equal(cache.takeShortProbe(3, 299), false);
  group.noteSuccess(400);
  assert.equal(cache.takeShortProbe(3, 15400), false);
  group.noteSuccess(500);
  cache.beginReplacement();
  group.noteSuccess(501);
  assert.equal(cache.takeShortProbe(3, 502), false);
  cache.retainAfterReplacementFailure({ epoch: 3 });
  assert.equal(cache.takeShortProbe(3, 503), false);
});

test("#289 a catalog omission changes the preferred query for one class on this connection only", () => {
  const cache = createVerifiedNodeDefCache();
  const generation = cache.generation();
  cache.noteCatalogOmission("Installed", 4);
  assert.equal(cache.prefersScopedRead("Installed", 4), true);
  assert.equal(cache.prefersScopedRead("Existing", 4), false);
  assert.equal(cache.prefersScopedRead("Installed", 5), false);
  assert.equal(cache.get("Installed", { epoch: 4, context: context(), generation }), undefined);
  cache.noteCatalogOmission("Another", 5);
  assert.equal(cache.prefersScopedRead("Installed", 4), false);
  assert.equal(cache.prefersScopedRead("Another", 5), true);
});

test("#289 only overlapping class lookups share a request and external invalidation always wins", () => {
  const cache = createVerifiedNodeDefCache();
  const a = cache.omittedClassGroup(4);
  const b = cache.omittedClassGroup(4);
  assert.equal(a, b);
  a.finishRead();
  assert.equal(a.accept("Installed"), true);
  assert.equal(b.current(4), true);
  assert.equal(b.accept("Installed"), false);
  const next = cache.omittedClassGroup(4);
  assert.notEqual(next, a);
  b.finishRead();
  assert.equal(next, cache.omittedClassGroup(4));
  cache.invalidate("Installed");
  assert.equal(next.current(4), false);
  assert.notEqual(next, cache.omittedClassGroup(4));
  assert.equal(next.current(5), false);
});
