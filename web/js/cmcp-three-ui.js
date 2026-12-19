// three.js tab for the Agent Panel: the official three.js editor (local r187 copy,
// py/three_routes.py) in a window over the canvas, plus the agent commands
// (three_open / three_close / three_exec / three_look / three_select).
// Unlike the Blender tab the user can edit too: it is the real editor. The iframe
// is same-origin, so commands call its window.cmcpAgent
// (three_editor/r187/editor/js/cmcp-agent.js) directly.

const EDITOR_URL = "/comfyui_mcp_panel/three/r187/editor/index.html";
let win = null;
let saved = null;
let fitTimer = null;

function el(tag, style, text) {
  const e = document.createElement(tag);
  if (style) Object.assign(e.style, style);
  if (text != null) e.textContent = text;
  return e;
}

const MAX_ICON = '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.3"><rect x="1.5" y="1.5" width="9" height="9"/></svg>';
const RESTORE_ICON = '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.3"><rect x="1.5" y="3.5" width="7" height="7"/><path d="M3.5 3.5V1.5h7v7h-2"/></svg>';

function build() {
  win = el("div", {
    position: "fixed", right: "24px", bottom: "64px", width: "760px", height: "500px", zIndex: 9999,
    background: "#101114", border: "1px solid #3a3d44", borderRadius: "10px",
    boxShadow: "0 8px 28px rgba(0,0,0,.55)", overflow: "hidden", resize: "both",
    font: "12px system-ui, sans-serif", color: "#d8dae0", display: "none", flexDirection: "column",
  });
  win.id = "cmcp-three-window";
  const bar = el("div", { padding: "7px 10px", background: "#1b1d22", cursor: "move",
    display: "flex", alignItems: "center", gap: "8px", userSelect: "none" });
  const dot = el("span", { width: "8px", height: "8px", borderRadius: "50%", background: "#777" });
  const title = el("span", { flex: "1" }, "three.js editor · r187");
  const max = el("span", { cursor: "pointer", padding: "0 4px", display: "flex" });
  max.onclick = () => setMaximized(!saved);
  const close = el("span", { cursor: "pointer", padding: "0 4px" }, "✕");
  close.onclick = () => setOpen(false);
  bar.append(dot, title, max, close);
  bar.addEventListener("dblclick", (e) => { if (e.target !== max && e.target !== close) setMaximized(!saved); });
  const frame = el("iframe", { flex: "1 1 auto", width: "100%", border: "0", background: "#000" });
  frame.title = "three.js editor";
  // Escape typed inside the editor never reaches this page, so listen there too.
  frame.addEventListener("load", () => {
    dot.style.background = "#3fb950";
    frame.contentWindow.addEventListener("keydown", onEscape, true);
  });
  win.append(bar, frame);
  document.body.append(win);
  win._frame = frame; win._max = max; win._dot = dot;
  setMaxIcon();

  // The iframe swallows mouse events, so it ignores the pointer while dragging.
  let dx = 0, dy = 0, drag = false;
  bar.addEventListener("mousedown", (e) => {
    if (saved) return;
    drag = true; frame.style.pointerEvents = "none";
    const r = win.getBoundingClientRect(); dx = e.clientX - r.left; dy = e.clientY - r.top;
  });
  window.addEventListener("mousemove", (e) => {
    if (!drag) return;
    Object.assign(win.style, { left: `${e.clientX - dx}px`, top: `${e.clientY - dy}px`, right: "auto", bottom: "auto" });
  });
  window.addEventListener("mouseup", () => { drag = false; frame.style.pointerEvents = ""; });
  window.addEventListener("keydown", onEscape, true);
}

function onEscape(e) {
  if (e.key !== "Escape" || !saved) return;
  e.preventDefault(); e.stopPropagation();
  setMaximized(false);
}

function setMaxIcon() {
  win._max.innerHTML = saved ? RESTORE_ICON : MAX_ICON;
  win._max.title = saved ? "Restore to the previous size (Esc)" : "Maximize over the canvas";
}

// The free canvas area: ComfyUI's graph-canvas panel when a side panel splits
// the screen; otherwise the full-window canvas minus the icon bar and tab bar
// that sit on top of it.
function canvasRect() {
  const panel = document.querySelector(".graph-canvas-panel");
  if (panel) return panel.getBoundingClientRect();
  const c = (document.getElementById("graph-canvas") || document.body).getBoundingClientRect();
  const side = document.querySelector(".sidebar-item-group")?.closest("nav, aside")?.getBoundingClientRect();
  const tabs = document.querySelector(".workflow-tabs-container")?.getBoundingClientRect();
  const left = Math.max(c.left, side && side.left <= c.left + 1 ? side.right : c.left);
  const top = Math.max(c.top, tabs && tabs.top <= c.top + 1 ? tabs.bottom : c.top);
  return { left, top, width: c.right - left, height: c.bottom - top };
}

function fitCanvas() {
  const r = canvasRect();
  const next = { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` };
  if (Object.entries(next).some(([k, v]) => win.style[k] !== v)) Object.assign(win.style, next, { right: "auto", bottom: "auto" });
}

// Same behaviour as the Blender window: cover the graph canvas, restore exactly.
function setMaximized(on) {
  if (!win || on === !!saved) return;
  if (on) {
    saved = win.style.cssText;
    Object.assign(win.style, { resize: "none", borderRadius: "0" });
    fitCanvas();
    // Re-fit on window resize and when a ComfyUI side panel opens or closes
    // (that swaps the canvas-panel element without resizing the window).
    fitTimer = setInterval(fitCanvas, 250);
  } else {
    clearInterval(fitTimer);
    fitTimer = null;
    const display = win.style.display;
    win.style.cssText = saved;
    win.style.display = display;
    saved = null;
  }
  setMaxIcon();
}

export function setOpen(open) {
  if (!win) build();
  const show = open ?? win.style.display === "none";
  if (!show) setMaximized(false);
  // Load the editor on first open only; it keeps its own scene (IndexedDB autosave).
  if (show && !win._frame.src) win._frame.src = EDITOR_URL;
  win.style.display = show ? "flex" : "none";
  try { localStorage.setItem("cmcp-three-open", show ? "1" : "0"); } catch { /* private mode */ }
  // Tell the panel so its toolbar button shows this window as selected.
  window.dispatchEvent(new CustomEvent("cmcp-window", { detail: { id: "three", open: show } }));
  return show;
}

async function agent() {
  setOpen(true);
  const t0 = Date.now();
  while (Date.now() - t0 < 30000) {
    const a = win._frame.contentWindow?.cmcpAgent;
    if (a) return a;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("three.js editor did not load within 30 s");
}

/** Entry point for the monolith's `three_*` command branch. Image-bearing
 *  replies carry `image` (base64) + `mimeType`, like the Blender tab. */
export async function handleThreeCmd(msg) {
  switch (msg.cmd) {
    case "three_open": {
      const a = await agent();
      return { ok: true, open: true, scene: a.scene() };
    }
    case "three_close":
      setOpen(false);
      return { ok: true, open: false };
    case "three_exec":
      return (await agent()).exec(String(msg.code || ""), { withLook: msg.look !== false, maxSize: msg.max_size });
    case "three_look":
      return (await agent()).look(msg.max_size);
    case "three_select": {
      const names = Array.isArray(msg.names) ? msg.names : [msg.names].filter(Boolean);
      return (await agent()).select(names);
    }
    default:
      throw new Error(`unknown three.js command: ${msg.cmd}`);
  }
}

function restore() {
  try { if (localStorage.getItem("cmcp-three-open") === "1") setOpen(true); } catch { /* ignore */ }
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", restore);
  else restore();
}
