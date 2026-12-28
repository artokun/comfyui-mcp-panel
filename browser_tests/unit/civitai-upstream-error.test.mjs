// Unit tests for upstream-error propagation (issue #190).
//
// When CivitAI answers non-2xx (e.g. 503 while model search is overloaded), CivitaiClient
// must THROW an Error that carries the upstream `status` — so the UI's catch can record a
// distinct error state and panel_civitai_results can report it instead of an
// indistinguishable empty grid (total:0).
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { CivitaiClient, CIVITAI_REQUEST_TIMEOUT_MS } from "../../web/js/cmcp-civitai.js";
import { CivitaiBridgeError } from "../../web/js/lib/civitai-bridge.js";
import { CivitaiDirectError } from "../../web/js/lib/civitai-direct.js";
import { answer, stubClient } from "./_civitai-stub.mjs";

const settle = () => new Promise((resolve) => setImmediate(resolve));

/** One read whose tries answer in turn (the last repeats). An Error is thrown. */
function reading(...steps) {
  const waits = []; // when each try after the first was made
  let calls = 0;
  const client = new CivitaiClient({ direct: async () => {
    const step = steps[Math.min(calls++, steps.length - 1)];
    if (step instanceof Error) throw step;
    return step;
  } });
  /** Runs it with a clock that jumps to the end of each pause. */
  const run = async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      let over = false;
      const work = client._public("models", {}).finally(() => { over = true; });
      work.catch(() => {});
      for (let ms = 0; !over && ms < 5000; ms += 50) {
        const before = calls;
        await settle();
        if (calls !== before) waits.push(ms);
        if (!over) mock.timers.tick(50);
      }
      return await work;
    } finally {
      mock.timers.reset();
    }
  };
  return { run, count: () => calls, waits };
}
const noAnswer = (detail) => new CivitaiDirectError("no_answer", detail);
const unavailable = answer(503, "", "Service Unavailable");

/** Stays open until it is stopped, as the private frame does. */
const neverAnswers = (_kind, _values, { signal }) => new Promise((_resolve, reject) => {
  const stop = () => reject(new CivitaiDirectError("stopped"));
  if (signal.aborted) stop();
  signal.addEventListener("abort", stop);
});

test("a read throws an error carrying the upstream status on 503", async () => {
  await assert.rejects(reading(unavailable).run(), (err) => {
    assert.equal(err.status, 503);
    assert.match(err.message, /503/);
    return true;
  });
});

test("a read returns the body on success", async () => {
  assert.deepEqual(await reading(answer(200, { items: [1, 2, 3] })).run(), { items: [1, 2, 3] });
});

// ---- #417: a hung request is stopped so _loadMore can recover ----------------
// A read that never settles would leave _loadMore short of its catch/finally and
// panel_civitai_results at {loading:true, total:0, error:null} indefinitely. The budget
// turns that hang into a thrown timeout that the existing catch surfaces.

test("#417: a read throws a timeout error when nothing ever settles", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let signal;
    const client = new CivitaiClient({ direct: (...args) => { signal = args[2].signal; return neverAnswers(...args); } });
    const pending = client._public("models", {});
    mock.timers.tick(CIVITAI_REQUEST_TIMEOUT_MS + 1);
    await assert.rejects(pending, /timed out after 15 seconds/i);
    assert.equal(signal.aborted, true);
  } finally {
    mock.timers.reset();
  }
});

test("#417: the pauses between the tries are inside the budget too", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let calls = 0;
    const client = new CivitaiClient({ direct: (...args) => (calls++ ? neverAnswers(...args) : Promise.resolve(unavailable)) });
    const pending = client._public("models", {});
    pending.catch(() => {});
    await settle();
    mock.timers.tick(400);
    await settle();
    assert.equal(calls, 2);
    mock.timers.tick(CIVITAI_REQUEST_TIMEOUT_MS - 399);
    // CivitAI did answer: its 503 is the news, not our clock.
    await assert.rejects(pending, (err) => err.status === 503 && !/timed out/.test(err.message));
  } finally {
    mock.timers.reset();
  }
});

// ---- repeats -----------------------------------------------------------------

test("a read is tried three times on 429, 503 or no answer, 0.35 s and 0.7 s apart", async () => {
  for (const step of [unavailable, answer(429), noAnswer("Failed to fetch")]) {
    const read = reading(step);
    await assert.rejects(read.run());
    assert.equal(read.count(), 3);
    assert.deepEqual(read.waits, [350, 1050]);
  }
});

test("an answer that will not change is asked for once", async () => {
  for (const step of [answer(400), answer(404), answer(500), new CivitaiDirectError("frame"), new CivitaiDirectError("too_large")]) {
    const read = reading(step);
    await assert.rejects(read.run());
    assert.equal(read.count(), 1);
  }
});

test("the panel's own failures say so, and carry their code", async () => {
  await assert.rejects(reading(new CivitaiDirectError("frame")).run(), (err) => {
    assert.equal(err.code, "frame");
    assert.match(err.message, /The panel could not start/);
    assert.doesNotMatch(err.message, /CivitAI said/);
    return true;
  });
});

// ---- #599: no answer ("Failed to fetch", no HTTP status) ---------------------
// A TypeError from fetch establishes exactly one thing: the browser obtained NO HTTP
// response. It does not identify which leg failed and it does NOT rule CivitAI out. So the
// thrown error must report the cause as UNDETERMINED and list candidates, never assert one,
// and carry the FULL trail of tries (kind:"transport", status:null).

test("#599: a read that got no answer once succeeds on the next try", async () => {
  const read = reading(noAnswer("Failed to fetch"), answer(200, { items: [1, 2, 3] }));
  assert.deepEqual(await read.run(), { items: [1, 2, 3] });
  assert.equal(read.count(), 2);
});

test("#599: a persistent failure throws a classified, undetermined transport error", async () => {
  await assert.rejects(reading(noAnswer("Failed to fetch")).run(), (err) => {
    assert.equal(err.kind, "transport");
    assert.equal(err.status, null); // no HTTP response ever existed
    assert.match(err.message, /Failed to fetch/);
    assert.match(err.message, /not a confirmed empty result/);
    assert.match(err.message, /could NOT be determined/);
    assert.match(err.message, /does not rule CivitAI out/);
    assert.match(err.message, /CivitAI failed without an answer/);
    assert.doesNotMatch(err.message, /not a CivitAI error/i);
    return true;
  });
});

// Never destroy evidence before it can be reported: the first try can carry the
// actionable error and a later one an unrelated one.
test("#599: a later try does not discard the first one's error", async () => {
  const read = reading(noAnswer("blocked by a browser extension"), noAnswer("NetworkError when attempting to fetch resource"));
  await assert.rejects(read.run(), (err) => {
    assert.match(err.message, /attempt 1 failed with: blocked by a browser extension/);
    assert.match(err.message, /the last attempt then failed with: NetworkError when attempting to fetch resource/);
    assert.equal(err.cause?.detail, "blocked by a browser extension");
    return true;
  });
});

test("#599: an upstream status on a later try still reports the first one's error", async () => {
  await assert.rejects(reading(noAnswer("blocked by a browser extension"), unavailable).run(), (err) => {
    assert.equal(err.status, 503); // the upstream status is still classified correctly
    assert.match(err.message, /503/);
    assert.match(err.message, /blocked by a browser extension/);
    assert.equal(err.cause?.detail, "blocked by a browser extension");
    return true;
  });
});

test("#599: an upstream status is not lost when the last try gets no answer", async () => {
  await assert.rejects(reading(unavailable, unavailable, noAnswer("Failed to fetch")).run(), (err) => err.status === 503);
});

test("#599: an unparseable body on a later try still reports the first one's error", async () => {
  await assert.rejects(reading(noAnswer("blocked by a browser extension"), answer(200, "<html>")).run(), (err) => {
    assert.match(err.message, /blocked by a browser extension/);
    assert.equal(err.cause?.detail, "blocked by a browser extension");
    // It was a 200, so there is no upstream error status to claim.
    assert.equal(err.status, undefined);
    // Its own identity survives too: augmented, not rebuilt.
    assert.ok(err instanceof SyntaxError);
    assert.ok(err.stack);
    return true;
  });
});

test("#599: an existing cause on a later error is never overwritten", async () => {
  const inner = new Error("the real underlying problem");
  const own = Object.assign(new CivitaiDirectError("too_large"), { cause: inner });
  await assert.rejects(reading(noAnswer("blocked by a browser extension"), own).run(), (err) => {
    assert.equal(err, own, "the original error object is thrown, not a copy");
    assert.equal(err.cause, inner, "a pre-existing cause is evidence too");
    assert.match(err.message, /blocked by a browser extension/);
    return true;
  });
});

// A failure without an earlier one must be left exactly as it was — no invented trail, no
// invented cause (guards the fix against overshooting).
test("#599: a plain upstream error with no prior attempt is unchanged", async () => {
  await assert.rejects(reading(unavailable).run(), (err) => {
    assert.equal(
      err.message,
      "CivitAI API 503: Service Unavailable — There was no detail in CivitAI's " +
        "response body. CivitAI failed this request on its own side rather than " +
        "rejecting it, so retrying shortly may succeed.",
    );
    assert.doesNotMatch(err.message, /attempt/i);
    assert.equal(err.cause, undefined);
    return true;
  });
});

test("#599: a timeout after a failed first try still reports that first error", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let calls = 0;
    const client = new CivitaiClient({ direct: (...args) =>
      (calls++ ? neverAnswers(...args) : Promise.reject(noAnswer("blocked by a browser extension"))) });
    const pending = client._public("models", {});
    pending.catch(() => {});
    await settle();
    mock.timers.tick(350);
    await settle();
    mock.timers.tick(CIVITAI_REQUEST_TIMEOUT_MS);
    await assert.rejects(pending, (err) => {
      assert.match(err.message, /timed out after \d+ seconds/i);
      assert.match(err.message, /blocked by a browser extension/);
      assert.equal(err.cause?.detail, "blocked by a browser extension");
      return true;
    });
  } finally {
    mock.timers.reset();
  }
});

// ---- private calls -----------------------------------------------------------

test("#599: a private call is asked once: a repeat could make a change twice", async () => {
  // comfyui-mcp repeats reads by itself.
  for (const run of [(c) => c.toggleReaction(1), (c) => c.createCollection("x"), (c) => c.setImageInCollection(1, 2, true), (c) => c.searchMedia("wan")]) {
    let calls = 0;
    const client = new CivitaiClient({ request: async () => { calls++; throw new CivitaiBridgeError("unreachable", true); } });
    await assert.rejects(run(client), (err) => err.code === "unreachable" && err.retryable === true && /comfyui-mcp/.test(err.message));
    assert.equal(calls, 1);
  }
});

test("without a bridge a private call says what it needs, and a public one works", async () => {
  const client = new CivitaiClient({ direct: async () => answer(200, { items: [], metadata: {} }) });
  await assert.rejects(client.searchMedia("wan"), { code: "not_connected" });
  assert.deepEqual((await client.fetchFeed()).items, []);
});

test("public reads go straight to CivitAI, and every internal call goes to comfyui-mcp", async () => {
  const trpc = { result: { data: { json: { items: [], id: 5 } } } };
  const { client, calls } = stubClient({ items: [], metadata: {}, ...trpc });
  await client.fetchModels({ type: "Checkpoint", query: "wan" });
  await client.fetchFeed({});
  await client.fetchModelImages(9);
  await client.fetchModelDetail(7);
  await client.searchCreators("a");
  assert.deepEqual(calls.map((c) => c.url && c.url.split("?")[0]), ["models", "images", "images", "models/7", "creators"]
    .map((path) => `https://civitai.red/api/v1/${path}`));
  calls.length = 0;
  await client.searchMedia("wan");
  await client.fetchFavorites();
  await client.getGenerationData(1);
  await client.getUserCollections();
  await client.fetchTopCreators();
  await client.toggleReaction(1);
  await client.setImageInCollection(1, 2, true);
  await client.createCollection("x");
  assert.deepEqual(calls.map((c) => c.call), ["semanticImageSearch.search", "image.getInfinite", "image.getGenerationData",
    "collection.getAllUser", "leaderboard.getLeaderboard", "reaction.toggle", "collection.saveItem", "collection.upsert"]);
  for (const c of calls) assert.ok(c.op === "api" && c.input.json && !c.url, JSON.stringify(c));
});
