// On frontends with the old promotion store, two copies of one
// subgraph share the inner text widget. The host's widgets_values
// disappear during configure. A connected STRING input, however, is
// resolved per host in both the exported graph and the execution prompt.
const SOURCE = "PrimitiveStringMultiline";

function singleTextSource(def) {
  if (typeof def?.id !== "string" || !def.id || def.inputs?.length !== 1 ||
      !Array.isArray(def.links) || !Array.isArray(def.nodes)) return;
  const slot = def.inputs[0];
  if (slot?.name !== "text" || slot.type !== "STRING" || slot.linkIds?.length !== 1) return;
  const link = def.links.find(l => l?.id === slot.linkIds[0]);
  if (!link || link.origin_id !== -10 || link.origin_slot !== 0 || link.type !== "STRING") return;
  if (def.links.some(l => l !== link && (l?.id === link.id || l?.origin_id === -10))) return;
  const inner = def.nodes.find(n => n?.id === link.target_id);
  const input = inner?.inputs?.[link.target_slot];
  if (inner?.type !== "CLIPTextEncode" || !Array.isArray(inner.inputs) || input?.link !== link.id ||
      input.type !== "STRING" || input.name !== "text") return;
  return inner;
}

function promptOnHost(host, source) {
  if (host?.inputs?.length !== 1 || host.mode !== 0) return;
  const input = host.inputs[0];
  if (input?.type !== "STRING" || input.name !== "text" || input.link != null ||
      input.widget?.name !== "text") return;
  const proxy = host.properties?.proxyWidgets;
  if (proxy?.length && (proxy.length !== 1 || String(proxy[0]?.[0]) !== String(source.id) ||
      proxy[0]?.[1] !== "text")) return;
  const named = host.widgets_values_named;
  const values = host.widgets_values;
  if (values != null && (!Array.isArray(values) || values.length > 1)) return;
  if (named != null && (Object.keys(named).length !== 1 || typeof named.text !== "string")) return;
  if (named && values?.length && values[0] !== named.text) return;
  const text = named?.text ?? values?.[0];
  if (typeof text === "string") return text;
}

function highestId(graph, definitions) {
  let node = graph.last_node_id ?? 0;
  let link = graph.last_link_id ?? 0;
  for (const g of [graph, ...definitions]) {
    node = Math.max(node, g.state?.lastNodeId ?? 0);
    link = Math.max(link, g.state?.lastLinkId ?? 0);
    for (const n of g.nodes ?? []) node = Math.max(node, n.id);
    for (const l of g.links ?? []) link = Math.max(link, Array.isArray(l) ? l[0] : l.id);
  }
  return { node, link };
}

// Adapt only a private import or fresh disk snapshot. Never edit a
// running graph, the source file, a definition or an existing link.
export function preserveLegacyPromptInputs(graph, stores, liteGraph) {
  const defs = graph?.definitions?.subgraphs;
  if (!Array.isArray(defs) || !defs.length || graph.version !== 0.4 ||
      !Array.isArray(graph.links) || !Array.isArray(graph.nodes) ||
      typeof stores("promotion")?.promote !== "function" || stores("previewExposure")) return [];

  const seenTypes = new Set();
  const sources = new Map();
  for (const def of defs) {
    if (!def || seenTypes.has(def.id)) return [];
    seenTypes.add(def.id);
    const source = singleTextSource(def);
    if (source) sources.set(def.id, source);
  }
  if (!sources.size) return [];
  const occupied = new Set(graph.links.map(l => String(Array.isArray(l) ? l[3] : l?.target_id)));
  const seen = new Set();
  const groups = new Map();
  for (const host of graph.nodes) {
    const key = String(host?.id);
    if (seen.has(key)) return [];
    seen.add(key);
    const source = sources.get(host?.type);
    if (!source || occupied.has(key) || !Number.isSafeInteger(host.id)) continue;
    const text = promptOnHost(host, source);
    if (text === undefined) continue;
    if (!groups.has(host.type)) groups.set(host.type, []);
    groups.get(host.type).push({ host, text });
  }
  // Adapt only repeated hosts with evidence of distinct saved overrides.
  const edits = [...groups.values()].filter(group => group.some(e => e.text !== group[0].text)).flat();
  if (!edits.length) return [];
  if (typeof liteGraph?.registered_node_types?.[SOURCE] !== "function") {
    throw new Error("This frontend shares prompts and has no PrimitiveStringMultiline to keep them separate. The graph was not converted.");
  }
  const ids = highestId(graph, defs);
  if (ids.link < 0 || !Number.isSafeInteger(ids.node + edits.length) || !Number.isSafeInteger(ids.link + edits.length)) {
    throw new Error("Cannot assign unique IDs to the separate prompt inputs. The graph was not converted.");
  }

  // Put the added text nodes in their own column outside the existing graph.
  let x = Infinity;
  let y = Infinity;
  for (const n of graph.nodes) {
    if (Number.isFinite(n.pos?.[0])) x = Math.min(x, n.pos[0]);
    if (Number.isFinite(n.pos?.[1])) y = Math.min(y, n.pos[1]);
  }
  x = (Number.isFinite(x) ? x : 0) - 400;
  y = Number.isFinite(y) ? y : 0;
  const inputs = [];
  for (const { host, text } of edits) {
    const id = ++ids.node;
    const link = ++ids.link;
    graph.nodes.push({
      id, type: SOURCE, pos: [x, y], size: [340, 180], flags: {}, order: graph.nodes.length, mode: 0,
      inputs: [{ name: "value", type: "STRING", widget: { name: "value" }, link: null }],
      outputs: [{ name: "STRING", type: "STRING", links: [link] }],
      properties: {}, widgets_values: [text],
    });
    graph.links.push([link, id, 0, host.id, 0, "STRING"]);
    host.inputs[0].link = link;
    host.widgets_values = [];
    delete host.widgets_values_named;
    inputs.push({ host_node_id: host.id, node_id: id, text, link });
    y += 260;
  }
  graph.last_node_id = ids.node;
  graph.last_link_id = ids.link;
  return inputs;
}

export function legacyPromptInputReply(inputs) {
  return inputs.length ? {
    legacy_prompt_inputs: inputs.map(({ host_node_id, node_id }) => ({
      host_node_id, input: "text", node_id, widget: "value",
    })),
    legacy_prompt_note: "This frontend shares the prompt across copies. Each saved prompt now has a separate visible text input. Edit the listed node_id and widget. Saving will include the new nodes.",
  } : {};
}

// Configuration can drop an input even when the node itself survived.
// Never claim separate prompts on the strength of the requested graph.
export function legacyPromptInputsMatch(inputs, root) {
  try {
    return inputs.every(({ host_node_id, node_id, text, link }) => {
      const host = root.getNodeById(host_node_id);
      const source = root.getNodeById(node_id);
      const wire = root.getLink?.(link) ?? root.links?.get?.(link) ?? root.links?.[link];
      return !!host?.subgraph && host.inputs[0].name === "text" && host.inputs[0].link === link &&
        source?.type === SOURCE && source.widgets.find(w => w.name === "value")?.value === text &&
        source.inputs[0].link == null && source.outputs[0].links.includes(link) &&
        wire?.origin_id === node_id && wire.origin_slot === 0 &&
        wire.target_id === host_node_id && wire.target_slot === 0 && wire.type === "STRING";
    });
  } catch {
    return false;
  }
}

// workflow_open compares the entire requested snapshot to the configured
// graph. Express the affected definitions in the older serialized form
// before loading. Leave the open comparison and the disk baseline intact.
export function prepareLegacyPromptOpen(graph, stores, liteGraph) {
  const inputs = preserveLegacyPromptInputs(graph, stores, liteGraph);
  if (!inputs.length) return inputs;
  const owners = new Set(inputs.map(i => i.host_node_id));
  const types = new Set(graph.nodes.filter(n => owners.has(n.id)).map(n => n.type));
  for (const def of graph.definitions.subgraphs) {
    if (!types.has(def.id)) continue;
    const inner = singleTextSource(def);
    if (!inner) continue;
    // The root and its definitions serialize shared allocation counters.
    if (def.state) {
      def.state.lastNodeId = graph.last_node_id;
      def.state.lastLinkId = graph.last_link_id;
    }
    const named = inner.widgets_values_named;
    if (named && Object.keys(named).length === 1 && typeof named.text === "string" &&
        inner.widgets_values?.length === 1 && named.text === inner.widgets_values[0]) {
      delete inner.widgets_values_named;
    }
    // 1.61 can save text before clip. The older core node always puts
    // the unwired CLIP slot first. Move the intact text link with its slot.
    const [text, clip] = inner.inputs;
    const link = def.links.find(l => l.id === def.inputs[0].linkIds[0]);
    if (inner.inputs.length === 2 && text.name === "text" && clip?.name === "clip" &&
        clip.type === "CLIP" && clip.link == null && link.target_slot === 0 &&
        !def.links.some(l => l.target_id === inner.id && l !== link)) {
      inner.inputs.reverse();
      link.target_slot = 1;
    }
  }
  return inputs;
}
