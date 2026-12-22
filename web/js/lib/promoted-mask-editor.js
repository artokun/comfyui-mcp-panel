// #435: MaskEditor normally reads the shared LoadImage definition even when
// the selected subgraph instance supplies a different file at queue time.
import { addComboOption, parseAnnotatedFilepath } from "./input-asset.js";
import { applyWidgetWrite, promotedValueScope, resolvePromotedInnerTarget } from "./widget-write.js";

function inputImage(value) {
  if (typeof value !== "string") return null;
  const { name, type } = parseAnnotatedFilepath(value);
  if (type !== "input" || /[\\:\0]/.test(name)) return null;
  const parts = name.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return null;
  return { filename: parts.pop(), subfolder: parts.join("/"), type };
}

// The native editor reads the image ref and widget, paints a temporary
// preview and sets the widget after uploading. Give it a private target.
// A non-UUID subgraph and no root ID keep it out of both ComfyUI's node
// output cache and widget store. Opening and cancelling never edit a node.
function editorTarget(value, image, save) {
  const widget = {
    name: "image",
    get value() { return value; },
    set value(next) {
      if (next === value) return;
      save(next);
      value = next;
    },
  };
  return {
    id: "detached",
    type: "LoadImage",
    graph: { isRootGraph: false, id: "panel-mask", rootGraph: {}, setDirtyCanvas() {} },
    properties: {},
    previewMediaType: "image",
    images: [image],
    widgets: [widget],
  };
}

export function createPromotedMaskEditor({ resolveSource, getContext, onUnconfirmed, onUnavailable }) {
  const bindings = new WeakMap();
  let element;
  let visit;
  let unsubscribe;

  function leave() {
    visit = null;
    unsubscribe?.();
    unsubscribe = null;
  }

  function resolve(host, name) {
    const { target } = resolvePromotedInnerTarget(host, name, resolveSource);
    if (target?.node?.type !== "LoadImage" || target.widget?.name !== "image" ||
        target.input?.link != null || !target.parentWidget ||
        promotedValueScope(host, target.input) !== "instance") return null;
    return target;
  }

  function liveTarget(opened, entry, inner) {
    if (!opened || opened !== visit) return null;
    const { host, binding } = opened;
    const { canvas, graph, rootGraph } = getContext();
    if (canvas !== binding.canvas || rootGraph !== binding.root || host.graph !== rootGraph ||
        graph !== host.subgraph || rootGraph.getNodeById(host.id) !== host ||
        graph.getNodeById(inner.id) !== inner || binding.images.get(inner) !== entry) return null;
    const target = resolve(host, entry.name);
    return target?.node === inner && target.input === entry.input ? target : null;
  }

  function bindEditor(request, opened, entry, inner) {
    const { host, binding } = opened;
    const value = liveTarget(opened, entry, inner)?.parentWidget.value;
    const image = inputImage(value);
    if (!image) return false;
    const node = editorTarget(value, image, (saved) => {
      try {
        // The user may have switched workflows, rewired the promotion, or
        // chosen a new image while painting or waiting for the upload.
        const current = liveTarget(opened, entry, inner);
        if (!current || current.parentWidget.value !== value || !inputImage(saved)) {
          return onUnconfirmed(saved);
        }
        // The editor's upload completed more recently than the combo list.
        addComboOption(current.widget, saved);
        const root = binding.root;
        const set = applyWidgetWrite(host, entry.name, saved, {
          resolveSource,
          canvas: binding.canvas,
          promotedResolution: { promoted: true, target: current },
          beforeChange: () => root.beforeChange(),
          afterChange: () => root.afterChange(),
          setDirty: () => root.setDirtyCanvas(true, true),
        });
        if (set.value === saved && set.promoted_from?.value_scope === "instance") return;
      } catch {
        // An upload cannot be rolled back. Surface the filename for recovery.
      }
      onUnconfirmed(saved);
    });
    request.props = { ...request.props, node };
    return true;
  }

  function open({ detail }) {
    leave();
    const host = detail?.fromNode;
    const binding = bindings.get(host);
    if (!binding || host.subgraph !== detail.subgraph || binding.root !== detail.closingGraph) return;
    const opened = { host, binding };
    visit = opened;
    // Observe dialog requests only while inside the exact host that was
    // edited. All other nodes and dialogs use their original target.
    unsubscribe = binding.dialog.$onAction(({ name, args }) => {
      if (name !== "showDialog" || args[0]?.key !== "global-mask-editor") return;
      const inner = args[0].props?.node;
      const entry = binding.images.get(inner);
      if (!entry) return;
      try {
        if (bindEditor(args[0], opened, entry, inner)) return;
      } catch {
        // The frontend can replace a widget or its graph between events.
      }
      onUnavailable();
    }, true);
  }

  return function remember({ host, name, value, canvas, dialog, rootGraph }) {
    const el = canvas?.canvas;
    if (!el?.addEventListener || typeof dialog?.$onAction !== "function" ||
        !inputImage(value) || host?.graph !== rootGraph) return false;
    const target = resolve(host, name);
    if (!target || target.parentWidget.value !== value) return false;
    if (el !== element) {
      leave();
      element?.removeEventListener("litegraph:set-graph", leave);
      element?.removeEventListener("subgraph-opened", open);
      element = el;
      el.addEventListener("litegraph:set-graph", leave);
      el.addEventListener("subgraph-opened", open);
    }
    let binding = bindings.get(host);
    if (!binding || binding.canvas !== canvas || binding.dialog !== dialog || binding.root !== rootGraph) {
      binding = { canvas, dialog, root: rootGraph, images: new WeakMap() };
      bindings.set(host, binding);
    }
    binding.images.set(target.node, { name, input: target.input });
    return true;
  };
}
