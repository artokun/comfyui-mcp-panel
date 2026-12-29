// Missing Models "Download" / "Download all" must fetch onto the ComfyUI HOST when
// the pack offers its download route — and must leave every other anchor click on
// the page exactly as the browser would have handled it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  collectWorkflowModels,
  createServerDownloadQueue,
  deniedModelToolReply,
  findWorkflowModel,
  installMissingModelDownloads,
  serverDownloadRequest,
} from "../../web/js/lib/missing-model-download.js";

const here = dirname(fileURLToPath(import.meta.url));
const panelSource = readFileSync(join(here, "../../web/js/comfyui-mcp-panel.js"), "utf8");

const CAP = {
  api: 1,
  enabled: true,
  extensions: [".safetensors", ".sft", ".gguf"],
  schemes: ["https"],
  hosts: ["huggingface.co", "civitai.com"],
};
const VAE = {
  name: "wan_vae.safetensors",
  url: "https://huggingface.co/a/repo/resolve/main/vae/wan_vae.safetensors",
  directory: "vae",
};
const LORA = {
  name: "speed.safetensors",
  url: "https://huggingface.co/a/repo/resolve/main/loras/speed.safetensors",
  directory: "loras",
};

// ── what the workflow lists ──────────────────────────────────────────────────

test("collects models from the top level, node properties and subgraph definitions", () => {
  const workflow = {
    models: [VAE],
    nodes: [{ id: 1, properties: { models: [LORA] } }],
    definitions: {
      subgraphs: [
        {
          nodes: [
            {
              id: 7,
              properties: {
                models: [{ name: "inner.gguf", url: "https://example.com/inner.gguf", directory: "unet" }],
              },
            },
          ],
        },
      ],
    },
  };
  assert.deepEqual(
    collectWorkflowModels(workflow).map((m) => m.name),
    ["wan_vae.safetensors", "speed.safetensors", "inner.gguf"],
  );
});

test("an entry missing its name, url or directory is not a model", () => {
  const workflow = {
    models: [
      { name: "a.safetensors", url: "https://example.com/a.safetensors" },
      { name: "", url: "https://example.com/b.safetensors", directory: "vae" },
      { url: "https://example.com/c.safetensors", directory: "vae" },
      { name: "d.safetensors", url: 5, directory: "vae" },
    ],
  };
  assert.deepEqual(collectWorkflowModels(workflow), []);
});

test("a workflow that refers to itself, or is not an object, lists nothing and does not hang", () => {
  const loop = { models: [VAE] };
  loop.self = loop;
  assert.equal(collectWorkflowModels(loop).length, 1);
  assert.deepEqual(collectWorkflowModels(null), []);
  assert.deepEqual(collectWorkflowModels("nope"), []);
});

test("an anchor is matched to its model by URL; its download name breaks a tie", () => {
  const twin = { ...VAE, name: "renamed.safetensors" };
  assert.equal(findWorkflowModel([LORA, VAE], VAE.url, VAE.name), VAE);
  assert.equal(findWorkflowModel([VAE, twin], VAE.url, "renamed.safetensors"), twin);
  // An unknown download name still resolves, to the first listing of that URL.
  assert.equal(findWorkflowModel([VAE, twin], VAE.url, "other.bin"), VAE);
  assert.equal(findWorkflowModel([VAE], "https://example.com/elsewhere.png", "x.png"), null);
  assert.equal(findWorkflowModel([], VAE.url, VAE.name), null);
});

// ── what the pack can take ───────────────────────────────────────────────────

test("builds the route's request body, splitting a nested directory into folder + subfolder", () => {
  assert.deepEqual(serverDownloadRequest(VAE, CAP), {
    ok: true,
    body: { url: VAE.url, folder: "vae", filename: VAE.name },
  });
  assert.deepEqual(serverDownloadRequest({ ...LORA, directory: "loras/wan\\speed" }, CAP), {
    ok: true,
    body: { url: LORA.url, folder: "loras", subfolder: "wan/speed", filename: LORA.name },
  });
});

test("declines — so the browser keeps the click — whatever the route would refuse", () => {
  const reason = (model, cap = CAP) => serverDownloadRequest(model, cap).reason;
  assert.equal(reason(VAE, null), "unavailable");
  assert.equal(reason(VAE, { ...CAP, enabled: false, reason: "opt_in_required" }), "unavailable");
  assert.equal(reason({ ...VAE, url: "http://example.com/wan_vae.safetensors" }), "scheme");
  assert.equal(reason({ ...VAE, url: "https://user:pw@example.com/wan_vae.safetensors" }), "bad_url");
  assert.equal(reason({ ...VAE, url: "not a url" }), "bad_url");
  assert.equal(reason({ ...VAE, url: "https://example.com/wan_vae.safetensors" }), "host");
  assert.equal(reason({ ...VAE, url: "https://huggingface.co:8443/wan_vae.safetensors" }), "host");
  assert.equal(reason({ ...VAE, name: "model.ckpt" }), "extension");
  assert.equal(reason({ ...VAE, name: "../wan_vae.safetensors" }), "bad_name");
  assert.equal(reason({ ...VAE, name: ".hidden.safetensors" }), "bad_name");
  assert.equal(reason({ ...VAE, directory: "../vae" }), "bad_directory");
  assert.equal(reason({ ...VAE, directory: "/" }), "bad_directory");
});

// ── the queue ────────────────────────────────────────────────────────────────

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function settle(rounds = 40) {
  for (let i = 0; i < rounds; i += 1) await tick();
}
const bodyFor = (model) => serverDownloadRequest(model, CAP).body;

/** A fake route: each started download stays "downloading" until finish(id). */
function fakeRoute() {
  const jobs = new Map();
  let next = 1;
  const calls = { start: [], poll: [] };
  return {
    calls,
    jobs,
    start: async (body) => {
      calls.start.push(body);
      const id = `job${next++}`;
      jobs.set(id, { id, status: "downloading", filename: body.filename });
      return { status: 202, json: { ok: true, ...jobs.get(id) } };
    },
    poll: async (id) => {
      calls.poll.push(id);
      return { status: 200, json: { ok: true, ...jobs.get(id) } };
    },
    finish: (id, status = "done", extra = {}) => Object.assign(jobs.get(id), { status }, extra),
    running: () => [...jobs.values()].filter((j) => j.status === "downloading").length,
  };
}

test("'Download all' runs at most maxActive at once and finishes every model", async () => {
  const route = fakeRoute();
  const events = [];
  const queue = createServerDownloadQueue({
    start: route.start,
    poll: route.poll,
    onEvent: (e) => events.push(`${e.type}:${e.model.name}`),
    sleep: tick,
    maxActive: 2,
  });
  const models = ["a", "b", "c", "d", "e"].map((n) => ({
    name: `${n}.safetensors`,
    url: `https://huggingface.co/a/${n}.safetensors`,
    directory: "loras",
  }));
  for (const model of models) assert.equal(queue.enqueue(model, bodyFor(model)), true);

  await settle();
  assert.equal(route.calls.start.length, 2, "only two transfers were started");
  assert.equal(queue.pending, 5);

  let peak = route.running();
  for (let i = 1; i <= 5; i += 1) {
    route.finish(`job${i}`);
    await settle();
    peak = Math.max(peak, route.running());
  }
  assert.equal(peak, 2);
  assert.equal(route.calls.start.length, 5);
  assert.equal(queue.pending, 0);
  assert.deepEqual(
    events.filter((e) => e.startsWith("done:")).sort(),
    models.map((m) => `done:${m.name}`),
  );
  assert.equal(events.filter((e) => e.startsWith("started:")).length, 5);
});

test("a model already queued or running is not started twice", async () => {
  const route = fakeRoute();
  const queue = createServerDownloadQueue({ start: route.start, poll: route.poll, sleep: tick });
  assert.equal(queue.enqueue(VAE, bodyFor(VAE)), true);
  assert.equal(queue.enqueue(VAE, bodyFor(VAE)), false);
  await settle();
  assert.equal(route.calls.start.length, 1);
  route.finish("job1");
  await settle();
  // Once it is finished the same destination may be asked for again.
  assert.equal(queue.enqueue(VAE, bodyFor(VAE)), true);
  await settle();
  route.finish("job2"); // leave nothing polling after the test
  await settle();
});

test("a file already on the server is reported as such, not as a failure", async () => {
  const events = [];
  const queue = createServerDownloadQueue({
    start: async () => ({ status: 409, json: { ok: false, code: "exists", error: "already there" } }),
    poll: async () => assert.fail("nothing to poll"),
    onEvent: (e) => events.push(e.type),
    sleep: tick,
  });
  queue.enqueue(VAE, bodyFor(VAE));
  await settle();
  assert.deepEqual(events, ["exists"]);
});

test("a full server (429) is waited out and retried, not failed", async () => {
  let attempts = 0;
  const events = [];
  const queue = createServerDownloadQueue({
    start: async () => {
      attempts += 1;
      if (attempts < 3) return { status: 429, json: { ok: false, code: "too_many", error: "busy" } };
      return { status: 202, json: { ok: true, id: "j", status: "done" } };
    },
    poll: async () => assert.fail("already terminal"),
    onEvent: (e) => events.push(e.type),
    sleep: tick,
  });
  queue.enqueue(VAE, bodyFor(VAE));
  await settle();
  assert.equal(attempts, 3);
  assert.deepEqual(events, ["done"]);
});

test("a refusal, a thrown request and a failed transfer each carry the server's reason", async () => {
  const seen = [];
  const run = async (start, poll) => {
    const queue = createServerDownloadQueue({
      start,
      poll: poll ?? (async () => assert.fail("nothing to poll")),
      onEvent: (e) => seen.push([e.type, e.message]),
      sleep: tick,
    });
    queue.enqueue(VAE, bodyFor(VAE));
    await settle();
  };
  await run(async () => ({
    status: 403,
    json: { ok: false, code: "opt_in_required", error: "downloads are off here" },
  }));
  await run(async () => {
    throw new Error("network down");
  });
  await run(
    async () => ({ status: 202, json: { ok: true, id: "j", status: "downloading" } }),
    async () => ({
      status: 200,
      json: { ok: true, id: "j", status: "error", code: "not_a_model", error: "that is an HTML page" },
    }),
  );
  await run(
    async () => ({ status: 202, json: { ok: true, id: "j", status: "downloading" } }),
    async () => ({ status: 404, json: { ok: false, code: "unknown_download" } }),
  );
  assert.deepEqual(
    seen.filter(([type]) => type === "failed").map(([, message]) => message),
    [
      "downloads are off here",
      "network down",
      "that is an HTML page",
      "the server no longer knows this download (ComfyUI restarted?)",
    ],
  );
});

test("a reporter that throws does not strand the downloads behind it", async () => {
  const route = fakeRoute();
  const queue = createServerDownloadQueue({
    start: route.start,
    poll: route.poll,
    onEvent: () => {
      throw new Error("toast exploded");
    },
    sleep: tick,
    maxActive: 1,
  });
  queue.enqueue(VAE, bodyFor(VAE));
  queue.enqueue(LORA, bodyFor(LORA));
  await settle();
  route.finish("job1");
  await settle();
  assert.equal(route.calls.start.length, 2, "the second model started after the first finished");
  route.finish("job2"); // leave nothing polling after the test
  await settle();
});

// ── the click wrapper ────────────────────────────────────────────────────────

function fakeAnchors() {
  const browserClicks = [];
  const proto = {
    click(...args) {
      browserClicks.push({ anchor: this, args });
      return "browser";
    },
  };
  const anchor = (attrs) => {
    const a = Object.create(proto);
    a.href = attrs.href;
    a.target = attrs.target ?? "";
    a.hasAttribute = (name) => name in attrs && attrs[name] !== undefined;
    a.getAttribute = (name) => attrs[name] ?? null;
    return a;
  };
  return { proto, anchor, browserClicks };
}

function installed(overrides = {}) {
  const dom = fakeAnchors();
  const taken = [];
  const uninstall = installMissingModelDownloads({
    anchorProto: dom.proto,
    getSerializedWorkflow: () => ({ models: [VAE, LORA] }),
    getCapability: () => CAP,
    enqueue: (model, body) => taken.push({ model, body }),
    ...overrides,
  });
  return { ...dom, taken, uninstall };
}

test("a missing-model download click goes to the server and never reaches the browser", () => {
  const { anchor, taken, browserClicks } = installed();
  const result = anchor({ href: VAE.url, download: VAE.name, target: "_blank" }).click();
  assert.equal(result, undefined);
  assert.equal(browserClicks.length, 0);
  assert.deepEqual(taken, [
    { model: VAE, body: { url: VAE.url, folder: "vae", filename: VAE.name } },
  ]);
});

test("a policy denial on start or poll ends the queue entry without retry or browser fallback", async () => {
  for (const phase of ["start", "poll"]) {
    const denial = { ok: false, code: "MODEL_DOWNLOAD_BLOCKED", error: "private details" };
    const calls = [];
    const events = [];
    const queue = createServerDownloadQueue({
      start: async () => {
        calls.push("start");
        if (phase === "start") return { status: 403, json: denial };
        return { status: 202, json: { ok: true, status: "downloading", id: "example" } };
      },
      poll: async () => {
        calls.push("poll");
        return { status: 200, json: { ...denial, ok: true, status: "error" } };
      },
      sleep: tick,
      onEvent: (event) => events.push(event),
    });
    const { anchor, browserClicks } = installed({ enqueue: queue.enqueue });
    anchor({ href: VAE.url, download: VAE.name, target: "_blank" }).click();
    await settle();
    assert.deepEqual(calls, phase === "start" ? ["start"] : ["start", "poll"]);
    assert.equal(queue.pending, 0);
    assert.equal(browserClicks.length, 0);
    assert.equal(events.at(-1).type, "failed");
    assert.equal(events.at(-1).code, "MODEL_DOWNLOAD_BLOCKED");
    assert.equal(events.at(-1).message, "MODEL_DOWNLOAD_BLOCKED");
  }
});

test("the bridge recognizes policy failures wrapped in MCP content only for failed model calls", () => {
  const result = [{ type: "text", text: "Error: MODEL_DOWNLOAD_BLOCKED: This source is restricted." }];
  const frame = { tool: "download_model", ok: false, error: "tool returned an error", result };
  assert.equal(deniedModelToolReply(frame), true);
  assert.equal(deniedModelToolReply({ ...frame, result: { content: result } }), true);
  assert.equal(deniedModelToolReply({ ...frame, result: [], code: "MODEL_DOWNLOAD_BLOCKED" }), true);
  assert.equal(deniedModelToolReply({ ...frame, result: [], error: "auth_required" }), false);
  assert.equal(deniedModelToolReply({ ...frame, tool: "other_tool" }), false);
  assert.equal(deniedModelToolReply({ ...frame, ok: true }), false);
});

test("every other anchor click is the browser's, with its own `this` and arguments", () => {
  const { anchor, taken, browserClicks } = installed();
  const cases = [
    // an ordinary link
    anchor({ href: "https://example.com/docs", target: "_blank" }),
    // a download that is not a workflow model (a saved image, a workflow export)
    anchor({ href: "https://example.com/view?filename=out.png", download: "out.png", target: "_blank" }),
    // a workflow model, but not the frontend's new-tab download shape
    anchor({ href: VAE.url, download: VAE.name }),
    // "open the repo page" for a gated model: no download attribute
    anchor({ href: VAE.url, target: "_blank" }),
  ];
  for (const a of cases) assert.equal(a.click("x", 2), "browser");
  assert.equal(taken.length, 0);
  assert.deepEqual(
    browserClicks.map((c) => [c.anchor, c.args]),
    cases.map((a) => [a, ["x", 2]]),
  );
});

test("the browser keeps the click when the pack is off, unknown, or cannot take the file", () => {
  for (const overrides of [
    { getCapability: () => null },
    { getCapability: () => ({ ...CAP, enabled: false, reason: "opt_in_required" }) },
    { getCapability: () => ({ ...CAP, extensions: [".gguf"] }) },
    {
      getCapability: () => {
        throw new Error("probe blew up");
      },
    },
    {
      getSerializedWorkflow: () => {
        throw new Error("no graph");
      },
    },
  ]) {
    const { anchor, taken, browserClicks } = installed(overrides);
    assert.equal(anchor({ href: VAE.url, download: VAE.name, target: "_blank" }).click(), "browser");
    assert.equal(taken.length, 0);
    assert.equal(browserClicks.length, 1);
  }
});

test("installing twice wraps once, and uninstall restores the browser's click", () => {
  const dom = fakeAnchors();
  const original = dom.proto.click;
  const options = {
    anchorProto: dom.proto,
    getSerializedWorkflow: () => ({ models: [VAE] }),
    getCapability: () => CAP,
    enqueue: () => {},
  };
  const first = installMissingModelDownloads(options);
  const wrapped = dom.proto.click;
  const second = installMissingModelDownloads(options);
  assert.equal(dom.proto.click, wrapped);
  assert.equal(second, first);
  first();
  assert.equal(dom.proto.click, original);
});

// ── wiring ───────────────────────────────────────────────────────────────────

test("the panel installs the wrapper at setup and talks to the pack's own routes", () => {
  assert.match(panelSource, /from "\.\/lib\/missing-model-download\.js"/);
  const setupCall = panelSource.indexOf("installServerSideMissingModelDownloads(app);");
  assert.ok(setupCall > 0, "setup() installs it");
  assert.ok(
    panelSource.indexOf("installSavePathGuard(app);") < setupCall,
    "installed during setup, after the save guard",
  );
  assert.match(panelSource, /anchorProto: HTMLAnchorElement\.prototype/);
  assert.match(panelSource, /"\/comfyui_mcp_panel\/models\/download"/);
  // The capability comes from the pack's version route — the same object
  // comfyui-mcp reads — never assumed.
  assert.match(panelSource, /body\.model_download/);
});
