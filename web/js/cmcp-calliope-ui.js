// Calliope in the side panel. While it runs, it takes over the canvas area beside the
// chat, and the panel's agent works in it: Calliope's own chat is hidden and its
// requests come here. When it isn't running, a drawer installs or starts it through
// comfyui-mcp: a node pack that installed programs itself would be refused by the registry.

import { isImeComposing } from "./lib/ime.js";
import { tr } from "./lib/i18n.js";
import {
  CALLIOPE_HOME, calliopeAddress, calliopeAddresses, calliopeChanged, calliopeChatContext, callCalliope, findCalliope, listCalliopeTools, readCalliopePicture,
} from "./lib/calliope.js";

const ADDRESS_KEY = "comfyui-mcp.calliope.address";
const PATH_KEY = "comfyui-mcp.calliope.path";
const READY_MS = 12000;
const SETTLE_MS = 600;
const STEPS = ["download", "install", "start"];
const stepText = (step) => ({
  download: tr("calliope.step_download", "Download"),
  install: tr("calliope.step_install", "Install"),
  start: tr("calliope.step_start", "Start"),
})[step];

// Calliope's colours, taken from ComfyUI's current theme.
const THEME = {
  "--bg-primary": "var(--p-surface-950, var(--comfy-input-bg, #111))",
  "--bg-surface": "var(--p-content-background, var(--comfy-menu-bg, #18181b))",
  "--bg-elevated": "color-mix(in srgb, var(--p-text-color, #fafafa) 8%, var(--p-content-background, #18181b))",
  "--border": "var(--p-content-border-color, #3f3f46)",
  "--text-primary": "var(--p-text-color, #fafafa)",
  "--text-secondary": "color-mix(in srgb, var(--p-text-color, #fafafa) 72%, var(--p-content-background, #18181b))",
  "--text-muted": "var(--p-text-muted-color, #a1a1aa)",
  "--accent": "color-mix(in srgb, var(--primary-background, #0b8ce9) 82%, #000)",
  "--accent-hover": "color-mix(in srgb, var(--primary-background, #0b8ce9) 70%, #000)",
  "--accent-glow": "color-mix(in srgb, var(--primary-background, #0b8ce9) 25%, transparent)",
};

let styled = false;
function injectStyle() {
  if (styled) return;
  styled = true;
  const style = document.createElement("style");
  style.textContent = `
.cmcp-cal { display: flex; flex-direction: column; gap: .75rem; padding: .4rem; font-size: var(--cmcp-fs, .8125rem); line-height: 1.45; }
.cmcp-cal p { margin: 0; overflow-wrap: anywhere; }
.cmcp-cal-muted { color: var(--p-text-muted-color, #a1a1aa); }
.cmcp-cal-row { display: flex; flex-wrap: wrap; gap: .4rem; }
.cmcp-cal .cmcp-btn:not(.cmcp-btn-primary) { background: color-mix(in srgb, currentColor 12%, transparent); color: inherit; }
.cmcp-cal-steps { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: .5rem; }
.cmcp-cal-steps li { display: flex; align-items: center; gap: .5rem; color: var(--p-text-muted-color, #a1a1aa); }
.cmcp-cal-steps li[data-state="now"], .cmcp-cal-steps li[data-state="done"] { color: inherit; }
.cmcp-cal-steps li[data-state="done"] .pi { color: #4ade80; }
.cmcp-cal-steps li[data-state="failed"] .pi { color: #f87171; }
.cmcp-cal-error { margin: 0; padding: .5rem; max-height: 10rem; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere;
  border-radius: 6px; background: color-mix(in srgb, currentColor 8%, transparent); font-size: .75rem; }
.cmcp-cal-address { display: flex; flex-direction: column; gap: .3rem; }
.cmcp-cal-address input { width: 100%; box-sizing: border-box; padding: .4rem .55rem; border-radius: 6px;
  border: 1px solid var(--p-content-border-color, #3f3f46); background: var(--p-inputtext-background, #18181b); color: inherit; font: inherit; }
.cmcp-cal-frame { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; background: var(--p-content-background, #18181b); }
`;
  document.head.appendChild(style);
}

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};
const button = (text, onClick, primary = false) => {
  const b = el("button", primary ? "cmcp-btn cmcp-btn-primary" : "cmcp-btn", text);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
};
const stored = (area, key) => { try { return area().getItem(key); } catch { return null; } };
const store = (area, key, value) => { try { area().setItem(key, value); } catch { /* lasts until reload */ } };
const local = () => localStorage;
const session = () => sessionStorage;

export function createCalliopeContent(ctx, shell) {
  injectStyle();
  const addresses = calliopeAddresses(location.hostname);
  let address = calliopeAddress(stored(local, ADDRESS_KEY));
  let latest = 0; // only the newest check may draw
  let frame = null;
  let frameOrigin = null;
  let ready = false;
  let context = null;
  let failed = null; // why Calliope isn't on screen, for the agent
  let guided = false; // the agent has had Calliope's guide since it opened
  const waiting = new Set();

  const root = el("div", "cmcp-cal");
  root.setAttribute("aria-live", "polite");

  // ── waiting on the page ─────────────────────────────────────────────────────
  const changed = () => { for (const w of [...waiting]) w(); };
  function until(test, ms) {
    return new Promise((resolve) => {
      const done = (ok) => { clearTimeout(timer); waiting.delete(look); resolve(ok); };
      const look = () => { if (test()) done(true); };
      const timer = setTimeout(() => done(false), ms);
      waiting.add(look);
      look();
    });
  }

  // ── the page ────────────────────────────────────────────────────────────────
  const post = (type, data) => frame?.contentWindow?.postMessage({ type: `calliope:${type}`, ...data }, frameOrigin);

  function sendTheme() {
    const probe = el("span");
    shell.modal.append(probe);
    const vars = {};
    for (const [name, value] of Object.entries(THEME)) {
      probe.style.color = value;
      vars[name] = getComputedStyle(probe).color;
    }
    vars["--font-body"] = vars["--font-display"] = getComputedStyle(shell.modal).fontFamily;
    probe.remove();
    post("theme", { vars });
  }

  function onMessage(event) {
    if (!frame || event.source !== frame.contentWindow || event.origin !== frameOrigin) return;
    const { type, ...msg } = event.data ?? {};
    if (type === "calliope:ready") {
      ready = true;
      sendTheme();
    }
    if (msg.context && typeof msg.context.path === "string") {
      context = msg.context;
      store(session, PATH_KEY, context.path);
    }
    if (type === "calliope:ask" && typeof msg.text === "string") {
      ctx.askAgent(`In Calliope: ${msg.text}`, { draft: msg.draft === true });
    }
    changed();
  }

  function dropFrame() {
    frame?.remove();
    guided = false;
    frame = null;
    ready = false;
    context = null;
  }

  function showFrame(found) {
    dropFrame();
    const saved = stored(session, PATH_KEY) ?? "";
    const url = new URL(/^\/(?!\/)/.test(saved) ? saved : "/projects", found.address);
    url.searchParams.set("embed", location.origin);
    frame = el("iframe", "cmcp-cal-frame");
    frame.title = "Calliope";
    frame.allow = "autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture";
    frameOrigin = found.address;
    frame.src = url.href;
    failed = null;
    root.replaceChildren(frame);
    shell.applyDock();
    const mine = latest;
    until(() => ready, READY_MS).then((ok) => {
      if (ok || mine !== latest) return;
      showHelp(tr("calliope.no_page", "Calliope is running at {address}, but its page didn't open.", { address: found.address }));
    });
  }

  // ── installing and starting ─────────────────────────────────────────────────
  /** Ask comfyui-mcp about its Calliope; null when it is absent or too old to have one. */
  async function app(action) {
    try {
      const reply = await ctx.callTool("calliope_app", { action }, { timeout: 8000 });
      return reply?.ok ? reply.result : null;
    } catch {
      return null;
    }
  }

  function showSteps(status, done = false) {
    const at = STEPS.indexOf(status.step);
    const list = el("ol", "cmcp-cal-steps");
    STEPS.forEach((step, i) => {
      const state = done || i < at ? "done" : i > at ? "later" : status.error ? "failed" : "now";
      const icon = { done: "pi-check-circle", now: "pi-spin pi-spinner", failed: "pi-times-circle", later: "pi-circle" }[state];
      const row = el("li");
      row.dataset.state = state;
      if (state === "now") row.setAttribute("aria-current", "step");
      row.append(el("i", `pi ${icon}`), el("span", "", stepText(step)));
      list.append(row);
    });
    const title = done
      ? tr("calliope.installed", "Installed!")
      : status.error
        ? tr("calliope.install_failed", "Calliope couldn't be installed or started.")
        : tr("calliope.installing", "Setting up Calliope {version}. The first time takes a few minutes.", { version: status.version });
    root.replaceChildren(el("p", "", title), list);
    if (status.error) {
      const row = el("div", "cmcp-cal-row");
      row.append(button(tr("calliope.try_again", "Try again"), () => setUp("install"), true));
      root.append(el("pre", "cmcp-cal-error", status.error), row);
    }
    shell.applyDock();
  }

  /** Install or start Calliope and show each step; open it when it answers. */
  async function setUp(action) {
    const mine = ++latest;
    dropFrame();
    failed = null;
    let shown = "";
    let status = await app(action);
    let silent = 0;
    const installing = status && status.step !== "start";
    while (mine === latest) {
      if (status?.running && !status.step) {
        if (installing) {
          showSteps(status, true);
          await new Promise((resolve) => setTimeout(resolve, 1200));
          if (mine !== latest) return;
        }
        const found = await findCalliope([status.address]);
        if (mine !== latest) return;
        if (found?.embeds) showFrame(found);
        else showHelp(tr("calliope.not_found", "Calliope isn't running at {address}.", { address: status.address }), status);
        return;
      }
      // comfyui-mcp may be reconnecting; give up only when it stays away.
      silent = status ? 0 : silent + 1;
      if (silent > 5) {
        showHelp(tr("calliope.lost", "The connection to comfyui-mcp was lost while setting up Calliope."));
        return;
      }
      if (status) {
        const now = `${status.step} ${status.error}`;
        if (now !== shown) showSteps(status);
        shown = now;
        failed = status.error
          ? `Calliope couldn't be set up: ${status.error}`
          : status.step === "start" ? null : `Calliope is being installed (${status.step}). Try again in a few minutes.`;
        changed();
        if (status.error) return;
        if (!status.step && !status.running) { // it stopped, or was never installed
          showHelp(tr("calliope.not_running", "Calliope isn't running."), status);
          return;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
      if (mine === latest) status = await app("status");
    }
  }

  // ── not running ─────────────────────────────────────────────────────────────
  /** `offer` is comfyui-mcp's status when it can install Calliope. */
  function showHelp(problem, offer = null) {
    dropFrame();
    failed = offer ? `${problem} The user can install it with the button in the panel.` : problem;
    const row = el("div", "cmcp-cal-row");
    if (offer) row.append(button(tr("calliope.install", "Install Calliope {version}", { version: `v${offer.version}` }), () => setUp("install"), true));
    row.append(button(tr("calliope.check_again", "Check again"), check, !offer));
    if (!offer) row.append(button(tr("calliope.get", "Get Calliope"), () => ctx.openUrl(CALLIOPE_HOME)));
    const field = el("label", "cmcp-cal-address");
    const input = el("input");
    input.type = "text";
    input.inputMode = "url";
    input.spellcheck = false;
    input.dir = "ltr";
    input.placeholder = addresses[0];
    input.value = address ?? "";
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !isImeComposing(e)) input.blur();
    });
    input.addEventListener("change", () => {
      const next = calliopeAddress(input.value);
      const ok = next || !input.value.trim();
      input.setCustomValidity(ok ? "" : tr("calliope.bad_address", "Enter a web address, such as {address}.", { address: addresses[0] }));
      if (!ok) { input.reportValidity(); return; }
      address = next;
      store(local, ADDRESS_KEY, next ?? "");
      check();
    });
    field.append(el("span", "cmcp-cal-muted", tr("calliope.address", "Calliope address")), input);
    root.replaceChildren(
      el("p", "", tr("calliope.about", "Calliope turns a story idea into a finished film and renders each shot with ComfyUI. Your agent works in it with you from this chat.")),
      el("p", "", problem),
      ...(offer ? [el("p", "cmcp-cal-muted", tr("calliope.install_about", "It installs in its own folder on this computer and leaves ComfyUI's Python alone."))] : []),
      row,
      field,
    );
    shell.applyDock();
    changed();
  }

  async function check() {
    const mine = ++latest;
    dropFrame();
    failed = null;
    root.replaceChildren(el("p", "cmcp-cal-muted", tr("calliope.checking", "Looking for Calliope…")));
    shell.applyDock();
    const found = await findCalliope(address ? [address] : addresses);
    if (mine !== latest) return;
    if (found?.embeds) { showFrame(found); return; }
    // An address the user typed is theirs to run.
    const offer = address ? null : await app("status");
    if (mine !== latest) return;
    if (offer && (offer.running || offer.installed || (offer.step && !offer.error))) { setUp("start"); return; }
    if (found) {
      showHelp(tr("calliope.wrong_version", "Calliope {version} is running, but this version can't open in the panel. Get the panel's version instead.", { version: found.version }), offer);
    } else if (offer) {
      showHelp(tr("calliope.not_installed", "Calliope isn't installed yet."), offer);
    } else {
      showHelp(tr("calliope.not_found", "Calliope isn't running at {address}.", { address: address ?? addresses[0] }));
    }
  }

  // ── the agent ───────────────────────────────────────────────────────────────
  async function onScreen() {
    if (failed) check(); // it may have been started since
    await until(() => ready || failed, 25000);
    if (!ready) throw new Error(failed || "Calliope is still starting. Try again in a moment.");
  }
  async function state() {
    const now = { ok: true, open: true, ...context };
    if (guided) return now;
    const { guide } = await listCalliopeTools(frameOrigin);
    guided = true;
    return { ...now, guide };
  }

  const drive = {
    async getState() {
      await onScreen();
      return state();
    },
    async navigate(path) {
      await onScreen();
      if (!/^\/(?!\/)/.test(path)) throw new Error("path must start with /, for example /project/3?stage=script");
      if (context?.path !== path) {
        const before = context;
        post("navigate", { path });
        await until(() => context !== before, 5000);
        // /canvas and /build-scene move on to a canvas or scene of their own.
        for (let seen; seen !== context;) {
          seen = context;
          await until(() => context !== seen, SETTLE_MS);
        }
      }
      return state();
    },
    async listTools(options) {
      await onScreen();
      return { ok: true, ...(await listCalliopeTools(frameOrigin, options)) };
    },
    async look(jobId) {
      await onScreen();
      return readCalliopePicture(frameOrigin, jobId);
    },
    async call({ tool, args, projectId, sessionId }) {
      await onScreen();
      projectId ??= context?.projectId;
      sessionId ??= context?.sessionId;
      const result = await callCalliope(frameOrigin, { tool, args, projectId, sessionId });
      if (calliopeChanged(result)) post("refresh");
      if (!result?.awaiting_review) return result;
      const review = { ...result.review, project_id: projectId ?? null, session_id: sessionId ?? null };
      post("review", { review });
      return {
        ok: true,
        queued: false,
        shown: review.items.map(({ id, entity, name, prompt }) => ({ id, entity, name, prompt })),
        note: "Nothing has rendered. Calliope is showing the user these prompts, and only their Generate button there queues them. Check list_jobs once they say they pressed it, then look at the result. Calliope renders on its own ComfyUI, so models missing from this canvas's ComfyUI say nothing about whether it will work.",
      };
    },
  };

  window.addEventListener("message", onMessage);

  return {
    key: "calliope",
    hasSearch: false,
    driveKind: "calliope",
    drive,
    chatContext: () => (ready ? calliopeChatContext(context) : null),
    fillsCanvas: () => !!frame,
    escapeBlocked: () => !!frame, // a stray Escape in the chat must not shut a whole app
    mount: (body) => body.append(root),
    onActivate: check,
    onDeactivate: () => { latest++; dropFrame(); },
    teardown: () => { latest++; dropFrame(); window.removeEventListener("message", onMessage); changed(); },
  };
}
