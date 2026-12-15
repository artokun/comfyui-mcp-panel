// A read-only minimap of a message's saved workflow. The drawing is independent
// of the live graph, including when replaying imported history. Never configure a
// node, fetch an asset or expose widget values to make a preview.
const MAX_NODES = 256;
const MAX_LINKS = 1024;

function validId(id) {
  return (typeof id === "string" && id.length > 0 && id.length <= 128) || Number.isFinite(id);
}

export function canPreviewWorkflow(snapshot) {
  const nodes = snapshot?.nodes;
  return Array.isArray(nodes) && nodes.length > 0 && nodes.length <= MAX_NODES &&
    nodes.every((n) => validId(n?.id) &&
      validPosition(n.pos?.[0]) && validPosition(n.pos?.[1]));
}

function validPosition(v) {
  return Number.isFinite(v) && Math.abs(v) <= 1e7;
}

function size(v, fallback) {
  return validPosition(v) && v > 0 ? v : fallback;
}

// Called on first expansion only. Both LiteGraph link tuples and serialized
// workflow v1 link records occur in saved histories.
export function drawWorkflowPreview(snapshot, title) {
  if (!canPreviewWorkflow(snapshot)) return null;
  const element = (tag, attrs = {}) => {
    const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
    return el;
  };
  const nodes = new Map();
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const n of snapshot.nodes) {
    const [x, y] = [n.pos[0], n.pos[1]];
    const w = size(n.size?.[0], 180);
    const h = n.flags?.collapsed ? 30 : size(n.size?.[1], 90);
    const name = typeof n.type === "string" ? n.type.slice(0, 80) : "";
    nodes.set(String(n.id), { x, y, w, h, name });
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x + w);
    bottom = Math.max(bottom, y + h);
  }

  const width = right - left;
  const height = bottom - top;
  const pad = Math.max(width, height, 100) * 0.045;
  const svg = element("svg", {
    class: "cmcp-workflow-map",
    role: "img",
    "aria-label": title,
    viewBox: `${left - pad} ${top - pad} ${width + 2 * pad} ${height + 2 * pad}`,
  });
  if (Array.isArray(snapshot.links)) {
    for (const link of snapshot.links.slice(0, MAX_LINKS)) {
      const from = Array.isArray(link) ? link[1] : link?.origin_id;
      const to = Array.isArray(link) ? link[3] : link?.target_id;
      if (!validId(from) || !validId(to)) continue;
      const a = nodes.get(String(from));
      const b = nodes.get(String(to));
      if (!a || !b) continue;
      const x = a.x + a.w;
      const y = a.y + a.h / 2;
      const endY = b.y + b.h / 2;
      const bend = Math.abs(b.x - x) / 2;
      svg.appendChild(element("path", { d: `M${x} ${y} C${x + bend} ${y} ${b.x - bend} ${endY} ${b.x} ${endY}` }));
    }
  }
  // Fit the identifier inside the body at a nominal 300 × 128 preview.
  // Compact or collapsed nodes retain the same full hover title.
  const fontSize = Math.max(width / 300, height / 128) * 10;
  for (const [id, { x, y, w, h, name }] of nodes) {
    const group = element("g");
    const tip = element("title");
    tip.textContent = `#${id} ${name}`;
    const header = Math.min(32, h / 3);
    const body = element("rect", { x, y, width: w, height: h, rx: 9 });
    const bar = element("rect", { x, y, width: w, height: header, rx: 6, class: "cmcp-node-bar" });
    group.append(tip, body, bar);
    if (/^\d+$/.test(id) && (id.length + 2) * fontSize * 0.7 <= w && fontSize * 1.25 <= h - header) {
      const text = element("text", { x: x + w / 2, y: y + (h + header) / 2, "font-size": fontSize });
      text.textContent = `#${id}`;
      group.appendChild(text);
    }
    svg.appendChild(group);
  }
  return svg;
}
