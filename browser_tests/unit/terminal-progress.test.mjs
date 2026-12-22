import { test } from "node:test";
import assert from "node:assert/strict";
import { guardTerminalProgress, reconcileIdleProgress } from "../../web/js/lib/terminal-progress.js";

function fixture() {
  const frames = [];
  const api = {
    dispatchCustomEvent(...args) {
      assert.equal(this, api);
      frames.push(args);
      return false;
    },
  };
  guardTerminalProgress(api);
  return { api, frames };
}

const job = { prompt_id: "p" };
const late = { ...job, nodes: { "1": { ...job, state: "running", value: 36 } } };

for (const end of ["execution_interrupted", "execution_success", "execution_error"]) {
  test("#2179 stale progress after " + end + " cannot replace a new job", () => {
    const { api, frames } = fixture();
    const send = api.dispatchCustomEvent.bind(api);
    assert.equal(send(end, job), false);
    send("reconnecting");
    send("reconnected");
    send("execution_start", { prompt_id: "q" });
    assert.equal(send("progress", { ...job, value: 36 }), true);
    assert.equal(send("progress_state", late), true);
    assert.equal(frames.length, 4);
    assert.equal(send("progress", { prompt_id: "q", value: 15 }), false);
    // A new authoritative start supersedes even a terminal id.
    send("execution_start", job);
    assert.equal(send("progress_state", late), false);
    assert.equal(frames.length, 7);
  });
}

test("#2179 incomplete, mixed, cleanup and unrelated events still reach native listeners", () => {
  const { api, frames } = fixture();
  api.dispatchCustomEvent("execution_interrupted", job);
  for (const args of [
    ["progress", { value: 17 }],
    ["progress", { prompt_id: "p2" }, "extra"],
    ["progress_state", { ...job, nodes: {} }],
    ["progress_state", { ...job, nodes: { ...late.nodes, other: { prompt_id: "q" } } }],
    ["progress_state", { ...job, nodes: { 1: { value: 81 } } }],
    ["progress_state", { ...job, nodes: null }],
    ["progress_state", { nodes: late.nodes }],
    ["execution_error", job],
    ["executed", job],
    ["status", null],
  ]) {
    assert.equal(api.dispatchCustomEvent(...args), false);
    assert.deepEqual(frames.at(-1), args);
  }
});

test("#2179 filtering is installed once per API, bounded and independent across connections", () => {
  const { api } = fixture();
  const previous = api.dispatchCustomEvent;
  guardTerminalProgress(api);
  assert.equal(api.dispatchCustomEvent, previous);
  assert.doesNotThrow(() => guardTerminalProgress({}));
  api.dispatchCustomEvent("execution_interrupted", job);
  assert.equal(fixture().api.dispatchCustomEvent("progress", job), false);
  for (let id = 0; id < 256; id++) api.dispatchCustomEvent("execution_success", { prompt_id: String(id) });
  assert.equal(api.dispatchCustomEvent("progress", job), false);
  assert.equal(api.dispatchCustomEvent("progress", { prompt_id: "255" }), true);
});

const empty = { queue_running: [], queue_pending: [] };
const reply = (queue = empty) => ({ ok: true, json: async () => queue });

function idleProbe() {
  const { api, frames } = fixture();
  const store = {
    activeJobId: "p",
    clears: 0,
    clearActiveJobIfStale(active) {
      assert.deepEqual(active, new Set());
      this.clears++;
      this.activeJobId = null;
    },
  };
  const requests = [];
  api.fetchApi = (path, opts) => new Promise(resolve => requests.push({ path, opts, resolve }));
  const check = (read = () => store) => reconcileIdleProgress(api, read);
  return { api, frames, store, requests, check };
}

test("#2272 only a confirmed idle queue retires the badge and rejects its later frames", async () => {
  const { api, frames, store, requests, check } = idleProbe();
  const result = check();
  assert.equal(requests.length, 1);
  const { path, opts, resolve } = requests[0];
  assert.equal(path, "/queue");
  assert.equal(opts.cache, "no-store");
  assert.ok(opts.signal instanceof AbortSignal);
  resolve(reply());
  await result;
  assert.equal(store.clears, 1);
  assert.deepEqual(frames, [], "no invented completion or interruption");
  assert.equal(api.dispatchCustomEvent("progress_state", late), true);
  assert.equal(api.dispatchCustomEvent("progress", { prompt_id: "next" }), false);
  await check();
  assert.equal(requests.length, 1, "idle store needs no probe");
});

test("#2272 malformed, unavailable and nonempty queues cannot clear or suppress progress", async () => {
  for (const response of [
    null, { ...reply(), ok: false }, { ok: true, json: () => { throw Error("malformed"); } },
    reply(null), reply({}), reply({ queue_running: [] }), reply({ queue_pending: [] }),
    reply({ ...empty, queue_running: {} }), reply({ ...empty, queue_pending: "[]" }),
    reply({ ...empty, queue_running: [[0, "p"]] }), reply({ ...empty, queue_pending: [[1, "q"]] }),
  ]) {
    const { api, store, requests, check } = idleProbe();
    const result = check();
    requests[0].resolve(response);
    await result;
    assert.equal(store.clears, 0);
    assert.equal(api.dispatchCustomEvent("progress_state", late), false);
  }
});

test("#2272 stale queue reads cannot clear a newer job, store, socket or probe", async () => {
  for (const race of ["start", "reconnecting", "reconnected", "job", "store", "probe"]) {
    const { api, store, requests, check } = idleProbe();
    let current = store;
    const result = check(() => current);
    if (race === "start") api.dispatchCustomEvent("execution_start", job);
    if (race.startsWith("reconnect")) api.dispatchCustomEvent(race);
    if (race === "job") store.activeJobId = "q";
    if (race === "store") current = { ...store };
    if (race === "probe") {
      const next = check();
      requests[1].resolve(reply({ ...empty, queue_running: [[0, "p"]] }));
      await next;
    }
    requests[0].resolve(reply());
    await result;
    assert.equal(store.clears, 0, race);
    assert.equal(current.clears, 0, race);
    assert.equal(api.dispatchCustomEvent("progress_state", late), false);
  }
});

test("#2272 unsupported stores and failed reads leave native progress alone", async () => {
  const { api, store, requests, check } = idleProbe();
  await check(() => null);
  await check(() => ({ activeJobId: "p" }));
  await check(() => { throw Error("no store"); });
  assert.equal(requests.length, 0);
  api.fetchApi = async () => { throw Error("offline"); };
  await check();
  store.clearActiveJobIfStale = () => { throw Error("incompatible"); };
  api.fetchApi = async () => reply();
  await check();
  assert.equal(api.dispatchCustomEvent("progress_state", late), false);
});

function legacyProbe() {
  const probe = idleProbe();
  const { store } = probe;
  delete store.clearActiveJobIfStale;
  const other = { "2": { prompt_id: "q" } };
  const state = {
    activeJobId: "p",
    nodeProgressStates: late.nodes,
    nodeProgressStatesByJob: { p: late.nodes, q: other },
    queuedJobs: { p: { nodes: {} }, q: { nodes: { "2": true } } },
    _executingNodeProgress: { prompt_id: "p", value: 36 },
    promptError: "preserve",
  };
  Object.defineProperty(store, "activeJobId", { get: () => state.activeJobId });
  Object.assign(store, {
    $id: "execution", $state: state,
    $patch(update) { store.clears++; update(state); },
  });
  return { ...probe, state, other };
}

test("legacy idle recovery retires only the stale job and never signals an outcome", async () => {
  const { api, store, state, frames, requests, check, other } = legacyProbe();
  const result = check();
  assert.equal(requests.length, 1);
  requests[0].resolve(reply());
  await result;
  assert.equal(store.clears, 1);
  assert.equal(store.activeJobId, null);
  assert.equal(state._executingNodeProgress, null);
  assert.deepEqual(state.nodeProgressStates, {});
  assert.deepEqual(state.nodeProgressStatesByJob, { q: other });
  assert.deepEqual(state.queuedJobs, { q: { nodes: { "2": true } } });
  assert.equal(state.promptError, "preserve");
  assert.deepEqual(frames, []);
  assert.equal(api.dispatchCustomEvent("progress_state", late), true);
  api.dispatchCustomEvent("execution_start", job);
  assert.equal(api.dispatchCustomEvent("progress_state", late), false);
});

test("legacy idle recovery needs matching progress, a known store and empty queues", async () => {
  for (const modify of [
    (s, store) => { store.$id = "other"; },
    (s, store) => { store.$patch = null; },
    s => { s._executingNodeProgress = { prompt_id: "q" }; },
    s => { s.nodeProgressStates = { "2": { prompt_id: "q" } }; },
    s => { s.nodeProgressStatesByJob.p = { ...s.nodeProgressStates }; },
    s => { s.nodeProgressStatesByJob = null; },
    s => { delete s.queuedJobs.p; },
    s => { s.queuedJobs.p = null; },
    s => { s.nodeProgressStates = s.nodeProgressStatesByJob.p = { "1": job, "2": { prompt_id: "q" } }; },
    s => { delete s._executingNodeProgress; },
  ]) {
    const { api, state, store, requests, check } = legacyProbe();
    modify(state, store);
    const result = check();
    requests[0]?.resolve(reply());
    await result;
    assert.equal(store.clears, 0);
    assert.equal(api.dispatchCustomEvent("progress_state", late), false);
  }
  for (const race of ["start", "progress", "progress_state", "other job", "running", "pending"]) {
    const { api, state, store, requests, check } = legacyProbe();
    const result = check();
    if (race === "start") api.dispatchCustomEvent("execution_start", job);
    if (race === "progress" || race === "progress_state") api.dispatchCustomEvent(race, late);
    if (race === "other job") state._executingNodeProgress = { prompt_id: "q" };
    const queue = { ...empty };
    if (race === "running") queue.queue_running = [[0, "p"]];
    if (race === "pending") queue.queue_pending = [[0, "p"]];
    requests[0].resolve(reply(queue));
    await result;
    assert.equal(store.clears, 0, race);
    assert.equal(api.dispatchCustomEvent("progress_state", late), false);
  }
});

test("a native clear that left the job running cannot suppress further progress", async () => {
  const { api, store, requests, check } = idleProbe();
  store.clearActiveJobIfStale = () => {};
  const result = check();
  requests[0].resolve(reply());
  await result;
  assert.equal(api.dispatchCustomEvent("progress_state", late), false);
});
