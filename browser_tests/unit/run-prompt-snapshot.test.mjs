import test from "node:test";
import assert from "node:assert/strict";
import {
  installGraphToPromptSnapshotBarrier,
  queuePromptWithGraphToPromptSnapshot,
  reserveGraphToPromptSnapshot,
} from "../../web/js/lib/run-prompt-snapshot.js";

// Frontends 1.49 and 1.51 rebuild the format subtree even for mp4 → mp4.
// The non-configurable parent setter cannot be wrapped. Its codec defaults to
// auto, which removes the saved H.264 encoding widget.
function saveVideoFixture() {
  const node = { id: 4, type: "SaveVideo", widgets: [] };
  let formatName = "mp4";
  const format = { name: "format" };
  Object.defineProperty(format, "value", {
    get: () => formatName,
    set(value) {
      formatName = value;
      let selection = "auto";
      const codec = {
        name: "format.codec",
        get value() { return selection; },
        set value(v) {
          selection = v;
          node.widgets = [format, codec];
          if (v === "h264") node.widgets.push({ name: "format.codec.encoding", value: "auto" });
        },
      };
      node.widgets = [format, codec];
    },
  });
  format.value = "mp4";
  node.widgets[1].value = "h264";
  const graph = { _nodes: [node] };
  const read = () => node.widgets.map((widget) => widget.value);
  const app = {
    graph, rootGraph: graph, queueItems: [],
    async graphToPrompt() { return { output: read() }; },
    queuePrompt() { this.queueItems.push({ number: 1 }); },
  };
  installGraphToPromptSnapshotBarrier(app);
  async function reserve() {
    const entry = reserveGraphToPromptSnapshot(app, await app.graphToPrompt(), graph);
    queuePromptWithGraphToPromptSnapshot(app, entry, () => app.queuePrompt());
  }
  return { app, node, read, reserve };
}

test("finishing a prompt leaves the nested SaveVideo codec and encoding intact", async () => {
  const { app, read, reserve } = saveVideoFixture();
  await reserve();
  app.queueItems.pop();
  const prompt = await app.graphToPrompt(app.rootGraph);
  assert.deepEqual(prompt.output, ["mp4", "h264", "auto"]);
  assert.deepEqual(read(), prompt.output);
});

test("an encoding edit while the serializer is awaiting survives the unchanged parent", async () => {
  const { app, node, read, reserve } = saveVideoFixture();
  await reserve();
  app.queueItems.pop();
  const pending = app.graphToPrompt(app.rootGraph);
  node.widgets[2].value = "manual";
  assert.deepEqual((await pending).output, ["mp4", "h264", "auto"]);
  assert.deepEqual(read(), ["mp4", "h264", "manual"]);
});

test("a real live encoding change between reservation and dequeue is restored after serialization", async () => {
  const { app, node, read, reserve } = saveVideoFixture();
  await reserve();
  node.widgets[2].value = "manual";
  app.queueItems.pop();
  assert.deepEqual((await app.graphToPrompt(app.rootGraph)).output, ["mp4", "h264", "auto"]);
  assert.deepEqual(read(), ["mp4", "h264", "manual"]);
});

function nativeQueue() {
  const seen = [];
  const widget = { name: "width", value: 112, beforeQueued() { seen.push(this.value); } };
  const graph = { _nodes: [{ id: 3, widgets: [widget] }] };
  const items = [];
  const app = {
    rootGraph: graph,
    queueItems: [], // stale adapter on the app must not shadow the native queue
    queueSubmission: { queueItems: items },
    queuePrompt(number) {
      items.push({ number, queueingGraph: graph });
      items.push({ number: 0, queueingGraph: graph }); // independent extension
    },
    async graphToPrompt() { return { output: { width: widget.value } }; },
  };
  const state = installGraphToPromptSnapshotBarrier(app);
  const entry = reserveGraphToPromptSnapshot(app, { output: { width: 112 } }, graph);
  queuePromptWithGraphToPromptSnapshot(app, entry, () => app.queuePrompt(421));
  widget.value = 320;
  return { app, items, widget, state, seen };
}

test("frontend 1.61 keeps the submitted value for the marked item and restores the newer edit", async () => {
  const { app, items, widget, seen } = nativeQueue();
  assert.equal(items.pop().number, 0);
  widget.beforeQueued();
  assert.equal((await app.graphToPrompt(app.rootGraph)).output.width, 320);
  assert.equal(items.pop().number, 421);
  widget.beforeQueued();
  assert.equal((await app.graphToPrompt(app.rootGraph)).output.width, 112);
  assert.deepEqual(seen, [320, 112]);
  assert.equal(widget.value, 320);
});

test("when frontend 1.61 discards an item before serialization it cannot change the canvas", async () => {
  const { app, items, widget, state } = nativeQueue();
  items.pop();
  items.pop();
  assert.equal(widget.value, 320);
  await Promise.resolve();
  assert.equal(state.entries.length, 0);
  assert.equal((await app.graphToPrompt(app.rootGraph)).output.width, 320);
});
