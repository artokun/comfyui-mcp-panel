// #1931 — SaveVideo's `codec` exists only as a child of a chosen `format` option.
// The panel was materialising both `format.codec` (correct) and a bare orphan
// `codec`. graphToPrompt then threw "Dynamic widget doesn't exist on node".
//
// add_node and load-of-saved-workflow share reconcileFreshDynamicWidgets /
// reconcileGraphDynamicWidgets. These tests fail on the duplicate/orphan set
// and pass on the shipped nested set.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

import {
  reconcileFreshDynamicWidgets,
  reconcileGraphDynamicWidgets,
  nestedDynamicComboChildNames,
  describeOrphanDynamicWidgets,
  isDynamicWidgetMissingError,
  installGraphToPromptDynamicReconcile,
  wrapGraphDynamicComboSetters,
} from "../../web/js/lib/dynamic-widget-reconcile.js";
import {
  installGraphToPromptSnapshotBarrier,
  queuePromptWithGraphToPromptSnapshot,
  reserveGraphToPromptSnapshot,
  restoreState,
} from "../../web/js/lib/run-prompt-snapshot.js";

const DYNAMIC = "COMFY_DYNAMICCOMBO_V3";

function codecSpec(optionalHidden = false) {
  const spec = [
    DYNAMIC,
    {
      options: [
        { key: "auto", inputs: {} },
        {
          key: "h264",
          inputs: {
            required: {
              encoding: [
                DYNAMIC,
                {
                  options: [
                    { key: "auto", inputs: {} },
                    { key: "re-encode", inputs: { required: { crf: ["FLOAT", { default: 23 }] } } },
                  ],
                },
              ],
            },
          },
        },
      ],
      ...(optionalHidden ? { hidden: true } : {}),
    },
  ];
  return spec;
}

/** Current ComfyUI SaveVideo: `format` is the required DynamicCombo; `codec` is nested. */
function nestedFormatDef({ hiddenCodec = false } = {}) {
  const def = {
    name: "SaveVideo",
    input: {
      required: {
        video: ["VIDEO"],
        filename_prefix: ["STRING", { default: "video/ComfyUI" }],
        format: [
          DYNAMIC,
          {
            options: [
              { key: "auto", inputs: { required: { codec: codecSpec() } } },
              { key: "mp4", inputs: { required: { codec: codecSpec() } } },
            ],
          },
        ],
      },
    },
  };
  if (hiddenCodec) {
    def.input.optional = { codec: codecSpec(true) };
  }
  return def;
}

/** #2254 schema: ordinary `format` plus required DynamicCombo `codec`. */
function legacyCodecDef() {
  return {
    name: "SaveVideo",
    input: {
      required: {
        video: ["VIDEO"],
        filename_prefix: ["STRING", { default: "video/ComfyUI" }],
        format: [["auto", "mp4"], { default: "auto" }],
        codec: codecSpec(),
      },
    },
  };
}

function widgetStoreKey(nodeId, widget) {
  return `${nodeId}:${widget.name}`;
}

function makeNode({ def, extraWidgets = [], extraInputs = [], throwOn } = {}) {
  const store = new Map();
  const storeEvents = [];
  const node = {
    id: 15,
    type: "SaveVideo",
    constructor: { nodeData: def },
    widgets: [],
    inputs: [],
    dynamicRebuilds: [],
    graph: true,
  };

  function deleteWidget(widgetId) {
    if (!widgetId) return false;
    const deleted = store.delete(widgetId);
    if (deleted) storeEvents.push({ type: "delete", widgetId });
    return deleted;
  }

  function registerWidget(widget, nodeId) {
    const widgetId = widgetStoreKey(nodeId, widget);
    store.set(widgetId, { value: widget.value });
    storeEvents.push({ type: "register", widgetId });
    return widgetId;
  }

  function installNativeDynamicCombo(widget, spec) {
    let value = widget.value;
    function rebuild() {
      for (let index = node.widgets.length - 1; index >= 0; index--) {
        const candidate = node.widgets[index];
        if (candidate !== widget && typeof candidate.name === "string" && candidate.name.startsWith(`${widget.name}.`)) {
          candidate.onRemove?.();
          deleteWidget(candidate.widgetId);
          node.widgets.splice(index, 1);
        }
      }
      for (let index = node.inputs.length - 1; index >= 0; index--) {
        if (node.inputs[index].name.startsWith(`${widget.name}.`)) node.inputs.splice(index, 1);
      }
      const option =
        spec?.[1]?.options?.find((entry) => entry.key === value) ?? spec?.[1]?.options?.[0];
      const required = option?.inputs?.required ?? {};
      for (const [childName, childSpec] of Object.entries(required)) {
        const childWidgetName = `${widget.name}.${childName}`;
        const child = node.addWidget(
          "combo",
          childWidgetName,
          Array.isArray(childSpec) && childSpec[0] === DYNAMIC
            ? childSpec[1]?.options?.[0]?.key ?? "auto"
            : childSpec?.[1]?.default ?? "auto",
          null,
          {},
        );
        if (Array.isArray(childSpec) && childSpec[0] === DYNAMIC) {
          installNativeDynamicCombo(child, childSpec);
        }
        node.inputs.push({ name: childWidgetName, type: DYNAMIC, link: null });
      }
    }
    Object.defineProperty(widget, "value", {
      configurable: true,
      get() {
        return store.get(widget.widgetId)?.value ?? value;
      },
      set(next) {
        const state = store.get(widget.widgetId);
        if (state) state.value = next;
        value = next;
        node.dynamicRebuilds.push(widget.name);
        if (throwOn && widget.name === throwOn) {
          throwOn = null;
          throw new Error("native rebuild failed");
        }
        rebuild();
      },
    });
    widget.value = value;
  }

  node.addWidget = function addWidget(kind, name, value, callback, options) {
    let boundNodeId = node.id;
    const widget = {
      type: kind,
      name,
      value,
      callback,
      options: options ?? {},
      onRemove() {},
    };
    Object.defineProperty(widget, "widgetId", {
      configurable: true,
      get() {
        return boundNodeId == null ? null : widgetStoreKey(boundNodeId, widget);
      },
    });
    widget.setNodeId = (nodeId) => {
      boundNodeId = nodeId;
      registerWidget(widget, nodeId);
    };
    node.widgets.push(widget);
    registerWidget(widget, node.id);
    return widget;
  };

  for (const [name, spec] of Object.entries(def.input?.required ?? {})) {
    const declared = Array.isArray(spec) ? spec[0] : null;
    if (declared === DYNAMIC) {
      const widget = node.addWidget("combo", name, spec[1]?.options?.[0]?.key ?? "auto", null, {});
      installNativeDynamicCombo(widget, spec);
      node.inputs.push({ name, type: DYNAMIC, link: null });
    } else if (Array.isArray(declared)) {
      node.addWidget("combo", name, declared[0], null, { values: declared });
    } else if (declared === "STRING") {
      node.addWidget("text", name, spec[1]?.default ?? "", null, {});
    } else {
      node.inputs.push({ name, type: declared, link: null });
    }
  }
  for (const extra of extraWidgets) {
    const widget = node.addWidget("combo", extra.name, extra.value ?? "auto", null, {});
    if (extra.dynamic) installNativeDynamicCombo(widget, extra.spec ?? codecSpec());
    node.inputs.push({ name: extra.name, type: DYNAMIC, link: extra.link ?? null });
  }
  for (const extra of extraInputs) node.inputs.push(extra);

  function graphToPrompt() {
    if (node.widgets.some((widget) => widget.name === "codec") || node.inputs.some((input) => input.name === "codec")) {
      throw new Error("Dynamic widget doesn't exist on node");
    }
    const format = node.widgets.find((widget) => widget.name === "format");
    const nested = node.widgets.find((widget) => widget.name === "format.codec");
    if (!format || !nested) throw new Error("nested format.codec is missing");
    return {
      output: {
        [node.id]: {
          class_type: "SaveVideo",
          inputs: { format: format.value, codec: nested.value },
        },
      },
    };
  }

  return { node, store, storeEvents, graphToPrompt };
}

test("#1931: the duplicate set (format.codec AND codec) is not queueable", () => {
  const { graphToPrompt } = makeNode({
    def: nestedFormatDef(),
    extraWidgets: [{ name: "codec", dynamic: true }],
  });
  assert.throws(graphToPrompt, /Dynamic widget doesn't exist on node/);
});

test("#1931: reconcile drops the orphan codec and keeps nested format.codec", () => {
  const def = nestedFormatDef();
  const { node, store, graphToPrompt } = makeNode({
    def,
    extraWidgets: [{ name: "codec", dynamic: true }],
  });

  assert.ok(node.widgets.some((widget) => widget.name === "format.codec"));
  assert.ok(node.widgets.some((widget) => widget.name === "codec"));

  const result = reconcileFreshDynamicWidgets(node, def);
  assert.equal(result.failures.length, 0, result.failures.map((f) => `${f.name}:${f.phase}`).join(", "));
  assert.ok(result.relocated.includes("codec"), "the bare codec is relocated into format's group");
  assert.deepEqual(
    node.widgets.map((widget) => widget.name).filter((name) => !name.includes("__cmcp_")),
    ["filename_prefix", "format", "format.codec"],
  );
  assert.equal(node.inputs.some((input) => input.name === "codec"), false);
  assert.equal(node.inputs.some((input) => input.name === "format.codec"), true);
  assert.equal([...store.keys()].some((key) => key.endsWith(":codec")), false);

  const prompt = graphToPrompt();
  assert.equal(prompt.output[15].inputs.format, "auto");
  assert.equal(prompt.output[15].inputs.codec, "auto");
});

test("#1931: the shipped nested set is left alone and stays queueable", () => {
  const def = nestedFormatDef({ hiddenCodec: false });
  const { node, graphToPrompt } = makeNode({ def });

  assert.deepEqual(
    node.widgets.map((widget) => widget.name),
    ["filename_prefix", "format", "format.codec"],
  );
  const result = reconcileFreshDynamicWidgets(node, def);
  assert.equal(result.failures.length, 0);
  assert.deepEqual(result.relocated, []);
  assert.deepEqual(
    node.widgets.map((widget) => widget.name),
    ["filename_prefix", "format", "format.codec"],
  );
  const prompt = graphToPrompt();
  assert.equal(prompt.output[15].inputs.codec, "auto");
});

test("#1931: orphan codec descendants (codec.encoding) are removed with the orphan root", () => {
  const def = nestedFormatDef();
  const { node } = makeNode({
    def,
    extraWidgets: [{ name: "codec", dynamic: true, value: "h264" }],
  });
  // The hidden codec DynamicCombo builds codec.encoding for h264.
  assert.ok(node.widgets.some((widget) => widget.name === "codec"));
  assert.ok(node.widgets.some((widget) => widget.name === "codec.encoding"));

  const result = reconcileFreshDynamicWidgets(node, def);
  assert.equal(result.failures.length, 0);
  const names = node.widgets.map((widget) => widget.name).filter((name) => !name.includes("__cmcp_"));
  assert.equal(names.includes("codec"), false);
  assert.equal(names.includes("codec.encoding"), false);
  assert.equal(names.includes("format.codec"), true);
});

test("#1931: a loaded graph is cleaned by the shared materialiser", () => {
  const def = nestedFormatDef();
  const { node, graphToPrompt } = makeNode({
    def,
    extraWidgets: [{ name: "codec", dynamic: true }],
  });
  const graph = { _nodes: [node] };
  assert.throws(graphToPrompt, /Dynamic widget doesn't exist on node/);

  const results = reconcileGraphDynamicWidgets(graph);
  assert.equal(results.length, 1);
  assert.equal(results[0].failures.length, 0);
  assert.deepEqual(
    node.widgets.map((widget) => widget.name).filter((name) => !name.includes("__cmcp_")),
    ["filename_prefix", "format", "format.codec"],
  );
  assert.doesNotThrow(graphToPrompt);
});

test("#1931: nested subgraphs are walked on load", () => {
  const def = nestedFormatDef();
  const inner = makeNode({
    def,
    extraWidgets: [{ name: "codec", dynamic: true }],
  });
  inner.node.id = 7;
  const host = {
    id: 1,
    type: "Subgraph",
    constructor: { nodeData: { input: { required: {} } } },
    widgets: [],
    subgraph: { _nodes: [inner.node] },
  };
  const results = reconcileGraphDynamicWidgets({ _nodes: [host] });
  assert.ok(results.length >= 1);
  assert.equal(
    inner.node.widgets.some((widget) => widget.name === "codec"),
    false,
    "the inner SaveVideo orphan is cleaned",
  );
  assert.equal(inner.node.widgets.some((widget) => widget.name === "format.codec"), true);
});

test("#1931: a saved nested codec value survives orphan cleanup", () => {
  const def = nestedFormatDef();
  const { node } = makeNode({
    def,
    extraWidgets: [{ name: "codec", dynamic: true }],
  });
  const nested = node.widgets.find((widget) => widget.name === "format.codec");
  nested.value = "h264";
  assert.equal(nested.value, "h264");

  reconcileFreshDynamicWidgets(node, def);
  const after = node.widgets.find((widget) => widget.name === "format.codec");
  assert.ok(after);
  assert.equal(after.value, "h264");
  assert.equal(node.widgets.some((widget) => widget.name === "codec"), false);
});

test("#2254: stale format.codec is still removed when codec is the required root", () => {
  const def = legacyCodecDef();
  const { node } = makeNode({
    def,
    extraWidgets: [{ name: "format.codec", dynamic: true }],
  });
  // format is an ordinary combo here; format.codec is leftover from the old construction.
  const result = reconcileFreshDynamicWidgets(node, def);
  assert.equal(result.failures.length, 0);
  assert.ok(result.relocated.includes("format.codec"));
  assert.equal(node.widgets.some((widget) => widget.name === "format.codec"), false);
  assert.equal(node.widgets.some((widget) => widget.name === "codec"), true);
});

test("#1931: nested DynamicCombo children are codec/encoding/crf, not top-level format", () => {
  const names = nestedDynamicComboChildNames(nestedFormatDef());
  assert.equal(names.has("codec"), true);
  assert.equal(names.has("encoding"), true);
  assert.equal(names.has("format"), false);
  assert.equal(nestedDynamicComboChildNames(legacyCodecDef()).has("codec"), false);
});

test("#1931: describeOrphanDynamicWidgets names the SaveVideo duplicate set", () => {
  const { node } = makeNode({
    def: nestedFormatDef(),
    extraWidgets: [{ name: "codec", dynamic: true }],
  });
  const found = describeOrphanDynamicWidgets({ _nodes: [node] });
  assert.equal(found.length, 1);
  assert.equal(found[0].nodeId, 15);
  assert.equal(found[0].nodeType, "SaveVideo");
  assert.equal(found[0].orphan, "codec");
  assert.equal(found[0].nested, "format.codec");
});

test("#1931: a loaded graph keyed on graph.nodes is still cleaned", () => {
  const def = nestedFormatDef();
  const { node, graphToPrompt } = makeNode({
    def,
    extraWidgets: [{ name: "codec", dynamic: true }],
  });
  assert.throws(graphToPrompt, /Dynamic widget doesn't exist on node/);
  reconcileGraphDynamicWidgets({ nodes: [node] });
  assert.equal(node.widgets.some((widget) => widget.name === "codec"), false);
  assert.doesNotThrow(graphToPrompt);
});

test("#1931: a prototype value setter still counts as a dynamic root", () => {
  const def = nestedFormatDef({ hiddenCodec: false });
  const { node } = makeNode({ def });
  const format = node.widgets.find((widget) => widget.name === "format");
  const own = Object.getOwnPropertyDescriptor(format, "value");
  delete format.value;
  const proto = Object.create(Object.getPrototypeOf(format));
  Object.defineProperty(proto, "value", own);
  Object.setPrototypeOf(format, proto);
  const result = reconcileFreshDynamicWidgets(node, def);
  assert.equal(result.failures.length, 0);
  assert.ok(result.replayed.includes("format"));
});

test("#1931: the serializer wrap drops the orphan before graphToPrompt", async () => {
  const def = nestedFormatDef();
  const { node, graphToPrompt } = makeNode({
    def,
    extraWidgets: [{ name: "codec", dynamic: true }],
  });
  const app = { graph: { _nodes: [node] }, graphToPrompt };
  assert.equal(installGraphToPromptDynamicReconcile(app), true);
  const prompt = await app.graphToPrompt();
  assert.equal(node.widgets.some((widget) => widget.name === "codec"), false);
  assert.equal(prompt.output[15].inputs.codec, "auto");
});

test("#1931: a first-serialize DynamicCombo throw is retried after reconcile", async () => {
  const def = nestedFormatDef();
  const { node, graphToPrompt } = makeNode({
    def,
    extraWidgets: [{ name: "codec", dynamic: true }],
  });
  let calls = 0;
  const app = {
    graph: { _nodes: [node] },
    graphToPrompt() {
      calls += 1;
      if (calls === 1) throw new Error("Dynamic widget doesn't exist on node");
      return graphToPrompt();
    },
  };
  installGraphToPromptDynamicReconcile(app);
  const prompt = await app.graphToPrompt();
  assert.equal(calls, 2);
  assert.equal(node.widgets.some((widget) => widget.name === "codec"), false);
  assert.equal(prompt.output[15].inputs.codec, "auto");
});

test("#1931: a persistent serializer throw names the SaveVideo node and orphan", async () => {
  const def = nestedFormatDef();
  const { node } = makeNode({
    def,
    extraWidgets: [{ name: "codec", dynamic: true }],
  });
  const codec = node.widgets.find((widget) => widget.name === "codec");
  Object.defineProperty(codec, "name", { configurable: true, writable: false, value: "codec" });
  const app = {
    graph: { _nodes: [node] },
    graphToPrompt() {
      throw new Error("Dynamic widget doesn't exist on node");
    },
  };
  installGraphToPromptDynamicReconcile(app);
  assert.throws(
    () => app.graphToPrompt(),
    (error) => {
      assert.equal(isDynamicWidgetMissingError(error), true);
      assert.match(error.message, /SaveVideo node 15/);
      assert.match(error.message, /format\.codec/);
      assert.match(error.message, /orphan codec/);
      return true;
    },
  );
});

test("#1931: the serializer wrap is idempotent", () => {
  const app = { graphToPrompt: async () => ({ output: {} }) };
  const first = app.graphToPrompt;
  assert.equal(installGraphToPromptDynamicReconcile(app), true);
  const wrapped = app.graphToPrompt;
  assert.notEqual(wrapped, first);
  assert.equal(installGraphToPromptDynamicReconcile(app), true);
  assert.equal(app.graphToPrompt, wrapped);
  assert.equal(installGraphToPromptDynamicReconcile({}), false);
  assert.equal(installGraphToPromptDynamicReconcile(null), false);
});

/**
 * #2033 — after restart/reconnect a loaded SaveVideo can sit as plain widgets until
 * the first graphToPrompt installs native DynamicCombo accessors. The wrap used to
 * seal only BEFORE that first serialize, so queue-time snapshot restore assigned
 * through the unwrapped setter, replaced `format.codec`, then wrote the captured
 * (now detached) child and threw the bare error.
 */
function makeReconnectSaveVideo() {
  const def = nestedFormatDef({ hiddenCodec: false });
  const store = new Map();
  const node = { id: 92, type: "SaveVideo", constructor: { nodeData: def }, widgets: [], inputs: [] };
  const widgetIdFor = (name) => `graph:${node.id}:${name}`;

  function addPlain(name, value) {
    const widget = { type: "combo", name, options: {}, onRemove() {} };
    let fallback = value;
    Object.defineProperty(widget, "widgetId", {
      configurable: true,
      get: () => widgetIdFor(widget.name),
    });
    Object.defineProperty(widget, "value", {
      configurable: true,
      enumerable: true,
      get() {
        return store.get(widgetIdFor(widget.name))?.value ?? fallback;
      },
      set(next) {
        const state = store.get(widgetIdFor(widget.name));
        if (state) state.value = next;
        fallback = next;
      },
    });
    store.set(widgetIdFor(name), { value });
    node.widgets.push(widget);
    return widget;
  }

  addPlain("filename_prefix", "video/ComfyUI");
  addPlain("format", "auto");
  addPlain("format.codec", "auto");
  node.inputs.push({ name: "format", type: DYNAMIC, link: null });
  node.inputs.push({ name: "format.codec", type: DYNAMIC, link: null });

  function addChild(name, value) {
    const existing = node.widgets.find((widget) => widget.name === name);
    if (existing) return existing;
    return addPlain(name, value);
  }

  function installDynamicCombo(widget, spec) {
    const optionsByKey = new Map((spec[1]?.options ?? []).map((option) => [option.key, option.inputs]));
    let closureValue = widget.value;
    const isInGroup = (candidate) => candidate.name.startsWith(`${widget.name}.`);
    const updateWidgets = (next) => {
      for (let index = node.inputs.length - 1; index >= 0; index--) {
        if (isInGroup(node.inputs[index])) node.inputs.splice(index, 1);
      }
      for (let index = node.widgets.length - 1; index >= 0; index--) {
        const candidate = node.widgets[index];
        if (!isInGroup(candidate)) continue;
        candidate.onRemove?.();
        if (candidate.widgetId) store.delete(candidate.widgetId);
        node.widgets.splice(index, 1);
      }
      const inputs = optionsByKey.get(next);
      if (!inputs) return;
      const insertAt = node.widgets.findIndex((candidate) => candidate === widget) + 1;
      if (insertAt === 0) throw new Error("Dynamic widget doesn't exist on node");
      const widgetMark = node.widgets.length;
      for (const group of ["required", "optional"]) {
        for (const [childName, childSpec] of Object.entries(inputs[group] ?? {})) {
          const fullName = `${widget.name}.${childName}`;
          const isDynamic = Array.isArray(childSpec) && childSpec[0] === DYNAMIC;
          const child = addChild(
            fullName,
            isDynamic ? childSpec[1]?.options?.[0]?.key : (childSpec?.[1]?.default ?? "auto"),
          );
          node.inputs.push({ name: fullName, type: isDynamic ? DYNAMIC : childSpec[0], link: null });
          if (isDynamic) installDynamicCombo(child, childSpec);
        }
      }
      const created = node.widgets.splice(widgetMark);
      node.widgets.splice(insertAt, 0, ...created);
    };
    Object.defineProperty(widget, "value", {
      configurable: true,
      enumerable: true,
      get() {
        return store.get(widget.widgetId)?.value ?? closureValue;
      },
      set(next) {
        const state = store.get(widget.widgetId);
        if (state) state.value = next;
        closureValue = next;
        updateWidgets(next);
      },
    });
    widget.value = closureValue;
  }

  function installNativeSetters() {
    const formatSpec = def.input.required.format;
    const format = node.widgets.find((widget) => widget.name === "format");
    installDynamicCombo(format, formatSpec);
  }

  return { node, graph: { _nodes: [node] }, installNativeSetters };
}

function capturedWidgets(node) {
  return (node.widgets ?? []).slice();
}

test("#2033: first serialize that installs DynamicCombo setters still seals them afterwards", async () => {
  const { node, graph, installNativeSetters } = makeReconnectSaveVideo();
  const app = {
    graph,
    rootGraph: graph,
    graphToPrompt() {
      installNativeSetters();
      return { output: { 92: { class_type: "SaveVideo" } } };
    },
  };
  installGraphToPromptDynamicReconcile(app);
  await app.graphToPrompt();

  const format = node.widgets.find((widget) => widget.name === "format");
  const codec = node.widgets.find((widget) => widget.name === "format.codec");
  assert.ok(format && codec, "native install must materialise format.codec");
  assert.doesNotThrow(() => {
    format.value = format.value;
  });
  assert.doesNotThrow(() => {
    codec.value = codec.value;
  }, "queue-style same-value restore must not hit a detached format.codec");
  assert.equal(node.widgets.some((widget) => widget.name === "format.codec"), true);
});

test("#2033: an unsealed native parent assign still detaches the captured child", () => {
  const { node, installNativeSetters } = makeReconnectSaveVideo();
  installNativeSetters();
  const format = node.widgets.find((widget) => widget.name === "format");
  const codec = node.widgets.find((widget) => widget.name === "format.codec");
  format.value = format.value;
  assert.throws(() => {
    codec.value = codec.value;
  }, /Dynamic widget doesn't exist on node/);
});

test("#2033: sealing after the native install makes the same restore safe", () => {
  const { node, graph, installNativeSetters } = makeReconnectSaveVideo();
  installNativeSetters();
  wrapGraphDynamicComboSetters(graph);
  const format = node.widgets.find((widget) => widget.name === "format");
  const codec = node.widgets.find((widget) => widget.name === "format.codec");
  format.value = format.value;
  assert.doesNotThrow(() => {
    codec.value = codec.value;
  });
  assert.equal(codec.value, "auto");
});

test("#2033: queue-time snapshot restore does not throw after first serialize installs setters", async () => {
  const { node, graph, installNativeSetters } = makeReconnectSaveVideo();
  const queueItems = [];
  const app = {
    graph,
    rootGraph: graph,
    queueItems,
    graphToPrompt() {
      installNativeSetters();
      return { output: { 92: { class_type: "SaveVideo" } } };
    },
    queuePrompt() {
      queueItems.push({ number: 1 });
      return Promise.resolve({ node_errors: {} });
    },
  };
  installGraphToPromptDynamicReconcile(app);
  installGraphToPromptSnapshotBarrier(app);
  const prompt = await app.graphToPrompt();
  const captured = capturedWidgets(node);
  assert.ok(captured.some((widget) => widget.name === "format.codec"));
  const entry = reserveGraphToPromptSnapshot(app, prompt, graph);
  await queuePromptWithGraphToPromptSnapshot(app, entry, () => app.queuePrompt());
  assert.doesNotThrow(() => queueItems.pop());
  assert.equal(node.widgets.some((widget) => widget.name === "format.codec"), true);
});

test("#2033: queue snapshot and live restore re-resolve after a parent replacement", async () => {
  const { node, graph, installNativeSetters } = makeReconnectSaveVideo();
  const queueItems = [];
  let nativeInstalled = false;
  const app = {
    graph,
    rootGraph: graph,
    queueItems,
    graphToPrompt() {
      if (!nativeInstalled) {
        nativeInstalled = true;
        installNativeSetters();
      }
      return { output: { 92: { class_type: "SaveVideo" } } };
    },
    queuePrompt() {
      queueItems.push({ number: 1 });
      return Promise.resolve({ node_errors: {} });
    },
  };
  installGraphToPromptDynamicReconcile(app);
  installGraphToPromptSnapshotBarrier(app);
  const prompt = await app.graphToPrompt();
  const entry = reserveGraphToPromptSnapshot(app, prompt, graph);

  const root = node.widgets.find((widget) => widget.name === "format");
  root.value = "mp4";
  const liveChild = node.widgets.find((widget) => widget.name === "format.codec");
  await queuePromptWithGraphToPromptSnapshot(app, entry, () => app.queuePrompt());
  queueItems.pop();
  const snapshotChild = node.widgets.find((widget) => widget.name === "format.codec");
  assert.notEqual(snapshotChild, liveChild, "snapshot restore rebuilt the parent and replaced the live child");

  await app.graphToPrompt(graph);
  const restoredChild = node.widgets.find((widget) => widget.name === "format.codec");
  assert.equal(root.value, "mp4");
  assert.equal(restoredChild.value, "auto");
  assert.equal(node.widgets.includes(liveChild), false, "live restore also used the current replacement");
});

// #2033 — restoreState resolves each record against the current node immediately before
// writing. A DynamicCombo parent can replace every dotted child during that write, so
// records must be applied shallow-to-deep rather than through captured widget objects.
function widgetThatThrows(error) {
  return {
    name: "format.codec",
    get value() {
      return "h264";
    },
    set value(_next) {
      throw error;
    },
  };
}

function makeIdentityRestoreFixture() {
  const node = { widgets: [] };
  let rootValue = "live-parent";
  const replacement = { name: "format.codec", value: "replacement-default" };
  const root = { name: "format" };
  Object.defineProperty(root, "value", {
    configurable: true,
    get: () => rootValue,
    set: (next) => {
      rootValue = next;
      node.widgets = [root, replacement];
    },
  });
  const detached = widgetThatThrows(new Error("Dynamic widget doesn't exist on node"));
  node.widgets = [root, detached];
  return { node, root, detached, replacement };
}

for (const [key, parentValue, childValue] of [
  ["snapshot", "snapshot-parent", "snapshot-child"],
  ["value", "live-parent", "live-child"],
]) {
  test(`#2033: ${key} restore re-resolves replacement widgets shallow-to-deep`, () => {
    const { node, root, detached, replacement } = makeIdentityRestoreFixture();
    const records = [
      { node, name: "format.codec", widget: detached, [key]: childValue },
      { node, name: "format", widget: root, [key]: parentValue },
    ];
    restoreState(records, key);
    assert.equal(node.widgets.includes(detached), false);
    assert.equal(replacement.value, childValue);
  });
}

test("#2033: restoreState propagates unrelated setter failures", () => {
  const error = new Error("boom: unrelated restore failure");
  const widget = widgetThatThrows(error);
  const node = { widgets: [widget] };
  assert.throws(
    () => restoreState([{ node, name: widget.name, widget, snapshot: "h264" }], "snapshot"),
    (actual) => actual === error,
  );
});

test("#2033: restoreState propagates missing live replacements", () => {
  const widget = { name: "format.codec", value: "h264" };
  const node = { widgets: [] };
  assert.throws(
    () => restoreState([{ node, name: widget.name, widget, snapshot: "h264" }], "snapshot"),
    /no live widget has that name/,
  );
});

// #2033 vs the relocation replay. The reconcile renames an orphan to
// `<root>.__cmcp_stale_N`, pushes a `<root>.__cmcp_store_cleanup_N` alias, and
// replays the root so LiteGraph's own setter deletes both. That replay is a
// SAME-VALUE write, which is exactly what #2033's short-circuit swallows -- and it
// swallows it when the root is HEALTHY (preserved children present), i.e. the
// common case, leaving the residue attached.
test("#2033/#2140 cleanup replay removes stale widgets, inputs, and store aliases", () => {
  const def = nestedFormatDef();
  const { node, store } = makeNode({
    def,
    extraWidgets: [{ name: "codec", dynamic: true }],
  });
  const graph = { _nodes: [node] };
  wrapGraphDynamicComboSetters(graph);
  assert.equal(store.has("15:codec"), true);

  const result = reconcileFreshDynamicWidgets(node, def);
  assert.equal(result.failures.length, 0);
  assert.ok(result.replayed.includes("format"));
  assert.equal(node.widgets.some((widget) => /__cmcp_(stale|store_cleanup)_/.test(widget.name)), false);
  assert.equal(node.inputs.some((input) => /__cmcp_(stale|store_cleanup)_/.test(input.name)), false);
  assert.equal(store.has("15:codec"), false, "the renamed orphan's original store key is deleted");
  assert.equal(
    [...store.keys()].some((key) => key.includes("__cmcp_")),
    false,
    "native cleanup deletes the stale widget and re-registration keys",
  );

  const root = node.widgets.find((widget) => widget.name === "format");
  const child = node.widgets.find((widget) => widget.name === "format.codec");
  const rebuildCount = node.dynamicRebuilds.length;
  const sameValue = root.value;
  root.value = sameValue;
  assert.equal(node.widgets.find((widget) => widget.name === "format.codec"), child);
  assert.equal(node.dynamicRebuilds.length, rebuildCount, "the same-value guard remains active after cleanup");
});

test("#2033/#2140 the same-value short-circuit yields while cleanup rows are pending", () => {
  const src = readFileSync(
    fileURLToPath(new URL("../../web/js/lib/dynamic-widget-reconcile.js", import.meta.url)),
    "utf8",
  );
  // The guard consults the CURRENT widget list, so it stops applying once the
  // replay has removed the rows and #2033's protection comes back.
  assert.match(src, /function hasPendingCleanupRows\(node, dynamicRoot\)/);
  assert.match(src, /__cmcp_stale_/);
  assert.match(src, /__cmcp_store_cleanup_/);
  // The regression: an unconditional return on a healthy root.
  assert.match(
    src,
    /previous === next && preserved\.size && !hasPendingCleanupRows\(node, widget\.name\)/,
  );
  assert.doesNotMatch(src, /if \(previous === next && preserved\.size\) return;/);
});

// ---------------------------------------------------------------------------
// #2322 — panel_add_node(SaveVideo) failed on current frontends with
//
//   Cannot set property widgetId of #<BaseWidget> which has only a getter
//
// and left the node on the canvas with a `format.__cmcp_store_cleanup_rollback_0`
// row. Current frontends no longer keep `node.widgets` as a plain array: a write
// appends the entry and then NORMALISES it — builds a widget-class instance by
// copying the entry's enumerable own properties onto it, re-points the original
// object at that class by merging property descriptors, and registers it in the
// widget store. The model below does those three steps the way the frontend
// bundle does (read from frontend 1.61's litegraph chunk), so the reported
// TypeError is the model's own, not an injected one.

class ModelBaseWidget {
  constructor(entry, node, store) {
    this._node = node;
    this._store = store;
    this.name = entry.name;
    const rest = { ...entry };
    for (const key of ["node", "name", "options", "type", "value"]) delete rest[key];
    Object.assign(this, rest); // an enumerable `widgetId` lands on the getter below
  }
  // Derived from the NAME — never the key a renamed widget was registered under.
  get widgetId() {
    return `${this._node.id}:${this.name}`;
  }
  setNodeId(nodeId) {
    this._store.set(`${nodeId}:${this.name}`, { value: undefined });
  }
}

function collectDescriptors(object) {
  const found = new Map();
  for (let at = object; at && at !== Object.prototype; at = Object.getPrototypeOf(at)) {
    for (const key of Reflect.ownKeys(at)) {
      if (key === "constructor" || found.has(key)) continue;
      found.set(key, Object.getOwnPropertyDescriptor(at, key));
    }
  }
  return found;
}

/** The frontend's rule for one key: the class's getter-only accessor yields to
 *  an original accessor that has a setter (or to writable own data); otherwise
 *  the class's descriptor stands. */
function mergeDescriptor(fromClass, fromOriginal, ownOnOriginal) {
  if (!fromClass) return fromOriginal;
  const classIsGetterOnly = fromClass.get && !fromClass.set;
  if (classIsGetterOnly && fromOriginal.set) return { ...fromOriginal, get: fromOriginal.get ?? fromClass.get };
  if (classIsGetterOnly && ownOnOriginal?.writable) return fromOriginal;
  return fromClass;
}

function adoptConcreteWidget(original, concrete) {
  const merged = collectDescriptors(concrete);
  for (const [key, descriptor] of collectDescriptors(original)) {
    merged.set(key, mergeDescriptor(merged.get(key), descriptor, Object.getOwnPropertyDescriptor(original, key)));
  }
  Object.setPrototypeOf(original, Object.getPrototypeOf(concrete));
  Object.defineProperties(original, Object.fromEntries(merged));
  return original;
}

/** Replace the fixture's plain `node.widgets` with a current-frontend view. */
function installNormalisingWidgetsView(node, store, { refuse = false } = {}) {
  const target = node.widgets;
  const normalise = (entry) => {
    if (refuse) throw new TypeError("widgets view refused the entry");
    if (entry instanceof ModelBaseWidget || typeof entry.type === "string") return entry; // already concrete
    const adopted = adoptConcreteWidget(entry, new ModelBaseWidget(entry, node, store));
    if (typeof adopted.setNodeId === "function") adopted.setNodeId(node.id);
    return adopted;
  };
  node.widgets = new Proxy(target, {
    get(list, key) {
      if (key === "push") {
        return (...entries) => {
          for (const entry of entries) {
            list.push(entry); // appended FIRST: a throw below strands it, as reported
            list[list.indexOf(entry)] = normalise(entry);
          }
          return list.length;
        };
      }
      const value = Reflect.get(list, key);
      return typeof value === "function" ? value.bind(list) : value;
    },
  });
}

const CLEANUP_ROW = /__cmcp_(stale|store_cleanup)_/;

test("#2322: the pre-fix alias shape throws the reported TypeError in a current widgets view", () => {
  const { node, store } = makeNode({ def: nestedFormatDef() });
  installNormalisingWidgetsView(node, store);
  const preFixAlias = { name: "format.__cmcp_store_cleanup_0", widgetId: "15:codec", onRemove() {} };
  assert.throws(
    () => node.widgets.push(preFixAlias),
    /Cannot set property widgetId of #<ModelBaseWidget> which has only a getter/,
  );
});

test("#2322: SaveVideo's orphan codec is reconciled in a current widgets view", () => {
  const def = nestedFormatDef();
  const { node, store } = makeNode({ def, extraWidgets: [{ name: "codec", dynamic: true }] });
  wrapGraphDynamicComboSetters({ _nodes: [node] });
  installNormalisingWidgetsView(node, store);
  assert.equal(store.has("15:codec"), true);

  const result = reconcileFreshDynamicWidgets(node, def);

  assert.deepEqual(result.failures, [], "no reconciliation failure, so panel_add_node does not roll back");
  assert.equal(node.widgets.some((widget) => CLEANUP_ROW.test(widget.name)), false, "no synthetic row is left on the node");
  assert.equal(node.widgets.some((widget) => widget.name === "codec"), false);
  assert.ok(node.widgets.some((widget) => widget.name === "format.codec"));
  // The alias kept ITS widgetId through normalisation, so the native removal
  // deleted the orphan's original key — not a key derived from the alias name.
  assert.equal(store.has("15:codec"), false);
  // …and the alias was never registered under its own name.
  assert.deepEqual([...store.keys()].filter((key) => key.includes("__cmcp_")), []);
});

test("#2322: rollback cleanup works in a current widgets view", () => {
  const def = nestedFormatDef();
  const { node, store } = makeNode({ def });
  wrapGraphDynamicComboSetters({ _nodes: [node] });
  installNormalisingWidgetsView(node, store);
  const result = reconcileFreshDynamicWidgets(node, def);
  const before = node.widgets.map((widget) => widget.name);

  assert.deepEqual(result.cleanupStore(), { cleaned: true });
  assert.equal(node.widgets.some((widget) => CLEANUP_ROW.test(widget.name)), false);
  assert.deepEqual(node.widgets.map((widget) => widget.name).filter((name) => !name.startsWith("format.")),
    before.filter((name) => !name.startsWith("format.")));
  assert.deepEqual([...store.keys()].filter((key) => key.includes("__cmcp_")), []);
});

test("#2322: a widgets view that refuses the alias never strands it, and rollback still returns", () => {
  const def = nestedFormatDef();
  const { node, store } = makeNode({ def, extraWidgets: [{ name: "codec", dynamic: true }] });
  wrapGraphDynamicComboSetters({ _nodes: [node] });
  installNormalisingWidgetsView(node, store, { refuse: true });

  const result = reconcileFreshDynamicWidgets(node, def);
  assert.ok(result.failures.some((failure) => failure.phase === "relocate"), "the refusal is reported as a failure");
  assert.equal(node.widgets.some((widget) => /__cmcp_store_cleanup_/.test(widget.name)), false);

  // The caller removes the node right after this. Before the fix the push here
  // threw past it, so the removal never ran and the node stayed on the canvas.
  let outcome;
  assert.doesNotThrow(() => { outcome = result.cleanupStore(); });
  assert.equal(outcome.cleaned, false);
  assert.match(String(outcome.error?.message), /refused the entry/);
  assert.equal(node.widgets.some((widget) => /__cmcp_store_cleanup_/.test(widget.name)), false);
});

for (const entry of ["add", "load"]) {
  test(`#2378: ${entry} preserves declared hidden codec and its active child`, () => {
    const def = nestedFormatDef({ hiddenCodec: true });
    const { node, store } = makeNode({
      def,
      extraWidgets: [{ name: "codec", dynamic: true, value: "h264", spec: def.input.optional.codec }],
    });
    const declared = node.widgets.filter(w => w.name === "codec" || w.name === "codec.encoding");
    assert.equal(declared.length, 2);
    const result = entry === "add" ? reconcileFreshDynamicWidgets(node, def) : reconcileGraphDynamicWidgets({ _nodes: [node] })[0];
    assert.deepEqual(result.relocated, []);
    for (const widget of declared) {
      assert.ok(node.widgets.includes(widget), widget.name);
      assert.ok([...store.keys()].some(key => key.endsWith(`:${widget.name}`)));
    }
    assert.deepEqual(describeOrphanDynamicWidgets({ _nodes: [node] }), []);
    assert.equal(nestedDynamicComboChildNames(def).has("codec"), false);
  });
}
