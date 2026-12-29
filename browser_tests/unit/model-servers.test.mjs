// The servers in the Ollama part of the model picker: how addresses are compared and named,
// and what this browser remembers.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { createModelServerStore, hasLogin, looksLikeAddress, MODEL_SERVERS_KEY, orderModels, paramsText, serverKey, serverName, sizeText, splitName } from "../../web/js/lib/model-servers.js";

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

test("the loaded model comes first, then the pinned ones, and models without tools last", () => {
  const models = [{ id: "a", tools: false, loaded: true }, { id: "b" }, { id: "c", tools: true, loaded: true }, { id: "d" }];
  assert.deepEqual(orderModels(models, ["d"]).map((m) => m.id), ["c", "d", "b", "a"]);
});

test("an address in the search field is told apart from a model's name", () => {
  for (const address of [
    "http://gpu-box:11434", "https://models.example.com/v1", "192.168.1.20", "192.168.1.20:11434/", "gpu-box:11434", "gpu-box:8000/v1", "localhost",
    "gpu-box.local", "gpu-box.tail1234.ts.net", "[fd00::5]:11434", "OLLAMA_HOST=10.0.0.5", "export OLLAMA_HOST='gpu-box'", " 'gpu-box:11434' ", "curl http://10.0.0.5:11434/api/tags",
  ]) assert.ok(looksLikeAddress(address), address);
  for (const model of ["", "llama", "mistral:7b", "qwen3:8b", "mistral-nemo:2407", "qwen2.5-coder:32b-instruct-q4_K_M", "hf.co/bartowski/Llama-3.3-70B-GGUF:Q4_K_M", "gpt-4.1", "claude opus", "phi3:3.8b", "command-r:08-2024"])
    assert.ok(!looksLikeAddress(model), model);
});

test("a long name keeps its end apart", () => {
  assert.deepEqual(splitName("qwen3:8b"), ["qwen3:8b", ""]);
  assert.deepEqual(splitName("qwen2.5-coder:32b-instruct-q4_K_M"), ["qwen2.5-coder:32b", "-instruct-q4_K_M"]);
  assert.deepEqual(splitName("hf.co/bartowski/Llama-3.3-70B-Instruct-GGUF:Q4_K_M"), ["hf.co/bartowski/Llama-3.3-70B-Instruct", "-GGUF:Q4_K_M"]);
  assert.deepEqual(splitName("anamewithoutanyseparatorinside"), ["anamewithoutanysepar", "atorinside"]);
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

test("a server keeps the name it was given, and comes back in its place", () => {
  const { storage } = browser();
  const store = createModelServerStore(storage);
  for (const name of ["a", "b", "c"]) store.add({ address: `http://${name}:11434`, api: "ollama" });
  store.add({ address: "http://b:11434", api: "ollama", label: "  Studio " });
  store.add({ address: "http://b:11434/v1", api: "openai" }); // picked again
  assert.equal(store.label("http://b:11434"), "Studio");
  const putBack = store.remove("http://b:11434");
  assert.equal(store.label("http://b:11434"), "");
  putBack();
  assert.deepEqual(store.list().map((s) => s.address), ["http://a:11434", "http://b:11434/v1", "http://c:11434"]);
  assert.equal(store.label("http://b:11434"), "Studio");
  store.add({ address: "http://b:11434", api: "ollama", label: "" });
  assert.equal(store.label("http://b:11434"), "");
  assert.equal(store.remove("http://nowhere"), null);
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

test("the picker has no field for a key: API Keys is the only place", () => {
  assert.match(PANEL, /type: "scan_model_server", cid, address \} *\)/);
  const ui = readFileSync(new URL("../../web/js/cmcp-model-servers-ui.js", import.meta.url), "utf8");
  assert.doesNotMatch(ui, /type = "password"/);
  assert.match(ui, /deps\.openKeys\(result\.address\)/);
});

test("a user name or a password is seen in every form that can be pasted", () => {
  for (const text of [
    "http://me:made-up@gpu-box:11434",
    "me@gpu-box",
    "OLLAMA_HOST=http://me:made-up@gpu-box",
    'export OLLAMA_HOST="me:made-up@gpu-box:11434"',
    "(http://me:made-up@gpu-box)",
    "curl http://me:made-up@gpu-box:11434/api/tags",
  ]) assert.ok(hasLogin(text), text);
  for (const text of ["gpu-box", "http://gpu-box:11434/team/@me", "curl http://gpu-box:11434/api/chat -d @body.json", ""]) assert.ok(!hasLogin(text), text);
});
