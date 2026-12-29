// The Ollama part of the model picker: one group per server, and a row that turns into a
// field for a new one. Paste an address and click a model. A key for a server is entered
// under API Keys, like every other key; the group only has a button that goes there.
//
// The agent's bridge asks the servers, because the browser often can't reach them. This
// file draws and remembers; `scan` and `active` come from the panel, so that another kind
// of model server could use the same part.

import { isImeComposing } from "./lib/ime.js";
import { tr } from "./lib/i18n.js";
import { createModelServerStore, foundElsewhere, hasLogin, looksLikeAddress, orderModels, paramsText, serverKey, serverName, sizeText, splitName } from "./lib/model-servers.js";

const FRESH_MS = 15000; // opening the picker again within this time asks nobody
const RETRY_MS = 5000; // a server that is down, while the picker is open
const UNDO_MS = 8000;
const MAX_ROWS = 100; // in one group; the search finds the others

/** Left to right inside a sentence, in a right-to-left language too. */
const isolate = (text) => `\u2066${text}\u2069`;

const ADD_CSS = `
.cmcp-server-head { display: flex; align-items: center; min-height: 1.875rem; margin-top: 0.25rem; }
.cmcp-server-head .cmcp-pop-section { min-width: 0; padding-block: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cmcp-server-head > :first-child { flex: 1; }
.cmcp-server-name { display: flex; align-items: center; min-width: 0; height: 1.875rem; padding: 0; border: 0; border-radius: var(--cmcp-radius); background: none; font: inherit; text-align: start; cursor: text; }
.cmcp-server-name .pi { flex: none; font-size: var(--cmcp-caption); color: var(--cmcp-muted); opacity: 0; }
.cmcp-server-name:hover .pi, .cmcp-server-name:focus-visible .pi { opacity: 1; }
/* No pointer to find it with, or a narrow panel: always there. */
@media (hover: none), (pointer: coarse) { .cmcp-server-name .pi { opacity: 1; } }
@container cmcp (max-width: 18rem) { .cmcp-server-name .pi { opacity: 1; } }
.cmcp-server .cmcp-server-head .cmcp-search { min-height: 0; height: 1.75rem; margin: 0; }
.cmcp-server.down .cmcp-pop-section { opacity: 0.6; }
.cmcp-server .cmcp-modelrow { position: static; grid-template-columns: minmax(0, 1fr) auto; }
.cmcp-server .cmcp-modelrow .cmcp-provtag { display: none; }
.cmcp-server-note { margin: 0; padding: 0 0.5rem 0.5rem; font-size: var(--cmcp-label); line-height: 1.45; color: var(--cmcp-muted); overflow-wrap: anywhere; }
.cmcp-server-ask { display: flex; flex-wrap: wrap; align-items: center; gap: 0 0.5rem; padding: 0 0.5rem 0.25rem; }
.cmcp-server-ask .cmcp-server-note { flex: 1 1 8rem; padding: 0.25rem 0; }
.cmcp-log > .cmcp-server-ask { padding-inline: 0; }
.cmcp-server-do {
  flex: none; height: var(--cmcp-hit); padding: 0 0.625rem; border: 1px solid var(--cmcp-line); border-radius: var(--cmcp-radius); cursor: pointer;
  max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  background: none; color: var(--cmcp-accent); font: inherit; font-size: var(--cmcp-label); font-weight: 500;
}
.cmcp-server-do:hover { background: var(--cmcp-hover); }
.cmcp-server-add {
  position: sticky; bottom: -0.375rem; z-index: 1; margin: 0.25rem -0.375rem -0.375rem; padding: 0.375rem;
  background: var(--cmcp-surface); border-top: 1px solid var(--cmcp-line);
}
.cmcp-server-field { display: flex; align-items: center; gap: 0.25rem; }
.cmcp-server-field .cmcp-search { flex: 1; }
.cmcp-server-scan {
  flex: none; height: var(--cmcp-hit); padding: 0 0.75rem; border: 0; border-radius: var(--cmcp-radius); cursor: pointer;
  background: var(--cmcp-blue-solid); color: #fff; font: inherit; font-size: var(--cmcp-label); font-weight: 500;
}
.cmcp-server-scan:disabled { background: var(--cmcp-hover); color: var(--cmcp-muted); cursor: default; }
.cmcp-server .cmcp-modelrow:not(:has(.sub)) { height: 2rem; }
.cmcp-server .cmcp-modelrow:not(:has(.sub)) .lbl { grid-row: 1 / 3; }
.cmcp-server .cmcp-modelrow:disabled { background: none; color: var(--cmcp-muted); cursor: default; }
.cmcp-server .lbl.auto { display: flex; white-space: pre; }
.cmcp-server .lbl.auto > * { flex: none; }
.cmcp-server .lbl.auto > :last-child { display: flex; flex: 0 1 auto; min-width: 0; direction: ltr; color: var(--cmcp-muted); font-weight: 400; }
.cmcp-server .lbl.auto > :last-child span { min-width: 3ch; overflow: hidden; text-overflow: ellipsis; }
.cmcp-server .lbl.auto > :last-child span:last-child { flex: none; }
.cmcp-server-add .cmcp-server-note { padding: 0 0.25rem 0.5rem; color: var(--cmcp-ink); }
.cmcp-server-field input { text-overflow: ellipsis; }
.cmcp-server-add .cmcp-server-note.quiet { padding: 0.375rem 0.25rem; color: var(--cmcp-muted); }
.cmcp-server-add .cmcp-server-note:empty { display: none; }
@container cmcp (max-width: 16rem) {
  .cmcp-server-field { flex-wrap: wrap; }
  .cmcp-server-field .cmcp-search { flex-basis: 100%; }
  .cmcp-server-scan { flex: 1; }
}
@media (prefers-reduced-motion: reduce) { .cmcp-server .pi-spin { animation: none; } }
`;

let styled = false;
function injectStyle() {
  if (styled) return;
  styled = true;
  const style = document.createElement("style");
  style.textContent = ADD_CSS;
  document.head.appendChild(style);
}

function make(tag, className, text) {
  const el = document.createElement(tag);
  el.className = className;
  if (text !== undefined) el.textContent = text;
  if (tag === "button") el.type = "button";
  return el;
}

/** A sentence and the one button that helps. Also used for a chat line about a key. */
export function sentenceWithButton(text, label, act) {
  injectStyle();
  const box = make("div", "cmcp-server-ask");
  const button = make("button", "cmcp-server-do", label);
  button.addEventListener("click", (ev) => {
    ev.stopPropagation(); // the row can be gone by the time the page asks whether it was inside
    act(button);
  });
  box.append(make("p", "cmcp-server-note", text), button);
  return box;
}

/** What the button to a server's key says. */
export const keyButtonText = (refused) => (refused ? tr("model_servers.change_key", "Change key") : tr("model_servers.add_key", "Add key"));

/**
 * @param {object} deps
 * @param {() => Storage} deps.storage
 * @param {(address: string) => Promise<object|null>} deps.scan the bridge's answer, or null;
 *   the promise has a `cancel`
 * @param {(address: string, inUse: boolean) => () => void} deps.forget a server was removed:
 *   its key goes too, and the agent leaves it if it is in use. Returns what undoes that.
 * @param {(address: string, refused: boolean) => void} deps.openKeys shows the server's entry
 *   under API Keys, and makes one if there is none
 * @param {(address: string, label: string) => void} deps.renamed
 * @param {() => boolean} deps.using is Ollama the provider in use?
 * @param {() => string} deps.here the name of the agent's own computer
 * @param {() => {address: string, api: string, fixed?: boolean}|null} deps.active the server
 *   the agent uses; null when the bridge can't scan
 * @param {() => boolean} deps.connected
 * @param {() => boolean} deps.open is the picker open?
 * @param {() => string|null} deps.autoNow the model in use, when the agent is on Auto
 * @param {() => object[]} deps.known the models of the active server, from before a scan
 * @param {() => string[]} deps.pinned
 * @param {(m: object, index: number) => HTMLElement} deps.row
 * @param {(icon: string, title: string) => HTMLButtonElement} deps.iconBtn
 * @param {() => void} deps.changed draw again
 * @param {(m: object) => void} deps.found a server has answered that the person waits for;
 *   `m` is the row for Enter: Auto when it has a model there, else the first one
 * @param {() => void} deps.focusSearch
 */
export function createModelServers(deps) {
  injectStyle();
  const store = createModelServerStore(deps.storage);
  const scans = new Map(); // server key -> { busy, at, result }
  let fresh = []; // found in this page and not used yet
  let field = null; // while the field for a new server is open: { busy, note, cancel }
  let naming = null; // the key of the server that is being renamed
  let removed = null; // for a few seconds: { name, before, inUse, undo, timer }
  let awaited = ""; // the server whose key is being entered
  let retry = 0;

  const groupsEl = make("div", "cmcp-servers");
  const addEl = make("div", "cmcp-server-add");

  // Both fields are made once, so that drawing again never takes the text or the cursor away.
  const textField = (label) => {
    const el = document.createElement("input");
    el.type = "text";
    el.spellcheck = false;
    el.autocapitalize = "off";
    el.autocomplete = "off";
    if (label) el.setAttribute("aria-label", label);
    return el;
  };
  const input = textField(tr("model_servers.address", "Address of the Ollama server"));
  input.placeholder = tr("model_servers.address_example", "gpu-box or 192.168.1.20");
  const inputWrap = make("label", "cmcp-search");
  inputWrap.append(input);
  const nameInput = textField();
  nameInput.maxLength = 60;
  const nameWrap = make("label", "cmcp-search");
  nameWrap.append(nameInput);
  const scanBtn = make("button", "cmcp-server-scan");
  const cancelBtn = deps.iconBtn("pi-times", tr("panel.cancel", "Cancel"));
  const note = make("p", "cmcp-server-note");
  note.setAttribute("role", "status");
  const fieldRow = make("div", "cmcp-server-field");
  fieldRow.append(inputWrap, scanBtn, cancelBtn);

  const addBtn = make("button", "cmcp-popover-item");
  const addPlus = make("i", "pi pi-plus");
  addPlus.setAttribute("aria-hidden", "true");
  const addLabel = make("span", "lbl");
  addBtn.append(addPlus, addLabel);
  addBtn.addEventListener("click", (ev) => {
    ev.stopPropagation(); // the row is gone by the time the page asks whether it was inside
    openField(true);
  });

  const isActive = (address) => {
    const active = deps.active();
    return !!active && serverKey(active.address) === serverKey(address);
  };

  /** The one the agent uses comes first, then this computer, then the added ones. */
  function servers() {
    const active = deps.active();
    if (!active) return [];
    if (active.fixed) return [{ address: active.address, api: active.api }];
    const list = [{ address: active.address, api: active.api }, { address: "", api: "ollama" }, ...store.list(), ...fresh];
    const seen = new Set();
    return list.filter(({ address }) => !seen.has(serverKey(address)) && seen.add(serverKey(address)));
  }

  function modelsOf({ address }) {
    const result = scans.get(serverKey(address))?.result;
    if (result) return result.status === "found" ? orderModels(result.models, deps.pinned()) : [];
    return isActive(address) ? deps.known() : [];
  }

  function describe(m) {
    if (m.cloud) return tr("model_servers.cloud", "Runs on Ollama's servers");
    if (m.tools === false) return tr("model_servers.no_tools", "Can't use tools, so the agent can't work with it");
    return [m.loaded ? tr("model_servers.loaded", "Loaded") : "", paramsText(m.params), sizeText(m.size)].filter(Boolean).join(" · ");
  }

  const nameOf = (address) => (serverKey(address) ? store.label(address) || serverName(address) : deps.here());
  /** In a sentence about the connection, the port is always there. */
  const inSentence = (address) => {
    const label = store.label(address);
    return label ? `${label} (${isolate(serverName(address, true))})` : isolate(serverName(address, true));
  };

  function rowsOf(server) {
    const result = scans.get(serverKey(server.address))?.result;
    return modelsOf(server).map((m) => ({
      id: m.id,
      label: m.label ?? m.id,
      small: describe(m),
      efforts: [],
      server: serverKey(server.address) ? (result?.address ?? server.address) : "",
      serverName: nameOf(server.address),
      api: result?.api ?? server.api,
    }));
  }

  /** "Auto", the first row of a server with models. `model` is what it uses there now, null
   *  when there is none it loads by itself, undefined when that isn't known. */
  function autoOf(server) {
    const [first] = rowsOf(server);
    if (!first) return null;
    const model = (isActive(server.address) && deps.autoNow()) || scans.get(serverKey(server.address))?.result?.auto;
    const none = model === null;
    return { ...first, id: "", label: tr("panel.auto", "Auto"), small: none ? tr("model_servers.auto_limit", "Loads only models up to 20 GB") : "", auto: true, model, none };
  }

  /** The rows that can be picked, as `draw` shows them. */
  function shownOf(server) {
    const auto = autoOf(server);
    return [...(auto && !auto.none ? [auto] : []), ...rowsOf(server).slice(0, MAX_ROWS)];
  }

  function drawAuto(auto, index) {
    const el = deps.row(auto, index);
    if (auto.none) {
      el.disabled = true;
      el.removeAttribute("aria-posinset");
    } else if (auto.model) {
      const name = make("span", "");
      name.append(...splitName(auto.model).filter(Boolean).map((part) => make("span", "", part)));
      const label = el.querySelector(".lbl");
      label.classList.add("auto");
      label.replaceChildren(make("span", "", auto.label), make("span", "", " · "), name);
      el.title = `${auto.label} · ${auto.model}`;
      el.setAttribute("aria-label", `${auto.label}, ${auto.model}`);
    }
    return el;
  }

  /** What to say about a server without models: what is wrong, and the one thing to do. */
  function problem(address, result, listed) {
    if (!result) return tr("model_servers.no_answer", "The agent didn't answer. Scan again.");
    if (result.status === "bad_address") {
      return /(?:^|[/@=\s"'])(?:0\.0\.0\.0|\[?::\]?)(?=$|[:/\s"'])/.test(address)
        ? tr("model_servers.any_address", "That address only works on the server itself. Type the server's name or IP address.")
        : tr("model_servers.bad_address", "That isn't an address. Type one like gpu-box or 192.168.1.20:11434.");
    }
    const server = serverKey(address) ? inSentence(address) : nameOf(address);
    if (result.status === "unreachable") {
      if (result.reason === "link_local") return tr("model_servers.link_local", "The agent doesn't scan link-local addresses. Use the server's usual address, such as 192.168.1.20.");
      if (!serverKey(address)) return tr("model_servers.unreachable_here", "Ollama isn't running. Start it, then scan again.");
      if (result.reason === "no_host") return tr("model_servers.no_host", "Can't find {server}. Check the name, or use the IP address.", { server });
      if (result.reason === "certificate") return tr("model_servers.certificate", "The agent doesn't trust the certificate of {server}. Use its http:// address.", { server });
      if (result.reason !== "refused") return tr("model_servers.silent", "{server} doesn't answer. Check that it's on and that its firewall lets the agent in.", { server });
      return listed
        ? tr("model_servers.stopped", "Nothing answers on {server}. Start Ollama there and its models appear here.", { server })
        : tr("model_servers.refused", "{server} refuses the connection. Start Ollama there with OLLAMA_HOST=0.0.0.0 to let other computers in.", { server });
    }
    if (result.status === "empty") return tr("model_servers.empty", "{server} has no chat models yet. Add one there with ollama pull, then scan again.", { server });
    if (result.status === "needs_key") {
      return result.keySent
        ? tr("model_servers.key_refused", "{server} doesn't accept the key.", { server })
        : tr("model_servers.needs_key", "{server} asks for a key.", { server });
    }
    return tr("model_servers.not_a_server", "{server} answers, but it isn't an Ollama server. Check the address and the port.", { server });
  }

  async function scanServer(address, quiet = false) {
    const key = serverKey(address);
    const entry = scans.get(key) ?? {};
    if (entry.busy) return entry.busy;
    const asked = deps.scan(address);
    scans.set(key, { ...entry, busy: asked, quiet });
    if (!quiet) deps.changed();
    const result = await asked;
    // Nothing to draw when a server that is down is still down.
    const same = quiet && !!result && result.status === entry.result?.status && result.reason === entry.result.reason && result.status !== "found";
    // An agent that didn't answer says nothing about the server.
    scans.set(key, { at: Date.now(), result: result ?? (quiet ? entry.result : result) });
    if (!same) deps.changed();
    return result;
  }

  /** When the picker opens, and when the pointer comes near its button. */
  function refresh() {
    if (!deps.active() || !deps.connected()) return;
    for (const { address } of servers()) {
      if (Date.now() - (scans.get(serverKey(address))?.at ?? 0) > FRESH_MS) void scanServer(address);
    }
    if (!retry) retry = setTimeout(retryDown, RETRY_MS);
  }

  function retryDown() {
    retry = 0;
    if (!deps.open()) return;
    if (deps.active() && deps.connected()) {
      for (const { address } of servers()) {
        const { result, at } = scans.get(serverKey(address)) ?? {};
        if (at && (!result || result.status === "unreachable")) void scanServer(address, true);
      }
    }
    retry = setTimeout(retryDown, RETRY_MS);
  }

  /** Shows a server that the person waits for, with a row ready for Enter. */
  function show(address) {
    const group = groupsEl.querySelector(`[data-server="${CSS.escape(serverKey(address))}"]`);
    group?.scrollIntoView({ block: "start" });
    const server = servers().find((s) => serverKey(s.address) === serverKey(address));
    const auto = server && autoOf(server);
    const first = auto?.model ? auto : server && rowsOf(server)[0];
    if (first) deps.found(first);
    else group?.querySelector(".cmcp-server-do")?.focus({ preventScroll: true });
  }

  function openField(open, text = "") {
    field = open ? { busy: false, note: "" } : null;
    if (open) input.value = text;
    drawAdd();
    if (field) input.focus({ preventScroll: true });
    else if (addBtn.isConnected) addBtn.focus({ preventScroll: true });
    else deps.focusSearch();
  }

  /** One step back: from a scan to the text, else out of the field. */
  function back() {
    if (!field?.busy) return openField(false);
    field.cancel();
    field = { busy: false, note: "" };
    drawAdd();
    input.focus({ preventScroll: true });
    input.select();
  }

  async function scanTyped() {
    const typed = input.value.trim();
    if (!typed || !field || field.busy) return;
    // It would end up in ComfyUI's settings, where every browser can read it.
    if (hasLogin(typed)) {
      field = { busy: false, note: tr("model_servers.no_login", "Leave the user name and password out of the address. If the server asks for a key, you can add it under API Keys.") };
      drawAdd();
      return;
    }
    const asked = deps.scan(typed);
    const mine = (field = { busy: true, note: tr("model_servers.scanning", "Looking for models…"), cancel: () => asked.cancel?.() });
    drawAdd();
    const result = await asked;
    if (field !== mine) return; // cancelled
    if (result?.status !== "found" && result?.status !== "needs_key") {
      field = { busy: false, note: problem(result?.status === "bad_address" ? typed : result?.address || typed, result) };
      drawAdd();
      input.focus({ preventScroll: true });
      return;
    }
    const server = { address: result.address, api: result.api, typed };
    scans.set(serverKey(server.address), { at: Date.now(), result });
    if (!servers().some((s) => serverKey(s.address) === serverKey(server.address))) fresh.push(server);
    field = null;
    deps.changed();
    show(server.address);
  }

  scanBtn.addEventListener("click", () => void scanTyped());
  cancelBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    back();
  });
  input.addEventListener("input", (ev) => {
    if (!field || field.busy) return;
    field.note = "";
    note.textContent = "";
    scanBtn.disabled = !input.value.trim();
    if (ev.inputType === "insertFromPaste") void scanTyped();
  });
  // The picker lies inside the message form: Enter must not send the message.
  const onEnter = (el, act) =>
    el.addEventListener("keydown", (ev) => {
      if (isImeComposing(ev) || ev.key !== "Enter") return;
      ev.preventDefault();
      act();
    });
  onEnter(input, () => void scanTyped());
  onEnter(nameInput, () => rename(true, true));
  nameInput.addEventListener("blur", () =>
    setTimeout(() => {
      // Drawing again takes the field out and back in; only a person's click elsewhere saves.
      if (naming !== null && document.activeElement !== nameInput) rename(true, false);
    }),
  );

  /** Ends renaming. An empty name brings the host name back. */
  function rename(save, refocus) {
    const key = naming;
    naming = null;
    const server = servers().find((s) => serverKey(s.address) === key);
    if (save && server) {
      store.add({ address: server.address, api: server.api, label: nameInput.value });
      deps.renamed(server.address, store.label(server.address));
    }
    fresh = fresh.filter((s) => !store.list().some((kept) => serverKey(kept.address) === serverKey(s.address)));
    deps.changed();
    if (refocus) groupsEl.querySelector(`[data-server="${CSS.escape(key)}"] .cmcp-server-name`)?.focus({ preventScroll: true });
  }

  function remove(address) {
    endUndo();
    const key = serverKey(address);
    const inUse = isActive(address);
    const list = servers();
    const next = list[list.findIndex((s) => serverKey(s.address) === key) + 1];
    const name = nameOf(address);
    const scan = scans.get(key);
    const wasFresh = fresh.find((s) => serverKey(s.address) === key);
    const putBack = store.remove(address);
    fresh = fresh.filter((s) => s !== wasFresh);
    scans.delete(key);
    const take = deps.forget(address, inUse);
    removed = {
      name,
      inUse,
      before: next ? serverKey(next.address) : null,
      undo() {
        endUndo();
        putBack?.();
        if (wasFresh || !putBack) fresh.push(wasFresh ?? { address, api: list.find((s) => serverKey(s.address) === key).api });
        if (scan) scans.set(key, scan);
        take?.();
        deps.changed();
        groupsEl.querySelector(`[data-server="${CSS.escape(key)}"] .cmcp-server-name`)?.focus({ preventScroll: true });
      },
      timer: setTimeout(() => {
        const focused = groupsEl.querySelector(".cmcp-server-removed")?.contains(document.activeElement);
        endUndo();
        deps.changed();
        if (focused) deps.focusSearch();
      }, UNDO_MS),
    };
    deps.changed();
    groupsEl.querySelector(".cmcp-server-removed button")?.focus({ preventScroll: true });
  }
  function endUndo() {
    clearTimeout(removed?.timer);
    removed = null;
  }

  function drawAdd() {
    const active = deps.active();
    // Why no server can be added now.
    const why = !deps.connected()
      ? tr("model_servers.connect_first", "Connect the agent to add an Ollama server.")
      : !active
        ? tr("model_servers.old_bridge", "Update comfyui-mcp to add a server here. Until then, set its address in ComfyUI's settings.")
        : active.fixed
          ? tr("model_servers.fixed", "The Ollama address is set where comfyui-mcp starts, so it can't be changed here.")
          : "";
    if (field && !why) {
      note.classList.remove("quiet");
      note.textContent = field.note;
      input.readOnly = field.busy;
      scanBtn.disabled = field.busy || !input.value.trim();
      scanBtn.textContent = tr("model_servers.scan", "Scan");
      if (fieldRow.parentNode !== addEl) addEl.replaceChildren(note, fieldRow);
      return;
    }
    // The reason takes the place of the row for someone who uses Ollama, and for others once
    // they press it.
    if (why && (field || deps.using())) {
      note.classList.add("quiet");
      note.textContent = why;
      if (addEl.firstChild !== note || addEl.childNodes.length > 1) addEl.replaceChildren(note);
      return;
    }
    field = null;
    addLabel.textContent = tr("model_servers.add", "Add an Ollama server");
    if (addBtn.parentNode !== addEl) addEl.replaceChildren(addBtn);
  }

  /** The heading: its name, which can be changed, and what can be done with the server. */
  function drawHead({ address }, { busy, quiet, result }) {
    const key = serverKey(address);
    const head = make("div", "cmcp-server-head");
    const isOllama = result?.status === "found" ? result.ollama !== false && (result.ollama || result.api === "ollama") : true;
    const title = make("div", "cmcp-pop-section", isOllama ? `Ollama · ${nameOf(address)}` : nameOf(address));
    title.title = key ? address : title.textContent;
    if (key && naming === key) {
      nameInput.placeholder = serverName(address);
      nameInput.setAttribute("aria-label", tr("model_servers.rename", "Rename {server}", { server: nameOf(address) }));
      head.append(nameWrap);
    } else if (key) {
      const button = make("button", "cmcp-server-name");
      button.setAttribute("aria-label", tr("model_servers.rename", "Rename {server}", { server: nameOf(address) }));
      button.dataset.act = "rename";
      const pencil = make("i", "pi pi-pencil");
      pencil.setAttribute("aria-hidden", "true");
      button.append(title, pencil);
      button.addEventListener("click", (ev) => {
        ev.stopPropagation();
        naming = key;
        nameInput.value = store.label(address);
        deps.changed();
        nameInput.focus({ preventScroll: true });
        nameInput.select();
      });
      head.append(button);
    } else head.append(title);
    const again = deps.iconBtn("pi-refresh", tr("model_servers.rescan", "Scan {server} again", { server: nameOf(address) }));
    again.className = "cmcp-modelrecent-x";
    again.dataset.act = "rescan";
    if (busy && !quiet) {
      again.setAttribute("aria-busy", "true");
      again.firstChild.classList.add("pi-spin");
    }
    again.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void scanServer(address);
    });
    head.append(again);
    if (key && !deps.active()?.fixed) {
      const drop = deps.iconBtn("pi-times", tr("model_servers.remove", "Remove {server}", { server: nameOf(address) }));
      drop.className = "cmcp-modelrecent-x";
      drop.dataset.act = "remove";
      drop.addEventListener("click", (ev) => {
        ev.stopPropagation();
        remove(address);
      });
      head.append(drop);
    }
    return { head, title: title.textContent };
  }

  function drawRemoved() {
    const { name, inUse, undo } = removed;
    const text = inUse
      ? tr("model_servers.removed_in_use", "Removed {server}. The agent now uses Ollama on its own computer.", { server: isolate(name) })
      : tr("model_servers.removed", "Removed {server}.", { server: isolate(name) });
    const el = sentenceWithButton(text, tr("panel.undo", "Undo"), undo);
    el.classList.add("cmcp-server-removed");
    el.setAttribute("role", "status");
    return el;
  }

  /** Draws the groups. The rows are numbered from `first`, for the arrow keys. */
  function draw(first, hidden) {
    drawAdd();
    groupsEl.hidden = hidden;
    const groups = [];
    let index = first;
    for (const server of hidden ? [] : servers()) {
      const { address } = server;
      const key = serverKey(address);
      const scan = scans.get(key) ?? {};
      const { result, at } = scan;
      const rows = rowsOf(server);
      if (removed && removed.before === key) groups.push(drawRemoved());
      // Nobody asked for Ollama on this computer, and it isn't there: say nothing.
      if (!key && !isActive(address) && !rows.length) continue;
      const group = make("div", "cmcp-server");
      group.dataset.server = key;
      group.setAttribute("role", "group");
      group.classList.toggle("down", !!at && !rows.length && result?.status !== "needs_key" && result?.status !== "empty");
      const { head, title } = drawHead(server, scan);
      group.setAttribute("aria-label", title);
      group.append(head);
      // Before the first pick on a new server: the address that the pick will use.
      if (result?.address && (server.typed || serverKey(result.address) !== key)) {
        const at = isolate(result.address);
        const elsewhere = foundElsewhere(server.typed ?? address, result.address);
        // A sentence about a key names the server already.
        if (elsewhere || result.status !== "needs_key") {
          group.append(make("p", "cmcp-server-note", elsewhere ? tr("model_servers.found_at", "Found at {address} instead.", { address: at }) : at));
        }
      }
      const auto = autoOf(server);
      for (const m of auto?.none ? [auto, ...shownOf(server)] : shownOf(server)) {
        const row = m.auto ? drawAuto(m, m.none ? -1 : index++) : deps.row(m, index++);
        row.dataset.model = m.id;
        group.append(row);
      }
      if (result?.status === "needs_key") {
        group.append(sentenceWithButton(problem(address, result, true), keyButtonText(result.keySent), () => {
          awaited = key;
          deps.openKeys(result.address, !!result.keySent);
        }));
        group.lastChild.lastChild.dataset.act = "key";
      } else {
        const say = rows.length > MAX_ROWS
          ? tr("model_servers.more", "{count} more. Search to find them.", { count: rows.length - MAX_ROWS })
          : rows.length ? "" : at ? problem(address, result, true) : tr("model_servers.scanning", "Looking for models…");
        if (say) group.append(make("p", "cmcp-server-note", say));
      }
      groups.push(group);
    }
    if (removed && removed.before === null && !hidden) groups.push(drawRemoved());
    keepPlace(() => groupsEl.replaceChildren(...groups));
  }

  /** How to find an element of a group again after drawing. */
  function placeOf(el) {
    if (el?.closest?.(".cmcp-server-removed")) return ".cmcp-server-removed button";
    const server = el?.closest?.("[data-server]")?.dataset.server;
    if (server === undefined) return null;
    const inside = el.dataset.model !== undefined ? `[data-model="${CSS.escape(el.dataset.model)}"]` : el.dataset.act ? `[data-act="${el.dataset.act}"]` : "";
    return `[data-server="${CSS.escape(server)}"] ${inside || ".cmcp-server-head"}`;
  }

  /** Call it before drawing. Null, or what gives the focus back to the same button. */
  function holdFocus() {
    const held = document.activeElement;
    const place = groupsEl.contains(held) ? placeOf(held) : null;
    return place && (() => (held === nameInput ? nameInput : groupsEl.querySelector(place))?.focus({ preventScroll: true }));
  }

  /** Draws without moving what the person looks at, or taking the focus from a button. */
  function keepPlace(redraw) {
    const refocus = holdFocus();
    let scroller = groupsEl.parentElement;
    while (scroller && scroller.scrollTop <= 0) scroller = scroller.matches(".cmcp-popover") ? null : scroller.parentElement;
    const top = scroller?.getBoundingClientRect().top ?? 0;
    const seen = scroller && [...groupsEl.querySelectorAll(".cmcp-server-head, [data-model]")].find((el) => el.getBoundingClientRect().top >= top);
    const place = placeOf(seen);
    const was = seen?.getBoundingClientRect().top;
    redraw();
    refocus?.();
    const now = place && groupsEl.querySelector(place);
    if (now) scroller.scrollTop += now.getBoundingClientRect().top - was;
  }

  return {
    groupsEl,
    addEl,
    draw,
    refresh,
    holdFocus,
    /** Every model that can be picked now, as rows of the picker. */
    rows: () => servers().flatMap(rowsOf),
    /** The same with "Auto", only as many as `draw` shows. */
    shownRows: () => servers().flatMap(shownOf),
    closeField: () => {
      field?.cancel?.();
      field = null;
      naming = null;
    },
    nameOf,
    /** What the person calls it, or "". */
    labelOf: (address) => store.label(address),
    /** The name of a server in a sentence: "on {name}". Null for the agent's own computer. */
    nameIn: (address) => (serverKey(address) ? isolate(nameOf(address)) : null),
    /** An address in the search field: scan it. False when the text isn't one. */
    offer(text) {
      if (!looksLikeAddress(text)) return false;
      openField(true, String(text).trim());
      void scanTyped();
      return true;
    },
    /** A key was saved, changed or removed under API Keys. The answer of the server, or null. */
    async keyChanged(address) {
      const key = serverKey(address);
      const known = servers().find((s) => serverKey(s.address) === key);
      await scans.get(key)?.busy;
      const result = await (known ? scanServer(known.address) : deps.scan(address));
      if (awaited === key && result?.status === "found") {
        awaited = "";
        if (deps.open()) show(address);
      }
      return result;
    },
    /** Escape goes one step back and leaves the picker open. True when it did. */
    escape(target) {
      if (naming !== null && target === nameInput) {
        rename(false, true);
        return true;
      }
      if (!field || !fieldRow.contains(target)) return false;
      back();
      return true;
    },
    /** The person picked a model on this server: remember it. */
    keep(server) {
      store.add(server);
      fresh = fresh.filter((s) => serverKey(s.address) !== serverKey(server.address));
    },
  };
}
