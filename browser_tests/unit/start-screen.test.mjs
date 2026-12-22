import { test } from "node:test";
import assert from "node:assert/strict";
import { isReadyGreeting, startKind } from "../../web/js/lib/start-screen.js";

const types = { KSampler: {}, VAEDecode: {} };

test("the start screen follows the open graph", () => {
  assert.equal(startKind(null, types), "empty");
  assert.equal(startKind({ nodes: [] }, types), "empty");
  assert.equal(startKind({ nodes: [{ type: "KSampler" }] }, types), "ready");
  assert.equal(startKind({ nodes: [{ type: "KSampler" }, { type: "NotInstalled" }] }, types), "broken");
});

test("nothing is called missing before the node types are known", () => {
  assert.equal(startKind({ nodes: [{ type: "KSampler" }] }, undefined), "ready");
});

test("only the bare ready line is a greeting, in any language; one that says more still shows", () => {
  assert.equal(isReadyGreeting("🟢 comfyui-mcp agent ready — **opus** on your Claude subscription. Ask away."), true);
  assert.equal(isReadyGreeting("🟢 comfyui-mcp エージェントの準備ができました — opus、あなたの Claude サブスクリプションで動きます。何でも聞いてください。"), true);
  assert.equal(isReadyGreeting("🟢 comfyui-mcp agent ready — x on your GitHub Copilot subscription (⚠️ experimental, ToS risk — you opted in). Ask away."), false);
  assert.equal(isReadyGreeting("🟢 comfyui-mcp agent ready. Ask away.\n\nYour ComfyUI is out of date."), false);
  assert.equal(isReadyGreeting("⚠️ comfyui-mcp agent could not start."), false);
});
