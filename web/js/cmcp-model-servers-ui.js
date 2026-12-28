// The Ollama part of the model picker: one group per server, and a row that turns into a
// field for a new one. Paste an address, press Enter, click a model.
//
// The agent's bridge asks the servers, because the browser often can't reach them. This
// file draws and remembers; `scan` and `active` come from the panel, so that another kind
// of model server could use the same part.

import { isImeComposing } from "./lib/ime.js";
import { tr } from "./lib/i18n.js";
import { createModelServerStore, orderModels, paramsText, serverKey, serverName, sizeText } from "./lib/model-servers.js";

const FRESH_MS = 15000; // opening the picker again within this time asks nobody
const MAX_ROWS = 100; // in one group; the search finds the others

/** Left to right inside a sentence, in a right-to-left language too. */
const inSentence = (address) => `\u2066${serverName(address, true)}\u2069`;

const ADD_CSS = `
.cmcp-server-head { display: flex; align-items: center; min-height: 1.875rem; margin-top: 0.25rem; }
.cmcp-server-head .cmcp-pop-section { flex: 1; min-width: 0; padding-block: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cmcp-server .cmcp-modelrow { position: static; grid-template-columns: minmax(0, 1fr) auto; }
.cmcp-server-note { margin: 0; padding: 0 0.5rem 0.5rem; font-size: var(--cmcp-label); line-height: 1.45; color: var(--cmcp-muted); overflow-wrap: anywhere; }
.cmcp-server-add {
  position: sticky; bottom: -0.375rem; z-index: 1; margin: 0.25rem -0.375rem -0.375rem; padding: 0.375rem;
  background: var(--cmcp-surface); border-top: 1px solid var(--cmcp-line);
}
.cmcp-server-add .cmcp-popover-item:disabled { cursor: default; color: var(--cmcp-muted); white-space: normal; }
.cmcp-server-add .cmcp-popover-item:disabled .lbl { white-space: normal; }
.cmcp-server-field { display: flex; align-items: center; gap: 0.25rem; }
.cmcp-server-field .cmcp-search { flex: 1; }
.cmcp-server-scan {
  flex: none; height: var(--cmcp-hit); padding: 0 0.75rem; border: 0; border-radius: var(--cmcp-radius); cursor: pointer;
  background: var(--cmcp-blue-solid); color: #fff; font: inherit; font-size: var(--cmcp-label); font-weight: 500;
}
.cmcp-server-scan:disabled { background: var(--cmcp-hover); color: var(--cmcp-muted); cursor: default; }
.cmcp-server-add .cmcp-server-note { padding: 0 0.25rem 0.5rem; color: var(--cmcp-ink); }
.cmcp-server-add .cmcp-server-note:empty { display: none; }
`;

let styled = false;
function injectStyle() {
  if (styled) return;
  styled = true;
  const style = document.createElement("style");
  style.textContent = ADD_CSS;
  document.head.appendChild(style);
}

/**
 * @param {object} deps
 * @param {() => Storage} deps.storage
 * @param {(address: string) => Promise<object|null>} deps.scan the bridge's answer, or null
 * @param {() => {address: string, api: string, fixed?: boolean}|null} deps.active the server
 *   the agent uses; null when the bridge can't scan
 * @param {() => boolean} deps.connected
 * @param {() => object[]} deps.known the models of the active server, from before a scan
 * @param {() => string[]} deps.pinned
 * @param {(name: string) => string} deps.title the heading for a server
 * @param {(m: object, index: number) => HTMLElement} deps.row
 * @param {(icon: string, title: string) => HTMLButtonElement} deps.iconBtn
 * @param {() => void} deps.changed draw again
 * @param {(m: object) => void} deps.found a new server has answered; `m` is its first model
 */
export function createModelServers(deps) {
  injectStyle();
  const store = createModelServerStore(deps.storage);
  const scans = new Map(); // server key -> { busy, at, result }
  let fresh = []; // found in this page and not used yet
  let field = null; // { busy, note } while the field is open

  const groupsEl = document.createElement("div");
  groupsEl.className = "cmcp-servers";
  const addEl = document.createElement("div");
  addEl.className = "cmcp-server-add";

  // The field is made once, so that drawing again never takes the text or the cursor away.
  const input = document.createElement("input");
  input.type = "text";
  input.spellcheck = false;
  input.autocapitalize = "off";
  input.autocomplete = "off";
  input.placeholder = tr("model_servers.address_example", "gpu-box or 192.168.1.20");
  input.setAttribute("aria-label", tr("model_servers.address", "Address of the Ollama server"));
  const inputWrap = document.createElement("label");
  inputWrap.className = "cmcp-search";
  inputWrap.append(input);
  const scanBtn = document.createElement("button");
  scanBtn.type = "button";
  scanBtn.className = "cmcp-server-scan";
  const cancelBtn = deps.iconBtn("pi-times", tr("panel.cancel", "Cancel"));
  const note = document.createElement("p");
  note.className = "cmcp-server-note";
  note.setAttribute("role", "status");
  const fieldRow = document.createElement("div");
  fieldRow.className = "cmcp-server-field";
  fieldRow.append(inputWrap, scanBtn, cancelBtn);

  const addBtn = document.createElement("button");
  addBtn.type = "button";
  addBtn.className = "cmcp-popover-item";
  const addPlus = document.createElement("i");
  addPlus.className = "pi pi-plus";
  addPlus.setAttribute("aria-hidden", "true");
  const addLabel = document.createElement("span");
  addLabel.className = "lbl";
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
    const facts = [paramsText(m.params), sizeText(m.size)].filter(Boolean).join(" · ");
    if (m.tools !== false) return facts;
    return tr("model_servers.no_tools", "Can't use tools, so the agent can't work with it");
  }

  const nameOf = (address) => (serverKey(address) ? serverName(address) : tr("model_servers.this_computer", "This computer"));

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

  /** What to say about a server without models. */
  function problem(address, result) {
    const server = serverKey(address) ? inSentence(address) : nameOf(address);
    if (!result) return tr("model_servers.no_answer", "The agent didn't answer. Scan again.");
    if (result.status === "unreachable") {
      return serverKey(address)
        ? tr("model_servers.unreachable", "Can't reach {server}. Check that Ollama is running there and allows other computers.", { server })
        : tr("model_servers.unreachable_here", "Ollama isn't running on this computer. Start it, then scan again.");
    }
    if (result.status === "empty") return tr("model_servers.empty", "{server} has no chat models yet. Add one there with ollama pull, then scan again.", { server });
    if (result.status === "needs_key") return tr("model_servers.needs_key", "{server} asks for a key.", { server });
    if (result.status === "bad_address") return tr("model_servers.bad_address", "That isn't an address. Type one like gpu-box or 192.168.1.20:11434.");
    return tr("model_servers.not_a_server", "{server} answers, but it isn't an Ollama server. Check the address and the port.", { server });
  }

  async function scanServer(address) {
    const key = serverKey(address);
    const entry = scans.get(key) ?? {};
    if (entry.busy) return;
    scans.set(key, { ...entry, busy: true });
    deps.changed();
    const result = await deps.scan(address);
    scans.set(key, { busy: false, at: Date.now(), result });
    deps.changed();
  }

  /** When the picker opens. */
  function refresh() {
    if (!deps.active() || !deps.connected()) return;
    for (const { address } of servers()) {
      if (Date.now() - (scans.get(serverKey(address))?.at ?? 0) > FRESH_MS) void scanServer(address);
    }
  }

  function openField(open) {
    field = open ? { busy: false, note: "" } : null;
    if (open) input.value = "";
    drawAdd();
    if (open) input.focus({ preventScroll: true });
    else addBtn.focus({ preventScroll: true });
  }

  async function scanTyped() {
    const typed = input.value.trim();
    if (!typed || field?.busy) return;
    const mine = (field = { busy: true, note: tr("model_servers.scanning", "Looking for models…") });
    drawAdd();
    const result = await deps.scan(typed);
    if (field !== mine) return; // cancelled
    if (result?.status !== "found") {
      field = { busy: false, note: problem(result?.address || typed, result) };
      drawAdd();
      input.focus({ preventScroll: true });
      return;
    }
    const server = { address: result.address, api: result.api };
    scans.set(serverKey(server.address), { busy: false, at: Date.now(), result });
    if (!servers().some((s) => serverKey(s.address) === serverKey(server.address))) fresh.push(server);
    field = null;
    deps.changed();
    groupsEl.querySelector(`[data-server="${CSS.escape(serverKey(server.address))}"]`)?.scrollIntoView({ block: "start" });
    deps.found(rowsOf(server)[0]);
  }

  scanBtn.addEventListener("click", () => void scanTyped());
  cancelBtn.addEventListener("click", () => openField(false));
  input.addEventListener("input", () => {
    if (!field || field.busy) return;
    field.note = "";
    note.textContent = "";
    scanBtn.disabled = !input.value.trim();
  });
  // The picker lies inside the message form: Enter must not send the message.
  input.addEventListener("keydown", (ev) => {
    if (isImeComposing(ev)) return;
    if (ev.key === "Enter") {
      ev.preventDefault();
      void scanTyped();
    }
  });

  function drawAdd() {
    const active = deps.active();
    if (field && active && !active.fixed) {
      note.textContent = field.note;
      input.readOnly = field.busy;
      scanBtn.disabled = field.busy || !input.value.trim();
      scanBtn.textContent = tr("model_servers.scan", "Scan");
      if (fieldRow.parentNode !== addEl) addEl.replaceChildren(note, fieldRow);
      return;
    }
    field = null;
    const why = !deps.connected()
      ? tr("model_servers.connect_first", "Connect to add an Ollama server")
      : !active
        ? tr("model_servers.old_bridge", "Update comfyui-mcp to add an Ollama server here. Until then, set its address in ComfyUI's settings.")
        : active.fixed
          ? tr("model_servers.fixed", "The Ollama address is set where comfyui-mcp starts, so it can't be changed here.")
          : "";
    addBtn.disabled = !!why;
    addPlus.hidden = !!why;
    addLabel.textContent = why || tr("model_servers.add", "Add an Ollama server");
    if (addBtn.parentNode !== addEl) addEl.replaceChildren(addBtn);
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
      const { busy, result, at } = scans.get(key) ?? {};
      const inUse = isActive(address);
      const rows = rowsOf(server);
      // Nobody asked for Ollama on this computer, and it isn't there: say nothing.
      if (!key && !inUse && !rows.length) continue;
      const group = document.createElement("div");
      group.className = "cmcp-server";
      group.dataset.server = key;
      group.setAttribute("role", "group");
      const head = document.createElement("div");
      head.className = "cmcp-server-head";
      const title = document.createElement("div");
      title.className = "cmcp-pop-section";
      title.textContent = deps.title(nameOf(address));
      title.title = key ? serverName(address, true) : title.textContent;
      group.setAttribute("aria-label", title.textContent);
      head.append(title);
      const again = deps.iconBtn("pi-refresh", tr("model_servers.rescan", "Scan {server} again", { server: nameOf(address) }));
      again.className = "cmcp-modelrecent-x";
      again.disabled = !!busy;
      if (busy) again.firstChild.classList.add("pi-spin");
      again.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void scanServer(address);
      });
      head.append(again);
      if (key && !inUse) {
        const remove = deps.iconBtn("pi-times", tr("model_servers.remove", "Remove {server}", { server: nameOf(address) }));
        remove.className = "cmcp-modelrecent-x";
        remove.addEventListener("click", (ev) => {
          ev.stopPropagation();
          store.remove(address);
          fresh = fresh.filter((s) => serverKey(s.address) !== key);
          scans.delete(key);
          deps.changed();
        });
        head.append(remove);
      }
      group.append(head);
      for (const m of rows.slice(0, MAX_ROWS)) group.append(deps.row(m, index++));
      const say = rows.length > MAX_ROWS
        ? tr("model_servers.more", "{count} more. Search to find them.", { count: rows.length - MAX_ROWS })
        : rows.length ? "" : at ? problem(address, result) : tr("model_servers.scanning", "Looking for models…");
      if (say) {
        const p = document.createElement("p");
        p.className = "cmcp-server-note";
        p.textContent = say;
        group.append(p);
      }
      groups.push(group);
    }
    groupsEl.replaceChildren(...groups);
  }

  return {
    groupsEl,
    addEl,
    draw,
    refresh,
    /** Every model that can be picked now, as rows of the picker. */
    rows: () => servers().flatMap(rowsOf),
    /** The same, only as many as `draw` shows. */
    shownRows: () => servers().flatMap((server) => rowsOf(server).slice(0, MAX_ROWS)),
    closeField: () => { field = null; },
    /** Escape in the field closes only the field. True when it did. */
    escape(target) {
      if (!field || !fieldRow.contains(target)) return false;
      openField(false);
      return true;
    },
    /** The person picked a model on this server: remember it. */
    keep(server) {
      store.add(server);
      fresh = fresh.filter((s) => serverKey(s.address) !== serverKey(server.address));
    },
  };
}
