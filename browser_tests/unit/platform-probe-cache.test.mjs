import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { confirmedInputPathPlatform } from "../../web/js/lib/input-asset.js";

const source = readFileSync(new URL("../../web/js/comfyui-mcp-panel.js", import.meta.url), "utf8");
const marker = "let serverInputPathsAreWindows = null;";
const start = source.indexOf(marker);
assert.notEqual(start, -1);
const end = source.indexOf("\n/**", start);
assert.notEqual(end, -1);
const createProbe = new Function(
  "api", "confirmedInputPathPlatform", "GET_ERRORS_STEP_CAP_MS",
  source.slice(start, end) + "\nreturn inputAssetServerUsesWindowsPaths;",
);

test("#2221: failed or malformed /system_stats never pins an unknown host to POSIX", async () => {
  let calls = 0;
  const replies = [
    { ok: false, json: () => assert.fail("must not read non-success body") },
    { ok: true, json: async () => ({ error: "gateway" }) },
    { ok: true, json: async () => ({ devices: [] }) },
    { ok: true, json: async () => ({ system: { os: "win32" } }) },
  ];
  const probe = createProbe({ fetchApi: async () => replies[calls++] }, confirmedInputPathPlatform, 50);
  assert.equal(await probe(), false);
  assert.equal(await probe(), false);
  assert.equal(await probe(), false);
  assert.equal(await probe(), true);
  assert.equal(await probe(), true);
  assert.equal(calls, 4, "only a confirmed platform should be cached");
});

test("#2221: a valid POSIX response is still cached", async () => {
  let calls = 0;
  const probe = createProbe({ fetchApi: async () => {
    calls++;
    return { ok: true, json: async () => ({ system: { os: "linux" } }) };
  } }, confirmedInputPathPlatform, 50);
  assert.equal(await probe(), false);
  assert.equal(await probe(), false);
  assert.equal(calls, 1);
});


test("#2221: a late invalid reply cannot erase a concurrently confirmed platform", async () => {
  let calls = 0;
  let release;
  const late = new Promise(resolve => { release = resolve; });
  const probe = createProbe({ fetchApi: async () => {
    calls++;
    if (calls === 1) return late;
    return { ok: true, json: async () => ({ system: { os: "win32" } }) };
  } }, confirmedInputPathPlatform, 50);
  const first = probe();
  assert.equal(await probe(), true);
  release({ ok: true, json: async () => ({ error: "gateway" }) });
  assert.equal(await first, true);
  assert.equal(await probe(), true);
  assert.equal(calls, 2);
});
