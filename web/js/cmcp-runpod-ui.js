// RunPod control panel — the in-panel modal for the first-party RunPod backend.
//
// Renders the live pod status (broadcast by the orchestrator's runpod-watch as
// `runpod_status` frames) and the honest host indicator (`comfyui_target`), and
// drives connect, stop and the local⇄pod switch through the whitelisted `runpod`
// tool over the bridge's callTool, with no agent turn needed. Starting or creating a
// pod spends money, and the bridge refuses both from a page: those two buttons ask the
// agent in the chat, which asks the user before it spends anything.
//
// 0.50.0 slice 8 folded eleven runpod_* tools into two action-parameterized
// names: `runpod` (create/start/stop/status/list/connect/use_local/deploy_link)
// and `runpod_watch` (watch/unwatch/troubleshoot). Every call below therefore
// passes an `action` — the tool name alone no longer says what it does, and a
// call with the name but no action is refused server-side rather than defaulted.
//
// The pod runs OUR template, so once connected the agent installs the user's
// exact custom nodes / LoRAs and downloads models → full canvas parity remotely.
//
// ctx (from the panel monolith):
//   root        — element to mount the overlay into
//   callTool    — (tool, args, opts) => Promise<tool_result frame>
//   getStatus   — () => last runpod_status frame (or null)
//   getTarget   — () => last comfyui_target frame (or null)
//   openUrl     — (url) => void  (open a link in a new tab)
//   askAgent    — (text) => void  (send text in the chat as the user's message)
//   agentState  — () => "ready" | "busy" | "offline"
//
// Pod control inspired by gpu-cli.sh (https://gpu-cli.sh) — a cloud-GPU CLI
// worth checking out; this backend is our own (runs the user's real canvas).

import { isImeComposing } from "./lib/ime.js";
import { tr } from "./lib/i18n.js";

const GPU_CLI_URL = "https://gpu-cli.sh";
const RUNPOD_PODS_URL = "https://console.runpod.io/pods";

let styleInjected = false;
function injectStyle() {
  if (styleInjected) return;
  styleInjected = true;
  const css = `
.cmcp-rp-modal{max-width:min(480px,92vw)!important;width:auto;}
.cmcp-rp-body{display:flex;flex-direction:column;gap:0.75rem;width:min(100%,520px);}
.cmcp-rp-host{display:flex;align-items:center;gap:0.5rem;padding:0.55rem 0.7rem;border-radius:8px;
  font-size:calc(var(--cmcp-fs, 0.8125rem) * 1.0462);font-weight:600;border:1px solid var(--p-content-border-color,#3f3f46);}
.cmcp-rp-host.local{background:rgba(34,197,94,0.10);color:#22c55e;border-color:rgba(34,197,94,0.35);}
.cmcp-rp-host.pod{background:rgba(59,130,246,0.12);color:#60a5fa;border-color:rgba(59,130,246,0.40);}
.cmcp-rp-dot{width:8px;height:8px;border-radius:50%;background:currentColor;flex:0 0 auto;}
.cmcp-rp-card{border:1px solid var(--p-content-border-color,#3f3f46);border-radius:8px;padding:0.7rem;
  display:flex;flex-direction:column;gap:0.35rem;font-size:calc(var(--cmcp-fs, 0.8125rem) * 1.0092);}
.cmcp-rp-row{display:flex;justify-content:space-between;gap:0.75rem;}
.cmcp-rp-row .k{opacity:0.6;}
.cmcp-rp-row .v{font-variant-numeric:tabular-nums;text-align:right;}
.cmcp-rp-warn{color:#f59e0b;}
.cmcp-rp-actions{display:flex;flex-wrap:wrap;gap:0.4rem;}
.cmcp-rp-actions .cmcp-btn{flex:1 1 auto;min-width:96px;}
/* Deploying and connecting are the two real steps; the rest stay quiet. */
.cmcp-rp-body .cmcp-btn:not(.cmcp-btn-primary){background:color-mix(in srgb,currentColor 12%,transparent);color:inherit;}
.cmcp-rp-connect{display:flex;gap:0.4rem;}
.cmcp-rp-connect input,.cmcp-rp-podselect{flex:1 1 auto;min-width:0;padding:0.4rem 0.55rem;border-radius:6px;
  border:1px solid var(--p-content-border-color,#3f3f46);background:var(--p-inputtext-background,#18181b);
  color:inherit;font-size:calc(var(--cmcp-fs, 0.8125rem) * 1.0092);}
.cmcp-rp-connect input{font-family:ui-monospace,monospace;}
.cmcp-rp-podselect{cursor:pointer;}
.cmcp-rp-refresh{flex:0 0 auto;min-width:auto;padding:0.4rem 0.6rem;}
.cmcp-rp-log{font-size:calc(var(--cmcp-fs, 0.8125rem) * 0.96);opacity:0.85;min-height:1.1em;white-space:pre-wrap;word-break:break-word;}
.cmcp-rp-log.busy{opacity:0.6;}
.cmcp-rp-log.err{color:#f87171;}
.cmcp-rp-credit{font-size:calc(var(--cmcp-fs, 0.8125rem) * 0.8615);opacity:0.5;}
.cmcp-rp-credit a{color:inherit;}
.cmcp-rp-muted{font-size:calc(var(--cmcp-fs, 0.8125rem) * 0.9231);opacity:0.6;}
/* The unified side-panel shell (cmcp-sidepanel-ui.js) owns the overlay + dock +
   slide; the Local tab centers this body in the shared card. */
.cmcp-rp-title{font-weight:600;font-size:calc(var(--cmcp-fs, 0.8125rem) * 1.0462);}
`;
  const el = document.createElement("style");
  el.textContent = css;
  // The overlay mounts on document.body (see openRunpodModal), which is OUTSIDE
  // any panel ShadowRoot — so the CSS must live in document.head, not the shadow
  // root, or shadow-DOM hosts would render the modal unstyled. Inject into head
  // unconditionally.
  document.head.appendChild(el);
}

/** Pull human text out of a tool_result frame (result = MCP content array). */
function toolText(res) {
  if (!res) return "";
  if (res.error) return String(res.error);
  const r = res.result;
  if (Array.isArray(r)) return r.map((c) => (c && c.text) || "").join("");
  if (r && Array.isArray(r.content)) return r.content.map((c) => (c && c.text) || "").join("");
  if (typeof r === "string") return r;
  // Only reached when the frame carried no text of its own; the tool's own prose is
  // the orchestrator's to translate, these two are ours.
  return res.ok === false
    ? tr("runpod_ui.the_action_failed", "The action failed.")
    : tr("runpod_ui.done", "Done.");
}

/**
 * Durations are built from SINGLE-unit pieces, each pluralised on its own `count`,
 * and then joined by a translatable pattern.
 *
 * A combined "{hours}h {minutes}m" key cannot be pluralised at all: `tr` carries one
 * `count` per string, and that string has two numbers. Splitting gives every unit the
 * plural category its language actually uses — Russian needs 1 минута / 2 минуты /
 * 5 минут, which no shared form covers — while `duration_pair` still lets a
 * translation reorder or re-punctuate the pair.
 *
 * The English `one` and `other` forms are identical because "h"/"m"/"s" are
 * abbreviations that do not inflect. They are still written out as a plural pair so a
 * translator who spells the unit out has both forms to fill in; collapsing them to a
 * plain string would silently deny that.
 */
const hoursText = (n) => tr("runpod_ui.duration_hours", { one: "{count}h", other: "{count}h" }, { count: n });
const minutesText = (n) => tr("runpod_ui.duration_minutes", { one: "{count}m", other: "{count}m" }, { count: n });
const secondsText = (n) => tr("runpod_ui.duration_seconds", { one: "{count}s", other: "{count}s" }, { count: n });
const joinDuration = (first, second) => tr("runpod_ui.duration_pair", "{first} {second}", { first, second });

function fmtUptime(sec) {
  if (!sec || sec <= 0) return "—";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return h > 0 ? joinDuration(hoursText(h), minutesText(m)) : minutesText(m);
}
function fmtCountdown(sec) {
  if (sec == null) return null;
  if (sec <= 0) return tr("runpod_ui.now", "now");
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? joinDuration(minutesText(m), secondsText(s)) : secondsText(s);
}

/**
 * "$0.690/hr". The currency symbol and the three-decimal format are deliberately NOT
 * translated: RunPod bills in USD and quotes three decimals, so re-rendering that as a
 * local currency or a local decimal separator would misstate what the user is charged.
 * Only the "per hour" unit is translatable.
 */
function fmtCost(perHr) {
  return tr("runpod_ui.cost_per_hour", "${cost}/hr", { cost: Number(perHr).toFixed(3) });
}

// Pods this browser has seen running. Each costs money until someone stops it, so it stays
// here until RunPod says that it is stopped or gone: closing the drawer, reloading the page
// or moving to another pod must not lose one.
const LEFT_PODS_KEY = "comfyui-mcp.runpod.leftPods";
let leftHere = null; // used instead once the browser refuses to store them
function leftPods() {
  if (leftHere) return leftHere;
  try {
    const ids = JSON.parse(localStorage.getItem(LEFT_PODS_KEY) || "[]");
    return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
  } catch {
    return [];
  }
}
function setLeftPods(ids) {
  if (!leftHere) {
    try {
      if (ids.length) localStorage.setItem(LEFT_PODS_KEY, JSON.stringify(ids));
      else localStorage.removeItem(LEFT_PODS_KEY);
      return;
    } catch {
      // full or blocked: keep them for this page
    }
  }
  leftHere = ids;
}
const forgetPod = (id) => setLeftPods(leftPods().filter((other) => other !== id));
const NOT_RUNNING = /^(EXITED|TERMINATED|DEAD|PAUSED)$/;
/** The RunPod pod in this target's address, if it is one. */
const podInAddress = (target) =>
  String((!target?.is_local && target?.url) || "").match(/^https:\/\/([a-z0-9]+)-\d+\.proxy\.runpod\.net\b/i)?.[1];

/** Remember the pods in these two frames: the watched one, and the one it renders on. */
export function notePods(status, target) {
  const seen = leftPods();
  let ids = [...seen];
  const add = (id) => { if (!ids.includes(id)) ids.push(id); };
  const rendersOn = podInAddress(target);
  if (rendersOn) add(rendersOn);
  if (status?.watching && status.pod_id) {
    if (status.status === "RUNNING") add(status.pod_id);
    else if (NOT_RUNNING.test(status.status)) ids = ids.filter((id) => id !== status.pod_id);
  }
  if (ids.join() !== seen.join()) setLeftPods(ids);
}

/** Content-provider factory for the Local/RunPod tab of the unified side panel.
 *  The shell owns the overlay/dock/close; this builds the centered control body.
 *  hasSearch:false, drive:null; update() re-renders on runpod_status frames. */
export function createLocalContent(ctx, shell, opts = {}) {
  const { callTool, getStatus, getTarget, openUrl, askAgent, agentState } = ctx;
  injectStyle();

  const body = document.createElement("div");
  body.className = "cmcp-rp-body";
  // Center the control body in the shared card (was a viewport-centered modal).
  body.style.margin = "1rem auto";
  const title = document.createElement("div");
  title.className = "cmcp-rp-title";
  title.textContent = tr("runpod_ui.runpod_cloud_gpu_for_this_session", "RunPod — cloud GPU for this session");

  // Host indicator (honest: where renders run right now).
  const host = document.createElement("div");
  host.className = "cmcp-rp-host";
  const hostDot = document.createElement("span");
  hostDot.className = "cmcp-rp-dot";
  const hostText = document.createElement("span");
  host.append(hostDot, hostText);

  // Live pod status card.
  const card = document.createElement("div");
  card.className = "cmcp-rp-card";

  // Pod picker row: a dropdown of the account's pods (humans pick by name, not id),
  // with a manual-ID fallback + a refresh. Populated from `runpod` action:"list".
  const connectRow = document.createElement("div");
  connectRow.className = "cmcp-rp-connect";
  const podSelect = document.createElement("select");
  podSelect.className = "cmcp-rp-podselect";
  podSelect.append(new Option(tr("runpod_ui.loading_pods", "Loading pods…"), ""));
  // "↻" is a glyph, not prose — nothing to translate, and the accessible name is the
  // `title` below.
  const refreshBtn = mkBtn("↻");
  refreshBtn.title = tr("runpod_ui.refresh_pod_list", "Refresh pod list");
  refreshBtn.classList.add("cmcp-rp-refresh");
  const connectBtn = mkBtn(tr("runpod_ui.connect", "Connect"), "primary");
  connectRow.append(podSelect, refreshBtn, connectBtn);

  // Manual-ID row (hidden unless "paste a pod ID…" is chosen in the dropdown).
  const manualRow = document.createElement("div");
  manualRow.className = "cmcp-rp-connect";
  manualRow.style.display = "none";
  const podInput = document.createElement("input");
  podInput.type = "text";
  podInput.placeholder = tr("runpod_ui.paste_pod_id_from_console_runpod_io", "paste pod id (from console.runpod.io)");
  podInput.spellcheck = false;
  manualRow.append(podInput);
  // Enter in the manual-ID field connects, matching the primary button.
  podInput.addEventListener("keydown", (e) => {
    if (isImeComposing(e)) return; // don't connect on a CJK IME commit Enter (#385)
    if (e.key === "Enter") {
      e.preventDefault();
      connectBtn.click();
    }
  });
  podSelect.addEventListener("change", () => {
    manualRow.style.display = podSelect.value === "__manual__" ? "flex" : "none";
    if (podSelect.value === "__manual__") podInput.focus();
  });

  // Action buttons.
  const actions = document.createElement("div");
  actions.className = "cmcp-rp-actions";
  const startBtn = mkBtn(tr("runpod_ui.start", "Start"));
  const stopBtn = mkBtn(tr("runpod_ui.stop", "Stop"));
  const localBtn = mkBtn(tr("runpod_ui.use_local", "Use Local"));
  const deployBtn = mkBtn(tr("runpod_ui.deploy_new_pod", "Deploy new pod"), "primary");
  const linkBtn = mkBtn(tr("runpod_ui.start_it_on_runpod_yourself", "Start it on RunPod yourself ↗"));
  actions.append(startBtn, stopBtn, localBtn, deployBtn, linkBtn);

  // Shown above the buttons, so Stop is right below it.
  const billing = document.createElement("div");
  billing.className = "cmcp-rp-warn";
  billing.setAttribute("role", "status");
  billing.hidden = true;
  // Stop needs an agent and a RunPod key. This needs neither.
  const stopYourself = document.createElement("a");
  stopYourself.href = RUNPOD_PODS_URL;
  stopYourself.target = "_blank";
  stopYourself.rel = "noopener noreferrer";
  stopYourself.textContent = tr("runpod_ui.stop_it_on_runpod", "Stop it on RunPod ↗");
  stopYourself.style.textDecoration = "underline";
  stopYourself.hidden = true;

  const linkNote = document.createElement("div");
  linkNote.className = "cmcp-rp-muted";
  linkNote.textContent = tr("runpod_ui.runpod_link_supports_the_project", "The RunPod link supports the project via referral.");

  const log = document.createElement("div");
  log.className = "cmcp-rp-log";

  const credit = document.createElement("div");
  credit.className = "cmcp-rp-credit";
  // Assembled from nodes instead of one innerHTML string. The anchor — href, target,
  // rel="noopener" — is built here, so the only thing a catalog entry contributes is
  // text; no translation can put markup into the DOM, and no translator can break the
  // link by mistyping a tag. `{link}` is a POSITION marker, not a `vars` value (it is
  // deliberately not passed to tr, so it survives interpolation and we split on it):
  // languages order "inspired by X" differently, and a fixed prose-then-link split
  // would force our word order on all of them.
  const creditLink = document.createElement("a");
  creditLink.href = GPU_CLI_URL;
  creditLink.target = "_blank";
  creditLink.rel = "noopener";
  creditLink.textContent = "gpu-cli.sh";
  const creditParts = tr(
    "runpod_ui.pod_control_inspired_by_link",
    "Pod control inspired by {link}.",
  ).split("{link}");
  // A translation that dropped {link} yields a single part; append the anchor anyway
  // rather than silently losing the attribution.
  credit.append(creditParts[0], creditLink, ...creditParts.slice(1));

  body.append(title, host, card, connectRow, manualRow, billing, stopYourself, actions, log, linkNote, credit);

  // ── state + rendering ──────────────────────────────────────────────────────
  let busy = false;
  let closed = false;
  let tick = null;
  let asked = null; // a request just went out; a second click must not send another
  let knownRunning = new Set(); // the left pods that RunPod's last answer calls running
  let listed = false; // the list was asked for at least once

  function setLog(text, kind) {
    log.textContent = text || "";
    log.className = "cmcp-rp-log" + (kind ? " " + kind : "");
  }

  // The pod a lifecycle action targets: the one being watched (connected), else
  // the dropdown selection, else a manually-pasted id.
  function selectedPodId() {
    if (podSelect.value === "__manual__") return podInput.value.trim() || null;
    return podSelect.value || null;
  }
  function currentPodId() {
    const s = getStatus?.();
    return (s && s.watching && s.pod_id) || selectedPodId();
  }
  // The pod Stop acts on: the watched one while it runs or restarts, else the one "Use
  // Local" left running. Never a pod the user merely typed or selected in the dropdown.
  function stoppablePodId() {
    const s = getStatus?.();
    const watched = s?.watching ? s.pod_id : null;
    const stopped = !!watched && NOT_RUNNING.test(s.status);
    if (watched && !stopped && (s.status === "RUNNING" || leftPods().includes(watched))) return watched;
    // A watched pod that has stopped, whatever was remembered about it, costs nothing.
    const left = leftPods().filter((id) => !(stopped && id === watched));
    return left.find((id) => knownRunning.has(id)) ?? left[0] ?? null;
  }

  // Populate the dropdown from `runpod` action:"list" (humans pick by name, not id).
  async function loadPods(preselect) {
    knownRunning = new Set();
    try {
      const res = await callTool("runpod", { action: "list" });
      const txt = toolText(res);
      const rows = [];
      const re = /\*\*(.+?)\*\*\s*`([a-z0-9]+)`\s*—\s*(\S+)([^\n]*)/gi;
      let m;
      while ((m = re.exec(txt))) {
        const gpu = (m[4].match(/·\s*([^·$]+?)(?:\s*·|\s*$)/) || [])[1];
        rows.push({ name: m[1].trim(), id: m[2], status: m[3], gpu: gpu ? gpu.trim() : "" });
      }
      if (res?.ok === false || !(rows.length || /^No pods\b/.test(txt))) throw new Error("no usable answer");
      for (const id of leftPods()) {
        const status = rows.find((r) => r.id === id)?.status;
        if (!status || NOT_RUNNING.test(status)) forgetPod(id);
        else knownRunning.add(id);
      }
      const want = preselect || selectedPodId();
      podSelect.innerHTML = "";
      podSelect.append(
        new Option(
          rows.length
            ? tr("runpod_ui.select_a_pod", "— select a pod —")
            : tr("runpod_ui.no_pods_yet_deploy_one_below", "no pods yet — deploy one below"),
          "",
        ),
      );
      for (const r of rows) {
        // Untranslated on purpose: every piece is RunPod's own data — the pod name the
        // user typed, the API's status enum (RUNNING/EXITED), and the GPU model.
        podSelect.append(new Option(`${r.name} — ${r.status}${r.gpu ? " · " + r.gpu : ""}`, r.id));
      }
      podSelect.append(new Option(tr("runpod_ui.paste_a_pod_id", "＋ paste a pod ID…"), "__manual__"));
      if (want && rows.some((r) => r.id === want)) podSelect.value = want;
      else if (rows.length === 1) podSelect.value = rows[0].id;
    } catch (err) {
      podSelect.innerHTML = "";
      podSelect.append(new Option(tr("runpod_ui.couldn_t_list_pods", "couldn't list pods"), ""));
      podSelect.append(new Option(tr("runpod_ui.paste_a_pod_id", "＋ paste a pod ID…"), "__manual__"));
    }
    manualRow.style.display = podSelect.value === "__manual__" ? "flex" : "none";
    listed = true;
    render();
  }
  refreshBtn.addEventListener("click", () => loadPods());

  function render() {
    if (closed) return;
    const s = getStatus?.() || null;
    const t = getTarget?.() || null;
    // Honesty: only claim "on pod" when the orchestrator's comfyui_target frame
    // actually says so. Without a target frame the render destination is unknown
    // — and runpod_watch broadcasts pod status WITHOUT retargeting, so a watched
    // RUNNING pod does NOT mean renders go there. Default to local when unknown.
    const onPod = !!(t && !t.is_local);

    // Host banner.
    host.classList.toggle("local", !onPod);
    host.classList.toggle("pod", onPod);
    if (onPod && s && s.watching) {
      // `s.name` / `s.pod_id` / `s.gpu` are RunPod's own values and stay verbatim; only
      // the last-resort label when the frame carries neither is ours to translate.
      const bits = [s.name || s.pod_id || tr("runpod_ui.runpod_pod", "RunPod pod")];
      if (s.gpu) bits.push(s.gpu);
      if (s.cost_per_hr != null) bits.push(fmtCost(s.cost_per_hr));
      hostText.textContent = tr("runpod_ui.rendering_on_runpod", "Rendering on RunPod · ") + bits.join(" · ");
    } else if (onPod) {
      hostText.textContent = tr("runpod_ui.rendering_on_a_remote_pod", "Rendering on a remote pod");
    } else {
      hostText.textContent = tr("runpod_ui.rendering_locally_this_machine", "Rendering locally · this machine");
    }

    // Status card.
    card.innerHTML = "";
    if (s && s.watching && s.pod_id) {
      // addRow(parent, LABEL, VALUE, mono, vClass): args 2 and 3 are rendered text and
      // are translated; the trailing "cmcp-rp-warn" below is a CSS CLASS and must not be.
      // Values that come off the wire (pod id, status enum, GPU model, the ComfyUI URL)
      // stay verbatim — only the labels and our own prose are translated.
      addRow(card, tr("runpod_ui.pod", "Pod"), `${s.name || tr("runpod_ui.unnamed", "(unnamed)")}  ${s.pod_id}`);
      addRow(card, tr("runpod_ui.status", "Status"), s.status || "—");
      if (s.gpu) addRow(card, tr("runpod_ui.gpu", "GPU"), s.gpu);
      if (s.cost_per_hr != null) addRow(card, tr("runpod_ui.cost", "Cost"), fmtCost(s.cost_per_hr));
      if (s.uptime_seconds != null) addRow(card, tr("runpod_ui.uptime", "Uptime"), fmtUptime(s.uptime_seconds));
      if (s.gpu_util != null) addRow(card, tr("runpod_ui.gpu_vram", "GPU / VRAM"), `${s.gpu_util}% / ${s.vram_util ?? "—"}%`);
      // "ComfyUI" is the product's name, not a word — it is the same in every locale.
      if (s.comfyui_url) addRow(card, "ComfyUI", s.comfyui_url, true);
      const cd = fmtCountdown(s.autostop_in_seconds);
      if (cd && s.autostop_minutes) {
        addRow(
          card,
          tr("runpod_ui.auto_stop", "Auto-stop"),
          tr("runpod_ui.idle_stops_in", "idle — stops in {time}", { time: cd }),
          false,
          "cmcp-rp-warn",
        );
      } else if (s.autostop_minutes) {
        addRow(
          card,
          tr("runpod_ui.auto_stop", "Auto-stop"),
          // Counted, so it takes `count` and a plural pair — this is the one duration
          // string that is prose rather than an abbreviation, so it is the one most
          // likely to be spelled out ("after 1 minute idle") in translation.
          tr(
            "runpod_ui.after_minutes_idle",
            { one: "after {count}m idle", other: "after {count}m idle" },
            { count: s.autostop_minutes },
          ),
        );
      }
    } else {
      const empty = document.createElement("div");
      empty.className = "cmcp-rp-muted";
      empty.textContent = tr(
        "runpod_ui.no_pod_being_watched_deploy_a_new",
        "No pod being watched. Deploy a new pod, or paste a pod ID and Connect. " +
          "The pod runs our template, so the agent can set up your exact nodes, LoRAs and models on it.",
      );
      card.append(empty);
    }

    // Button enablement.
    const running = !!(s && s.watching && s.status === "RUNNING");
    const haveWatched = !!(s && s.watching && s.pod_id);
    startBtn.disabled = busy || !!asked || (haveWatched && running);
    stopBtn.disabled = busy || !stoppablePodId();
    localBtn.disabled = busy || !onPod;
    deployBtn.disabled = busy || !!asked;
    const watchedRuns = running && haveWatched;
    // On a server of the user's own, a pod left running still costs money.
    const onRunPod = onPod && (!t.url || !!podInAddress(t));
    billing.hidden = onRunPod || !(watchedRuns || (listed && stoppablePodId()));
    stopYourself.hidden = billing.hidden;
    billing.textContent = watchedRuns || knownRunning.has(stoppablePodId())
      ? tr("runpod_ui.pod_still_running_and_billing", "Your pod is still running and still costs money.")
      : tr("runpod_ui.pod_was_running_unchecked", "Your pod was running when you left it. RunPod couldn't be asked just now, so it may still cost money.");
    connectBtn.disabled = busy;
  }

  // Re-render the idle countdown every second while a status frame is live.
  // Re-render the idle countdown every second while a status frame is live —
  // only while the Local tab is active (started/stopped by the shell).
  function startTick() {
    if (tick) return;
    tick = setInterval(() => {
      const s = getStatus?.();
      if (s && s.watching && s.autostop_in_seconds != null) render();
    }, 1000);
  }
  function stopTick() { if (tick) { clearInterval(tick); tick = null; } }

  async function run(label, fn) {
    if (busy) return false;
    busy = true;
    render();
    setLog(label + "…", "busy");
    let ok = false;
    try {
      const res = await fn();
      ok = !(res && res.ok === false);
      if (!closed) setLog(toolText(res), ok ? "" : "err");
    } catch (err) {
      if (!closed) setLog((err && err.message) || String(err), "err");
    } finally {
      busy = false;
      if (!closed) render();
    }
    return ok;
  }

  connectBtn.addEventListener("click", () => {
    const id = selectedPodId();
    if (!id) {
      setLog(tr("runpod_ui.pick_a_pod_from_the_list_first", "Pick a pod from the list first (or deploy a new one)."), "err");
      return;
    }
    notePods(getStatus?.(), getTarget?.()); // the pod this leaves keeps running
    // The pod id is a var, not concatenation: a language that puts the object first
    // needs to move it, which "prefix + id" would not allow.
    run(tr("runpod_ui.connecting_to_pod", "Connecting to {id}", { id }), () =>
      callTool("runpod", { action: "connect", pod_id: id }),
    );
  });
  // Sends the request once, or says why not. Nothing is queued for a busy or missing
  // agent, because it would spend money at a moment the user no longer expects.
  function ask(text) {
    if (asked) return;
    const state = agentState?.() ?? "offline";
    if (state !== "ready") {
      setLog(
        state === "busy"
          ? tr("runpod_ui.agent_is_busy", "The agent is busy. Try again when it's done.")
          : tr("runpod_ui.no_agent_connected", "No agent is connected. Press Connect in the panel first."),
        "err",
      );
      return;
    }
    asked = setTimeout(() => { asked = null; render(); }, 5000);
    render();
    askAgent(text);
    setLog(tr("runpod_ui.sent_to_your_agent", "Sent to your agent. Answer its question in the chat."), "");
  }
  startBtn.addEventListener("click", () => {
    const id = currentPodId();
    if (!id) {
      setLog(tr("runpod_ui.no_pod_selected_paste_a_pod_id", "No pod selected — paste a pod ID, or Deploy a new one."), "err");
      return;
    }
    // Only the id goes into the request. A pod's name comes from outside, and text in it
    // must never read as part of what the user asked for.
    if (!/^[a-z0-9]{4,40}$/i.test(id)) {
      setLog(tr("runpod_ui.no_pod_selected_paste_a_pod_id", "No pod selected — paste a pod ID, or Deploy a new one."), "err");
      return;
    }
    ask(tr("runpod_ui.ask_agent_to_start", "Start my RunPod pod {id}. Tell me the card and the price per hour, and ask me before you start it.", { id }));
  });
  stopBtn.addEventListener("click", () => {
    const id = stoppablePodId();
    if (!id) return;
    run(tr("runpod_ui.stopping_pod", "Stopping {id}", { id }), () =>
      callTool("runpod", { action: "stop", pod_id: id }),
    ).then((ok) => {
      if (!ok || !leftPods().includes(id)) return;
      forgetPod(id);
      if (!closed) void loadPods();
    });
  });
  localBtn.addEventListener("click", () => {
    // Switching back stops watching the pod but doesn't stop it.
    notePods(getStatus?.(), getTarget?.());
    const leaving = leftPods().length > 0;
    run(tr("runpod_ui.switching_to_local_comfyui", "Switching to local ComfyUI"), () =>
      callTool("runpod", { action: "use_local" }),
    ).then(() => {
      if (leaving && !closed) void loadPods();
    });
  });
  deployBtn.addEventListener("click", () => {
    ask(tr("runpod_ui.ask_agent_to_deploy", "Create a new RunPod pod for me. Tell me the card and the price per hour, and ask me before you create it."));
  });
  linkBtn.addEventListener("click", async () => {
    try {
      const res = await callTool("runpod", { action: "deploy_link" });
      const txt = toolText(res);
      const m = txt.match(/https?:\/\/console\.runpod\.io\/deploy\S+/);
      if (m && openUrl) openUrl(m[0]);
      else if (m) window.open(m[0], "_blank", "noopener");
      else setLog(txt, "");
    } catch (err) {
      setLog((err && err.message) || String(err), "err");
    }
  });

  // Load the pod dropdown once, preselecting the watched pod (or opts.pod_id).
  let _loaded = false;
  function loadOnce() {
    if (_loaded) return;
    _loaded = true;
    const s0 = getStatus?.();
    void loadPods((s0 && s0.watching && s0.pod_id) || opts.pod_id);
  }

  return {
    key: "local", label: tr("runpod_ui.runpod", "RunPod"), icon: "pi-server", driveKind: null,
    hasSearch: false, drive: null,
    subnavExtras: () => [],
    mount(bodyEl) { bodyEl.appendChild(body); render(); },
    onActivate() { startTick(); loadOnce(); render(); },
    onDeactivate() { stopTick(); },
    // RunPod status / comfyui_target frames → re-render (no-op unless mounted).
    update() { if (!closed) render(); },
    teardown() { closed = true; stopTick(); clearTimeout(asked); },
  };
}

function mkBtn(label, variant) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "cmcp-btn" + (variant === "primary" ? " cmcp-btn-primary" : "");
  b.textContent = label;
  return b;
}
function addRow(parent, k, v, mono, vClass) {
  const row = document.createElement("div");
  row.className = "cmcp-rp-row";
  const kk = document.createElement("span");
  kk.className = "k";
  kk.textContent = k;
  const vv = document.createElement("span");
  vv.className = "v" + (vClass ? " " + vClass : "");
  if (mono) vv.style.fontFamily = "ui-monospace,monospace";
  vv.textContent = v;
  row.append(kk, vv);
  parent.append(row);
}
