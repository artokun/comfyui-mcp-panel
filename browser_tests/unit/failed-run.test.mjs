import test from "node:test";
import assert from "node:assert/strict";
import { fixRequestNote, refusalReasons, watchRefusedRuns } from "../../web/js/lib/failed-run.js";

test("ComfyUI's validation errors become reasons that name the node, the input and the value", () => {
  const reasons = refusalReasons({
    error: { type: "prompt_outputs_failed_validation", message: "Prompt outputs failed validation" },
    node_errors: {
      4: { class_type: "CheckpointLoaderSimple", errors: [{ type: "value_not_in_list", message: "Value not in list", details: "ckpt_name: 'a.safetensors' not in []", extra_info: { input_name: "ckpt_name", received_value: "a.safetensors" } }] },
      "7:3": { class_type: "KSampler", errors: [{ type: "required_input_missing", message: "Required input is missing", details: "model", extra_info: { input_name: "model" } }] },
    },
  }, (id) => (id === "4" ? "Load Checkpoint" : ""));
  assert.deepEqual(reasons.map((r) => [r.nodeId, r.kind, r.node, r.input, r.value]), [
    ["4", "not_available", "Load Checkpoint", "ckpt_name", "a.safetensors"],
    ["7:3", "missing_value", "KSampler", "model", ""],
  ]);
  const note = fixRequestNote("The run didn't start", reasons);
  assert.match(note, /node 4: Value not in list/);
  assert.match(note, /node 7:3: Required input is missing/);
});

test("a refusal without node errors still gives one reason", () => {
  assert.equal(refusalReasons({ error: { type: "prompt_no_outputs", message: "Prompt has no outputs" } })[0].kind, "no_outputs");
  assert.equal(refusalReasons({ error: "bad" })[0].message, "bad");
  assert.equal(refusalReasons(null).length, 1);
});

test("the watch reports refused runs only, and hands every reply back unread", async () => {
  const seen = [];
  let status = 400;
  const api = { fetchApi: async () => new Response(JSON.stringify({ error: "no" }), { status }) };
  watchRefusedRuns(api, (body) => seen.push(body));
  const reply = await api.fetchApi("/prompt", { method: "POST" });
  assert.deepEqual(await reply.json(), { error: "no" });
  await api.fetchApi("/prompt", {});
  await api.fetchApi("/queue", { method: "POST" });
  status = 200;
  await api.fetchApi("/prompt", { method: "POST" });
  await new Promise((r) => setTimeout(r));
  assert.deepEqual(seen, [{ error: "no" }]);
});
