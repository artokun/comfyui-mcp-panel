import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createConfirmedAddresses } from "../../web/js/lib/confirmed-addresses.js";

const src = readFileSync(new URL("../../web/js/comfyui-mcp-panel.js", import.meta.url), "utf8");
const start = src.indexOf("  function sendAgentModelConfig(");
const end = src.indexOf("\n  // An interactive card", start);
assert.ok(start >= 0 && end > start);
const sendSource = src.slice(start, end);

function send(settings, force = false, customOnly = false) {
  const frames = [];
  const build = new Function("client", "getSetting", "confirmedAddresses", `
    const SETTING_PREFERRED_MODELS = "preferred";
    const SETTING_OLLAMA_API = "api";
    const SETTING_OLLAMA_BASE_URL = "ollamaUrl";
    const SETTING_OLLAMA_NUM_CTX = "ollamaCtx";
    const SETTING_CUSTOM_BASE_URL = "customUrl";
    const SETTING_CUSTOM_NUM_CTX = "customCtx";
    const SETTING_MODEL = { custom: "customModel" };
    const savedAddress = (purpose) => getSetting(purpose === "ollama" ? SETTING_OLLAMA_BASE_URL : SETTING_CUSTOM_BASE_URL);
    ${sendSource}
    return sendAgentModelConfig;
  `);
  build({ isConnected: () => true, sendFrame: (f) => frames.push(f) }, (k) => settings[k], createConfirmedAddresses(() => null))(force, customOnly);
  return frames;
}

test("Custom-only reconnect sends no favorites or endpoint updates", () => {
  for (const value of ["262144", "auto"]) {
    assert.deepEqual(send({ customCtx: value }), [
      { type: "set_config", custom: { num_ctx: value } },
    ]);
  }
});
test("default browser does not reset persisted custom size", () => {
  assert.deepEqual(send({}), []);
  assert.deepEqual(send({ customCtx: "Infinity" }), []);
  assert.deepEqual(send({ customUrl: "http://localhost:8080/v1" })[0].custom, { base_url: "http://localhost:8080/v1" });
  assert.equal(send({}, true)[0].custom.num_ctx, undefined);
});
test("explicit Auto and fixed edits send only custom context", () => {
  for (const value of ["auto", "262144"]) {
    assert.deepEqual(send({ customCtx: value }, true, true), [{ type: "set_config", custom: { num_ctx: value } }]);
  }
  assert.deepEqual(send({ customCtx: "" }, true, true), []);
  assert.deepEqual(send({ customCtx: "Infinity" }, true, true), []);
});

test("a saved Custom model alone does not trigger a full frame that would clear favorites", () => {
  // A reconnect frame always carries preferred_models; with nothing else
  // configured it would reset favorites saved from another browser.
  assert.deepEqual(send({ customModel: "glm-5.3-flash" }), []);
  assert.deepEqual(send({ customModel: "glm-5.3-flash", customCtx: "262144" }), [
    { type: "set_config", custom: { num_ctx: "262144" } },
  ]);
});

test("native Ollama reconnect keeps its existing frame", () => {
  assert.deepEqual(send({ ollamaUrl: "http://localhost:11434", ollamaCtx: "65536" }), [
    {
      type: "set_config",
      preferred_models: [],
      ollama: { api: "ollama", base_url: "http://localhost:11434", num_ctx: "65536" },
    },
  ]);
});

test("configured favorites and endpoints still sync when present", () => {
  assert.deepEqual(send({
    preferred: "model-a, model-b",
    ollamaUrl: "http://localhost:11434",
    customUrl: "http://localhost:8080/v1",
    customModel: "custom-model",
    customCtx: "262144",
  }), [{
    type: "set_config",
    preferred_models: ["model-a", "model-b"],
    ollama: { api: "ollama", base_url: "http://localhost:11434" },
    custom: { base_url: "http://localhost:8080/v1", model: "custom-model", num_ctx: "262144" },
  }]);
});
