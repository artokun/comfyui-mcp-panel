// Unit tests for the CivitAI creator filter plumbing (cmcp-civitai.js):
// semantic-search username threading, the /v1/models query×username API quirk, leaderboard
// parsing, /v1/creators search shaping, and username threading into every
// query the explorer makes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CivitaiClient, DEFAULT_FILTERS, filtersDirty, parseCreatorQuery } from "../../web/js/cmcp-civitai.js";

/** Client whose proxy calls are captured. `payload` may be a single response
 *  (every call resolves it) or an array consumed one per call (last repeats). */
const stub = (payload) => {
  const calls = [];
  const pages = Array.isArray(payload) ? [...payload] : null;
  const client = new CivitaiClient({
    fetchApi: async (_path, opts) => {
      calls.push(JSON.parse(opts.body));
      const body = pages ? (pages.length > 1 ? pages.shift() : pages[0]) : payload;
      return { ok: true, json: async () => body };
    },
    apiURL: (p) => p,
  });
  return { client, calls };
};

/** A minimal /v1/models item whose cover survives _modelFromJson at PG. */
const modelItem = (name) => ({
  id: 1, name, type: "LORA",
  modelVersions: [{ baseModel: "SDXL 1.0", images: [{ url: "u1", nsfwLevel: 1 }], files: [] }],
});

test("filters: username participates in defaults + dirtiness", () => {
  assert.equal(DEFAULT_FILTERS.username, null);
  assert.equal(filtersDirty({ ...DEFAULT_FILTERS }), false);
  assert.equal(filtersDirty({ ...DEFAULT_FILTERS, username: "someone" }), true);
});

test("fetchFeed threads username into /v1/images", async () => {
  const { client, calls } = stub({ items: [], metadata: {} });
  await client.fetchFeed({ username: "artist" });
  const url = new URL(calls[0].url);
  assert.equal(url.pathname, "/api/v1/images");
  assert.equal(url.searchParams.get("username"), "artist");
  calls.length = 0;
  await client.fetchFeed({});
  assert.equal(new URL(calls[0].url).searchParams.has("username"), false);
});

test("searchMedia threads username into the semantic search usernames filter", async () => {
  const { client, calls } = stub({ result: { data: { json: { items: [], nextCursor: null } } } });
  await client.searchMedia("cat", { username: 'we"ird\\name' });
  const url = new URL(calls[0].url);
  assert.equal(url.pathname, "/api/trpc/semanticImageSearch.search");
  const input = JSON.parse(url.searchParams.get("input")).json;
  // Sent as a JSON value, not spliced into a filter string — no escaping to get wrong.
  assert.deepEqual(input.usernames, ['we"ird\\name']);
  assert.equal(input.query, "cat");
  calls.length = 0;
  await client.searchMedia("cat", {});
  assert.equal("usernames" in JSON.parse(new URL(calls[0].url).searchParams.get("input")).json, false);
});

test("searchMedia maps type/levels/cursor and returns the server cursor", async () => {
  const { client, calls } = stub({
    result: { data: { json: { items: [{ id: 7, url: "c8f0b4d6-056b-4115-9698-2964d2c54b89", type: "video", nsfwLevel: 1, user: { username: "u" } }], nextCursor: 104 } } },
  });
  const page = await client.searchMedia("dance", { type: "video", levels: [1, 2], cursor: 3 });
  const spec = calls[0];
  assert.equal(spec.method, "GET");
  assert.equal(spec.auth, true, "signed-in browsing level must apply");
  const input = JSON.parse(new URL(spec.url).searchParams.get("input")).json;
  assert.deepEqual(input.types, ["video"]);
  assert.equal(input.browsingLevel, 3);
  assert.equal(input.cursor, 3);
  assert.equal(page.nextCursor, 104);
  assert.equal(page.items[0].id, 7);
  assert.equal(page.items[0].author, "u");
  assert.equal(page.items[0].uuid, "c8f0b4d6-056b-4115-9698-2964d2c54b89");
});

test("_uuid finds the uuid segment of a CDN url without a hard-coded account path", () => {
  const { client } = stub({});
  const id = "c8f0b4d6-056b-4115-9698-2964d2c54b89";
  assert.equal(client._uuid(`https://image.civitai.com/someAccount/${id}/width=450/x.jpeg`), id);
  assert.equal(client._uuid(id), id);
  // non-uuid layout: segment before the file name, as before
  assert.equal(client._uuid("https://cdn/a/b/name.jpeg"), "b");
});

test("fetchModels QUIRK: query+username sends only username, filters keyword client-side", async () => {
  const { client, calls } = stub({ items: [modelItem("Anime Style"), modelItem("Realism Pack")], metadata: {} });
  const page = await client.fetchModels({ type: "LORA", query: "anime", username: "artist" });
  const url = new URL(calls[0].url);
  // both together return an empty page server-side — query must NOT be sent
  assert.equal(url.searchParams.has("query"), false);
  assert.equal(url.searchParams.get("username"), "artist");
  assert.deepEqual(page.models.map((m) => m.name), ["Anime Style"]);
  assert.equal(calls.length, 1); // matched on page one — no chase
});

test("fetchModels chases continuable empty pages on every path", async () => {
  const empty = { items: [], metadata: { nextCursor: "c2" } };
  {
    const { client, calls } = stub([empty, { items: [modelItem("Found")], metadata: {} }]);
    const page = await client.fetchModels({ type: "LORA" });
    assert.equal(calls.length, 2);
    assert.equal(new URL(calls[1].url).searchParams.get("cursor"), "c2");
    assert.deepEqual(page.models.map((m) => m.name), ["Found"]);
  }
  {
    const { client, calls } = stub([empty, { items: [modelItem("Anime Style")], metadata: {} }]);
    const page = await client.fetchModels({ type: "LORA", query: "anime" });
    assert.equal(calls.length, 2);
    assert.equal(new URL(calls[0].url).searchParams.get("query"), "anime");
    assert.deepEqual(page.models.map((m) => m.name), ["Anime Style"]);
  }
  {
    const { client, calls } = stub([empty, { items: [modelItem("Found")], metadata: {} }]);
    const page = await client.fetchModels({ type: "LORA", username: "artist" });
    assert.equal(calls.length, 2);
    assert.deepEqual(page.models.map((m) => m.name), ["Found"]);
  }
});

test("fetchModels keyword×creator chases past client-side-emptied pages", async () => {
  const { client, calls } = stub([
    { items: [modelItem("Realism Pack")], metadata: { nextCursor: "c2" } }, // filtered to zero
    { items: [modelItem("Anime Style")], metadata: { nextCursor: "c3" } },  // match — stop
  ]);
  const page = await client.fetchModels({ type: "LORA", query: "anime", username: "artist" });
  assert.equal(calls.length, 2);
  assert.equal(new URL(calls[1].url).searchParams.get("cursor"), "c2"); // hop used the page-1 cursor
  assert.deepEqual(page.models.map((m) => m.name), ["Anime Style"]);
  assert.equal(page.nextCursor, "c3"); // resumes AFTER the matched page
});

test("fetchModels empty-page chase is capped (initial + 4 hops)", async () => {
  const { client, calls } = stub({
    items: [],
    metadata: { nextCursor: "again" },
  });
  const page = await client.fetchModels({ type: "LORA", query: "anime" });
  assert.equal(calls.length, 5);
  assert.deepEqual(page.models, []);
  assert.equal(page.nextCursor, "again"); // caller can keep going explicitly
});

// #515: /v1/models returns nsfw:true entries even with nsfw=false — SFW
// browsing masks must drop them client-side, not just filter their covers.
test("fetchModels SFW mask [1,2] drops model-level nsfw:true, keeps clean models", async () => {
  const nsfwItem = { ...modelItem("Adult Pack"), id: 1932929, nsfw: true };
  const sfwItem = modelItem("Camera Motion");
  const { client } = stub({ items: [nsfwItem, sfwItem], metadata: {} });
  const page = await client.fetchModels({ type: "LORA", levels: [1, 2] });
  assert.deepEqual(page.models.map((m) => m.name), ["Camera Motion"]);

  // an adult-inclusive mask must NOT apply the model-level rejection
  const { client: adult } = stub({ items: [{ ...nsfwItem, modelVersions: [{ baseModel: "Wan Video", images: [{ url: "u9", nsfwLevel: 8 }], files: [] }] }], metadata: {} });
  const grown = await adult.fetchModels({ type: "LORA", levels: [1, 2, 8] });
  assert.deepEqual(grown.models.map((m) => m.name), ["Adult Pack"]);
});

test("fetchTopCreators parses the leaderboard tRPC shape", async () => {
  const entry = (username, position, extra = {}) => ({
    position, score: position * 100,
    user: { username, ...extra },
    metrics: [
      { type: "downloadCount", value: 12345 },
      { type: "thumbsUpCount", value: 678 },
    ],
  });
  const { client } = stub({
    result: { data: { json: [
      entry("alpha", 1),
      entry("gone", 2, { deletedAt: "2026-01-01" }), // dropped
      { position: 3, user: {} },                      // no username — dropped
      entry("beta", 4),
    ] } },
  });
  const top = await client.fetchTopCreators({ limit: 25 });
  assert.deepEqual(top.map((c) => c.username), ["alpha", "beta"]);
  assert.equal(top[0].position, 1);
  assert.equal(top[0].downloads, 12345);
  assert.equal(top[0].thumbsUp, 678);
});

test("fetchTopCreators degrades to [] on an unexpected payload", async () => {
  const { client } = stub({ result: { data: { json: { error: "nope" } } } });
  assert.deepEqual(await client.fetchTopCreators(), []);
});

test("searchCreators shapes /v1/creators and short-circuits empty queries", async () => {
  const { client, calls } = stub({ items: [
    { username: "alpha", modelCount: 3 },
    { username: "", modelCount: 1 }, // dropped
    { username: "beta" },
  ] });
  const out = await client.searchCreators("  alp  ");
  const url = new URL(calls[0].url);
  assert.equal(url.pathname, "/api/v1/creators");
  assert.equal(url.searchParams.get("query"), "alp");
  assert.deepEqual(out, [
    { username: "alpha", modelCount: 3 },
    { username: "beta", modelCount: 0 },
  ]);
  calls.length = 0;
  assert.deepEqual(await client.searchCreators("   "), []);
  assert.equal(calls.length, 0); // no network call for a blank query
});

// ── parseCreatorQuery: GitHub-style "@creator terms" search qualifiers ──────
test("parseCreatorQuery: @name + terms split into creator and ranked query", () => {
  assert.deepEqual(parseCreatorQuery("@ba0zi cyberpunk city rain"), {
    creator: "ba0zi",
    query: "cyberpunk city rain",
  });
});

test("parseCreatorQuery: @token position doesn't matter", () => {
  assert.deepEqual(parseCreatorQuery("cyberpunk @ba0zi rain"), {
    creator: "ba0zi",
    query: "cyberpunk rain",
  });
});

test("parseCreatorQuery: no qualifier → plain query, null creator", () => {
  assert.deepEqual(parseCreatorQuery("cyberpunk city"), { creator: null, query: "cyberpunk city" });
});

test("parseCreatorQuery: bare '@' is a plain term, not an empty creator", () => {
  assert.deepEqual(parseCreatorQuery("@ rain"), { creator: null, query: "@ rain" });
});

test("parseCreatorQuery: only the FIRST @token is the creator; later ones stay terms", () => {
  assert.deepEqual(parseCreatorQuery("@first @second rain"), {
    creator: "first",
    query: "@second rain",
  });
});

test("parseCreatorQuery: empty/whitespace input", () => {
  assert.deepEqual(parseCreatorQuery("   "), { creator: null, query: "" });
  assert.deepEqual(parseCreatorQuery(""), { creator: null, query: "" });
});

test("search and generation data request the server-held session when available (#2377)", async () => {
  const { client, calls } = stub([
    { result: { data: { json: { items: [] } } } },
    { result: { data: { json: { meta: { steps: 28 }, resources: [{}] } } } },
  ]);
  await client.searchMedia("cat");
  const result = await client.getGenerationData(55);
  assert.equal(result.meta.steps, 28);
  assert.equal(result.resourceCount, 1);
  assert.deepEqual(calls.map((c) => [new URL(c.url).pathname, c.auth, c.method]), [
    ["/api/trpc/semanticImageSearch.search", true, "GET"],
    ["/api/trpc/image.getGenerationData", true, "GET"],
  ]);
});
