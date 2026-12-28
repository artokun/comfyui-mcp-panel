// The servers in the Ollama part of the model picker: how addresses are compared and named,
// and what this browser remembers.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { createModelServerStore, MODEL_SERVERS_KEY, orderModels, paramsText, serverKey, serverName, sizeText } from "../../web/js/lib/model-servers.js";

const PANEL = readFileSync(new URL("../../web/js/comfyui-mcp-panel.js", import.meta.url), "utf8");

function browser() {
  const kept = new Map();
  return { kept, storage: () => ({ getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v) }) };
}

test("one server has one key, however its address is written", () => {
  for (const same of ["http://gpu-box:11434", "http://gpu-box:11434/", "http://GPU-box:11434/v1", " http://gpu-box:11434/v1/ "]) {
    assert.equal(serverKey(same), "http://gpu-box:11434");
  }
  for (const here of ["", undefined, "http://127.0.0.1:11434", "http://localhost:11434/", "http://[::1]:11434/v1"]) assert.equal(serverKey(here), "");
  assert.notEqual(serverKey("http://127.0.0.1:8080"), "");
  assert.notEqual(serverKey("https://gpu-box:11434"), serverKey("http://gpu-box:11434"));
});

test("a server is called by its host, with the port when it isn't Ollama's", () => {
  assert.equal(serverName("http://gpu-box:11434"), "gpu-box");
  assert.equal(serverName("http://gpu-box:11434", true), "gpu-box:11434");
  assert.equal(serverName("http://gpu-box:8080/v1"), "gpu-box:8080");
  assert.equal(serverName("https://example.com/ollama"), "example.com/ollama");
  assert.equal(serverName("not an address"), "not an address");
});

test("sizes are short", () => {
  assert.deepEqual([4_700_000_000, 90_200_000_000, 491_000_000, 2_000_000_000, 0, undefined].map(sizeText), ["4.7 GB", "90.2 GB", "491 MB", "2 GB", "", ""]);
  assert.deepEqual(["7.2B", "107.8B", "630.17M", undefined].map(paramsText), ["7.2B", "108B", "630M", ""]);
});

test("pinned models come first, models without tools last", () => {
  const models = [{ id: "a", tools: false }, { id: "b" }, { id: "c", tools: true }, { id: "d" }];
  assert.deepEqual(orderModels(models, ["d"]).map((m) => m.id), ["d", "b", "c", "a"]);
});

test("servers are remembered once each, and can be removed", () => {
  const { kept, storage } = browser();
  const store = createModelServerStore(storage);
  store.add({ address: "http://a:11434", api: "ollama" });
  store.add({ address: "http://b:11434", api: "ollama" });
  store.add({ address: "http://a:11434/v1", api: "openai" });
  store.add({ address: "", api: "ollama" });
  assert.deepEqual(createModelServerStore(storage).list(), [{ address: "http://a:11434/v1", api: "openai" }, { address: "http://b:11434", api: "ollama" }]);
  store.remove("http://a:11434");
  assert.deepEqual(JSON.parse(kept.get(MODEL_SERVERS_KEY)).map((s) => s.address), ["http://b:11434"]);
});

test("a broken or blocked storage doesn't stop the picker", () => {
  const { kept, storage } = browser();
  kept.set(MODEL_SERVERS_KEY, '[{"address":5},null,{"address":"http://a:11434","api":"other"}]');
  assert.deepEqual(createModelServerStore(storage).list(), []);
  const blocked = createModelServerStore(() => { throw new Error("blocked"); });
  blocked.add({ address: "http://a:11434", api: "ollama" });
  assert.equal(blocked.list().length, 1);
});

test("the list stays in this browser: ComfyUI's settings never carry it", () => {
  assert.ok(!PANEL.includes(MODEL_SERVERS_KEY));
  assert.match(PANEL, /storage: \(\) => window\.localStorage,\n\s+scan: scanOllama/);
});

test("an address is confirmed when a model on it is picked, not when it is scanned", () => {
  const body = (name) => PANEL.slice(PANEL.indexOf(`function ${name}(`), PANEL.indexOf("\n  }\n", PANEL.indexOf(`function ${name}(`)));
  assert.match(body("useOllamaServer"), /confirmedAddresses\.confirm\("ollama", address\)/);
  assert.doesNotMatch(body("scanOllama"), /confirm/);
});

test("a key goes from its field to the bridge, and nowhere else", () => {
  assert.match(PANEL, /type: "scan_model_server", cid, address, \.\.\.\(key \? \{ key \} : \{\}\)/);
  const ui = readFileSync(new URL("../../web/js/cmcp-model-servers-ui.js", import.meta.url), "utf8");
  assert.match(ui, /keyInput\.type = "password"/);
  assert.doesNotMatch(ui, /(?:setItem|store\.\w+|console\.\w+)\([^)]*key(?:Input)?\b[^)]*\.value/);
  assert.match(ui, /function drawAdd\(\) \{\n\s+if \(!field\?\.key\) keyInput\.value = "";/);
});
