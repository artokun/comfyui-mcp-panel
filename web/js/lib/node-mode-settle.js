/**
 * #2262 — a node mode that rgthree changes back after the write.
 *
 * `graph_set_node_mode` reads `node.mode` back right after assigning it, which
 * catches a `mode` accessor that refuses the value. It cannot catch a later
 * rewrite. rgthree's "Mute / Bypass Relay" re-runs `stabilize()` every 500 ms and
 * pushes the mode it derives from its own inputs into the connected "Mute / Bypass
 * Repeater", which repeats it onto every node linked into it. A write to the
 * repeater, or to a node it controls, therefore reads back as applied and is
 * undone a moment later. The reporter's tool result said `bypass` while the
 * next outline said `mute`.
 *
 * The panel does not fight the relay: it is doing what the user wired it to do.
 * It waits briefly and reports the mode the node holds after that wait. The wait
 * is one frame plus a short settle, or slightly more than one relay period when a
 * relay is close enough in the graph to be driving this node.
 */

export const NODE_MODE_REPEATER_TYPE = "Mute / Bypass Repeater (rgthree)";
export const NODE_MODE_RELAY_TYPE = "Mute / Bypass Relay (rgthree)";

/** rgthree's relay re-stabilizes on a 500 ms timer (node_mode_relay.ts). */
export const RELAY_STABILIZE_PERIOD_MS = 500;
/** Settle used when no relay is near: one frame plus this. */
export const BASE_MODE_SETTLE_MS = 50;
/** Settle used when a relay is near: one full relay period plus margin. */
export const RELAY_MODE_SETTLE_MS = RELAY_STABILIZE_PERIOD_MS + 150;

function typeOf(node) {
  if (typeof node?.type === "string" && node.type) return node.type;
  if (typeof node?.comfyClass === "string" && node.comfyClass) return node.comfyClass;
  return "";
}

function linkById(graph, id) {
  if (id == null) return null;
  try {
    if (typeof graph?.getLink === "function") {
      const l = graph.getLink(id);
      if (l) return l;
    }
    const links = graph?.links;
    if (links instanceof Map) return links.get(id) ?? null;
    return links?.[id] ?? null;
  } catch {
    return null;
  }
}

function nodeById(graph, id) {
  if (id == null) return null;
  try {
    return graph?.getNodeById?.(id) ?? null;
  } catch {
    return null;
  }
}

/** Nodes linked to `node` on either side. Best effort: never throws. */
function neighbours(graph, node) {
  const out = [];
  try {
    for (const input of node?.inputs ?? []) {
      const link = linkById(graph, input?.link);
      const other = nodeById(graph, link?.origin_id);
      if (other) out.push(other);
    }
    for (const output of node?.outputs ?? []) {
      for (const linkId of output?.links ?? []) {
        const link = linkById(graph, linkId);
        const other = nodeById(graph, link?.target_id);
        if (other) out.push(other);
      }
    }
  } catch {
    /* a diagnostic must not fail the write */
  }
  return out;
}

/**
 * rgthree mode controllers within two links of `node`: the node itself if it
 * is one, a repeater it feeds, and a relay feeding that repeater.
 *
 * @returns {{ relays: object[], repeaters: object[] }}
 */
export function findRgthreeModeControllers(graph, node) {
  const relays = new Map();
  const repeaters = new Map();
  const seen = new Set([node]);
  const note = (n) => {
    const type = typeOf(n);
    if (type === NODE_MODE_RELAY_TYPE) relays.set(n.id, n);
    else if (type === NODE_MODE_REPEATER_TYPE) repeaters.set(n.id, n);
  };
  note(node);
  let frontier = [node];
  for (let depth = 0; depth < 2; depth++) {
    const next = [];
    for (const n of frontier) {
      for (const other of neighbours(graph, n)) {
        if (seen.has(other)) continue;
        seen.add(other);
        note(other);
        next.push(other);
      }
    }
    frontier = next;
  }
  return { relays: [...relays.values()], repeaters: [...repeaters.values()] };
}

/** How long to wait before the final read-back. */
export function modeSettleDelayMs(controllers) {
  return controllers?.relays?.length ? RELAY_MODE_SETTLE_MS : BASE_MODE_SETTLE_MS;
}

function defaultNextFrame() {
  return new Promise((resolve) => {
    if (typeof globalThis.requestAnimationFrame === "function") {
      globalThis.requestAnimationFrame(() => resolve());
    } else {
      setTimeout(resolve, 16);
    }
  });
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Wait one frame plus `delayMs`, then read the node's mode. `nextFrame` and
 * `sleep` are injectable for tests.
 */
export async function readSettledNodeMode(node, { delayMs = BASE_MODE_SETTLE_MS, nextFrame = defaultNextFrame, sleep = defaultSleep } = {}) {
  await nextFrame();
  if (delayMs > 0) await sleep(delayMs);
  return typeof node?.mode === "number" ? node.mode : 0;
}

function label(n) {
  const title = typeof n?.title === "string" && n.title ? n.title : typeOf(n) || "node";
  return `${n?.id} (${title})`;
}

/**
 * The `reason` for a write that held at first and was changed back.
 */
export function describeModeReversion({ node, requested, observed, controllers, waitedMs }) {
  const who = label(node);
  let cause;
  if (controllers?.relays?.length) {
    cause =
      `rgthree Mute / Bypass Relay ${controllers.relays.map(label).join(", ")} sets this mode from its own inputs ` +
      `every ${RELAY_STABILIZE_PERIOD_MS} ms` +
      (controllers.repeaters.length ? ` through repeater ${controllers.repeaters.map(label).join(", ")}` : "") +
      `. Change the mode of the relay's input nodes, or disconnect the relay, instead of this node`;
  } else if (controllers?.repeaters?.length) {
    cause =
      `rgthree Mute / Bypass Repeater ${controllers.repeaters.map(label).join(", ")} is linked to this node and ` +
      `repeats its own mode onto it. Set the repeater's mode instead`;
  } else {
    cause = `something on the canvas (a node pack or a frontend hook) changed it back. Check the node on the canvas (panel_screenshot)`;
  }
  return (
    `Node ${who} accepted mode "${requested}" but read "${observed}" about ${waitedMs} ms later: ${cause}. ` +
    `The node is NOT in the requested mode.`
  );
}
