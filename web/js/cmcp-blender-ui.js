// Blender tab for the Agent Panel: a watch-only live viewport window plus the
// agent commands (blender_open / blender_close / blender_exec / blender_look /
// blender_select). Server side: py/blender_routes.py, which talks to the
// "MCP for Blender" add-on socket. The agent drives Blender; the user watches.
//
// ComfyUI auto-loads this file (so the toolbar button exists before any agent
// command), and the panel monolith dynamic-imports it for blender_* commands —
// same URL, so both get the same module instance.

const BASE = "/comfyui_mcp_panel/blender";
const FPS = 5;
let win = null;
let timer = null;
let busy = false;

function el(tag, style, text) {
  const e = document.createElement(tag);
  if (style) Object.assign(e.style, style);
  if (text != null) e.textContent = text;
  return e;
}

function build() {
  win = el("div", {
    position: "fixed", right: "24px", bottom: "64px", width: "520px", zIndex: 9999,
    background: "#101114", border: "1px solid #3a3d44", borderRadius: "10px",
    boxShadow: "0 8px 28px rgba(0,0,0,.55)", overflow: "hidden", resize: "both",
    font: "12px system-ui, sans-serif", color: "#d8dae0", display: "none", flexDirection: "column",
  });
  win.id = "cmcp-blender-window";
  const bar = el("div", { padding: "7px 10px", background: "#1b1d22", cursor: "move",
    display: "flex", alignItems: "center", gap: "8px", userSelect: "none" });
  const dot = el("span", { width: "8px", height: "8px", borderRadius: "50%", background: "#777" });
  const title = el("span", { flex: "1" }, "Blender · live viewport");
  const tag = el("span", { opacity: ".6" }, "watch-only");
  const max = el("span", { cursor: "pointer", padding: "0 4px", display: "flex" });
  max.onclick = () => setMaximized(!saved);
  const close = el("span", { cursor: "pointer", padding: "0 4px" }, "✕");
  close.onclick = () => setOpen(false);
  bar.append(dot, title, tag, max, close);
  bar.addEventListener("dblclick", (e) => { if (e.target !== max && e.target !== close) setMaximized(!saved); });
  const img = el("img", { width: "100%", display: "block", background: "#000", minHeight: "140px",
    flex: "1 1 auto", objectFit: "contain" });
  img.alt = "Blender viewport";
  const status = el("div", { padding: "5px 10px", opacity: ".85", whiteSpace: "nowrap",
    overflow: "hidden", textOverflow: "ellipsis" }, "connecting…");
  win.append(bar, img, status);
  document.body.append(win);
  win._max = max;
  setMaxIcon();

  let dx = 0, dy = 0, drag = false;
  bar.addEventListener("mousedown", (e) => {
    if (saved) return;
    drag = true; const r = win.getBoundingClientRect(); dx = e.clientX - r.left; dy = e.clientY - r.top;
  });
  window.addEventListener("mousemove", (e) => {
    if (!drag) return;
    Object.assign(win.style, { left: `${e.clientX - dx}px`, top: `${e.clientY - dy}px`, right: "auto", bottom: "auto" });
  });
  window.addEventListener("mouseup", () => { drag = false; });
  // Escape restores a maximized window; capture phase so the same press doesn't
  // also close the side panel underneath.
  window.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !saved) return;
    e.preventDefault(); e.stopPropagation();
    setMaximized(false);
  }, true);
  win._img = img; win._status = status; win._dot = dot;
}

// Maximize = cover ComfyUI's graph canvas area (not its top bar or sidebars).
// `saved` holds the window's inline style from before maximizing, so restore
// returns it to the exact size and position it had, dragged or resized.
let saved = null;
let fitTimer = null;

const MAX_ICON = '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.3"><rect x="1.5" y="1.5" width="9" height="9"/></svg>';
const RESTORE_ICON = '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.3"><rect x="1.5" y="3.5" width="7" height="7"/><path d="M3.5 3.5V1.5h7v7h-2"/></svg>';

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

function setStatus(text, online) {
  if (!win) return;
  win._status.textContent = text;
  if (online != null) win._dot.style.background = online ? "#3fb950" : "#d29922";
}

async function tick() {
  if (busy || !win || win.style.display === "none") return;
  busy = true;
  try {
    const r = await fetch(`${BASE}/frame.jpg?t=${Date.now()}`, { cache: "no-store" });
    if (r.ok) {
      const url = URL.createObjectURL(await r.blob());
      const old = win._img.src;
      win._img.src = url;
      if (old.startsWith("blob:")) URL.revokeObjectURL(old);
      if (!win._agentNote) setStatus(`live · ${new Date().toLocaleTimeString()}`, true);
    } else {
      const j = await r.json().catch(() => ({}));
      setStatus(`Blender offline — open Blender with the "MCP for Blender" add-on running (${j.error || r.status})`, false);
    }
  } catch (e) {
    setStatus(`Blender offline: ${e}`, false);
  } finally {
    busy = false;
  }
}

export function setOpen(open) {
  if (!win) build();
  const show = open ?? win.style.display === "none";
  if (!show) setMaximized(false);
  win.style.display = show ? "flex" : "none";
  clearInterval(timer);
  if (show) { timer = setInterval(tick, 1000 / FPS); tick(); }
  try { localStorage.setItem("cmcp-blender-open", show ? "1" : "0"); } catch { /* private mode */ }
  // Tell the panel so its toolbar button shows this window as selected.
  window.dispatchEvent(new CustomEvent("cmcp-window", { detail: { id: "blender", open: show } }));
  return show;
}

// Visible "the agent did something" flash, the Blender counterpart of the
// CivitAI tab's green highlight glow.
function flash(note) {
  if (!win) return;
  win._agentNote = true;
  setStatus(`agent: ${note}`, true);
  win.style.boxShadow = "0 0 0 2px #3fb950, 0 8px 28px rgba(0,0,0,.55)";
  setTimeout(() => {
    if (!win) return;
    win.style.boxShadow = "0 8px 28px rgba(0,0,0,.55)";
    win._agentNote = false;
  }, 2500);
}

async function post(path, body) {
  const r = await fetch(`${BASE}/${path}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}),
  });
  const j = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
  if (!r.ok || j.ok === false) throw new Error(j.error || `Blender ${path} failed (HTTP ${r.status})`);
  return j;
}

/** Entry point for the monolith's `blender_*` command branch. Returns a plain
 *  object; image-bearing replies carry `image` (base64) + `mimeType`. */
export async function handleBlenderCmd(msg) {
  switch (msg.cmd) {
    case "blender_open": {
      setOpen(true);
      const s = await fetch(`${BASE}/status`).then((r) => r.json()).catch((e) => ({ online: false, error: String(e) }));
      return { ok: true, open: true, ...s };
    }
    case "blender_close":
      setOpen(false);
      return { ok: true, open: false };
    case "blender_exec": {
      setOpen(true);
      flash("running code…");
      const j = await post("exec", { code: String(msg.code || ""), look: msg.look !== false, max_size: msg.max_size });
      flash("ran code");
      return j;
    }
    case "blender_look": {
      setOpen(true);
      return post("look", { max_size: msg.max_size });
    }
    case "blender_select": {
      setOpen(true);
      const names = Array.isArray(msg.names) ? msg.names : [msg.names].filter(Boolean);
      flash(`pointing at ${names.join(", ")}`);
      return post("select", { names });
    }
    default:
      throw new Error(`unknown Blender command: ${msg.cmd}`);
  }
}

// The toolbar's Blender button (comfyui-mcp-panel.js) opens this window; here we
// only restore it if it was open when the page last closed.
function mountButton() {
  try { if (localStorage.getItem("cmcp-blender-open") === "1") setOpen(true); } catch { /* ignore */ }
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mountButton);
  else mountButton();
}
