// The panel is embedded in a resizable ComfyUI sidebar. Keep the scale, colours
// and breakpoints local. In particular, viewport media queries cannot tell a
// narrow dock from a wide one on the same canvas.
export const PANEL_CONTROLS_CSS = `
.cmcp-root {
  container: cmcp / size;
  --cmcp-base: var(--p-content-background, #18181b);
  --cmcp-ink: var(--p-text-color, #fafafa);
  --cmcp-muted: color-mix(in srgb, var(--cmcp-ink) 69%, var(--cmcp-base));
  --cmcp-line: color-mix(in srgb, var(--cmcp-ink) 14%, var(--cmcp-base));
  --cmcp-surface: color-mix(in srgb, var(--cmcp-ink) 5%, var(--cmcp-base));
  --cmcp-hover: color-mix(in srgb, var(--cmcp-ink) 9%, var(--cmcp-base));
  /* The Run button's blue, the panel's only accent. */
  --cmcp-blue: var(--primary-background, var(--p-primary-color, #0b8ce9));
  --cmcp-blue-solid: color-mix(in srgb, var(--cmcp-blue) 82%, #000);
  --cmcp-accent: color-mix(in srgb, var(--cmcp-blue) 60%, var(--cmcp-ink));
  --cmcp-tint: color-mix(in srgb, var(--cmcp-blue) 13%, var(--cmcp-base));
  --cmcp-ok: color-mix(in srgb, #18aa74 66%, var(--cmcp-ink));
  --cmcp-error: color-mix(in srgb, #f24848 68%, var(--cmcp-ink));
  --cmcp-warn: color-mix(in srgb, #f69e20 65%, var(--cmcp-ink));
  --cmcp-label: calc(var(--cmcp-fs) * 0.9231);
  --cmcp-caption: calc(var(--cmcp-fs) * 0.8462);
  --cmcp-gutter: clamp(0.625rem, 3.5cqw, 1rem);
  --cmcp-radius: var(--p-border-radius-md, 6px);
  --cmcp-radius-lg: var(--p-border-radius-lg, 10px);
  --cmcp-hit: 1.875rem;
}
.cmcp-root :where(button, input, textarea, summary, .cmcp-popover, .cmcp-bubble) { box-sizing: border-box; }
.cmcp-root :where(button, summary, [tabindex], a):focus-visible {
  outline: 2px solid var(--cmcp-accent); outline-offset: -2px;
}
.cmcp-root input[type="checkbox"] { accent-color: var(--cmcp-blue); }
.cmcp-root :where(.cmcp-log, .cmcp-popover, .cmcp-hist-list, .cmcp-modelresults, .cmcp-tray) {
  scrollbar-width: thin; scrollbar-color: var(--p-surface-600, #555) transparent;
  overscroll-behavior: contain;
}

/* Shell and tools */
.cmcp-header, .cmcp-toolbar, .cmcp-header-actions, .cmcp-status, .cmcp-toolbtn, .cmcp-iconbtn {
  display: flex; align-items: center;
}
.cmcp-header, .cmcp-toolbar {
  padding-inline: var(--cmcp-gutter); flex: none; gap: 0.25rem;
}
.cmcp-header { position: relative; height: 3rem; }
/* Connected is the normal state, so the line under the name says which AI is
   connected. Any other state is spelled out there instead. */
.cmcp-root[data-connection="connected"] .cmcp-status-text { position: absolute; width: 1px; height: 1px; clip-path: inset(50%); }
.cmcp-logo { flex: none; width: 1.5rem; height: 1.5rem; margin-inline-end: 0.375rem; object-fit: cover; object-position: left; }
.cmcp-titles { min-width: 0; line-height: 1.25; }
.cmcp-under { display: flex; gap: 0.5rem; font-size: var(--cmcp-caption); color: var(--cmcp-muted); }
.cmcp-titles :is(.cmcp-brand, .cmcp-using, .cmcp-status-text) { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cmcp-brand { margin: 0; font-size: var(--cmcp-fs); font-weight: 600; }
.cmcp-status-text::first-letter { text-transform: uppercase; }
.cmcp-root .cmcp-using:empty, .cmcp-root:not([data-connection="connected"]) .cmcp-titles .cmcp-using { display: none; }
.cmcp-header-actions { gap: 0.125rem; margin-inline-start: auto; }
.cmcp-iconbtn, .cmcp-toolbtn, .cmcp-status {
  color: var(--cmcp-muted); cursor: pointer; background: transparent; border: 0;
  font: inherit; font-size: var(--cmcp-label); font-weight: 500; padding: 0;
  height: var(--cmcp-hit); border-radius: var(--cmcp-radius);
  transition: color 120ms, background 120ms;
}
.cmcp-iconbtn { width: var(--cmcp-hit); justify-content: center; flex: none; }
.cmcp-iconbtn .pi { font-size: calc(var(--cmcp-fs) * 1.1538); }
.cmcp-root :is(.cmcp-iconbtn, .cmcp-toolbtn, .cmcp-status, .cmcp-chip):is(:hover, [aria-expanded="true"]):enabled {
  background: var(--cmcp-hover); color: var(--cmcp-ink);
}
.cmcp-toolbtn[hidden] { display: none; }
.cmcp-iconbtn:disabled, .cmcp-toolbtn:disabled, .cmcp-toolbtn[data-soon] { opacity: 0.4; cursor: default; }
.cmcp-iconbtn.active, .cmcp-toolbtn.gate-on-deafen { color: var(--cmcp-error); }
.cmcp-toolbtn.gate-on-deafen svg { animation: cmcp-pulse 1s ease-in-out infinite; }
.cmcp-toolbtn.gate-on-blind { color: var(--cmcp-warn); }
.cmcp-status {
  padding-inline: 0.5rem; gap: 0.375rem;
  min-width: 0; margin-inline-start: 0.25rem;
}
.cmcp-toolbtn span { text-overflow: ellipsis; white-space: nowrap; overflow: hidden; }
.cmcp-status .pi { font-size: var(--cmcp-fs); }
.cmcp-dot { width: 0.4375rem; height: 0.4375rem; border-radius: 50%; background: var(--cmcp-error); flex: none; }
.cmcp-dot.connected { background: var(--cmcp-ok); }
.cmcp-dot.connecting { background: var(--cmcp-warn); animation: cmcp-pulse 1.2s ease-in-out infinite; }
/* Tools: a row above the chat, or a rail beside it when the panel is wide enough. */
.cmcp-toolbar { gap: 0.125rem; padding-bottom: 0.4375rem; border-bottom: 1px solid var(--cmcp-line); }
.cmcp-toolbar .cmcp-toolbtn {
  position: relative; flex: 1 1 0; min-width: 0; height: auto; flex-direction: column; gap: 0.25rem;
  padding: 0.4375rem 0.125rem; font-size: calc(var(--cmcp-fs) * 0.8462); font-weight: 400;
}
.cmcp-toolbar .cmcp-toolbtn span { max-width: 100%; }
.cmcp-toolbtn svg { width: 1.125rem; height: 1.125rem; flex: none; }
.cmcp-toolbar .pi { font-size: 1.125rem; line-height: 1; }
.cmcp-toolbtn.cmcp-toolbtn-active { color: var(--cmcp-ink); background: var(--cmcp-hover); }
.cmcp-toolbtn.cmcp-runpod-onpod::after {
  content: ""; position: absolute; top: 0.375rem; inset-inline-end: 0.75rem;
  width: 0.4375rem; height: 0.4375rem; border-radius: 50%; background: var(--cmcp-ok);
}
.cmcp-railed { padding-right: 3.75rem; }
.cmcp-railed .cmcp-toolbar {
  position: absolute; inset-block: 0; right: 0; width: 3.75rem; box-sizing: border-box;
  flex-direction: column; align-items: stretch; gap: 0.25rem; padding: 0.5rem 0.25rem; overflow-y: auto;
  border: 0; border-left: 1px solid var(--cmcp-line);
}
.cmcp-railed .cmcp-toolbar .cmcp-toolbtn { flex: none; padding-block: 0.5625rem; }
.cmcp-railed.cmcp-rail-left { padding: 0 0 0 3.75rem; }
.cmcp-rail-left.cmcp-railed .cmcp-toolbar { right: auto; left: 0; border-left: 0; border-right: 1px solid var(--cmcp-line); }
.cmcp-feed-gates { display: flex; gap: 0.375rem; margin-top: 0.375rem; }
.cmcp-feed-gates .cmcp-toolbtn { flex: 1; justify-content: center; gap: 0.375rem; background: var(--cmcp-hover); }
.cmcp-feed-gates svg { width: 0.9375rem; height: 0.9375rem; }
.cmcp-spacer { flex: 1; }

/* Empty transcript */
.cmcp-empty { padding-block: 0.5rem 1rem; color: var(--cmcp-muted); text-align: start; }
.cmcp-empty > p { margin: 0.25rem 0 0; }
.cmcp-empty-title {
  margin: 0; font-size: calc(var(--cmcp-fs) * 1.5385); line-height: 1.3; font-weight: 600;
  color: var(--cmcp-ink); letter-spacing: -0.01em;
}
.cmcp-start-connect { margin-top: 1rem; width: 100%; min-height: 2.5rem; background: var(--cmcp-blue-solid); color: #fff; }
.cmcp-root:is([data-connection="connected"], [data-connection="connecting"]) .cmcp-start-connect { display: none; }
.cmcp-examples { display: grid; justify-items: start; gap: 0.375rem; margin-top: 1rem; }
.cmcp-example {
  padding: 0.375rem 0.6875rem; min-height: 1.875rem; text-align: start; font: inherit; line-height: 1.4;
  cursor: pointer; border: 1px solid var(--cmcp-line); border-radius: var(--cmcp-radius);
  background: none; color: var(--cmcp-ink); overflow-wrap: anywhere;
}
.cmcp-example:hover { background: var(--cmcp-hover); }

/* The transcript and the tray can scroll independently of the composer. */
.cmcp-composer {
  position: relative; margin: 0.375rem var(--cmcp-gutter) var(--cmcp-gutter); flex: none;
  display: flex; flex-direction: column; background: var(--cmcp-surface);
  border: 1px solid var(--p-surface-600, #52525b); border-radius: var(--p-border-radius-xl, 12px);
  transition: border-color 120ms;
}
.cmcp-composer:focus-within { border-color: var(--cmcp-muted); }
.cmcp-composer-input {
  width: 100%; resize: none; border: none; outline: none; background: transparent;
  color: var(--cmcp-ink); font: inherit; padding: 0.75rem 0.8125rem 0.25rem;
  min-height: 2.625rem; max-height: min(7.5rem, 22cqh);
}
.cmcp-composer-input::placeholder { color: var(--cmcp-muted); opacity: 1; }
.cmcp-composer-row { display: flex; align-items: center; gap: 0.1875rem; padding: 0.25rem 0.4375rem 0.4375rem; }
.cmcp-composer .cmcp-send, .cmcp-root .cmcp-composer .cmcp-send:hover:enabled,
.cmcp-conn-pop .cmcp-btn.cmcp-connect {
  color: #fff; background: var(--cmcp-blue-solid);
}
.cmcp-composer .cmcp-send { border-radius: 50%; }
.cmcp-root .cmcp-composer .cmcp-send:hover:enabled { filter: brightness(1.1); }
.cmcp-composer .cmcp-send:focus-visible { outline-color: #fff; outline-offset: -4px; }
.cmcp-chip {
  display: flex; align-items: center; gap: 0.3125rem; min-width: 0; overflow: hidden;
  padding-inline: 0.4375rem; height: var(--cmcp-hit); color: var(--cmcp-ink);
  border-radius: var(--cmcp-radius); font: inherit; font-size: var(--cmcp-label); font-weight: 550;
  border: none; background: transparent; cursor: pointer;
}
.cmcp-chip .name, .cmcp-chip .dim { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.cmcp-chip .name { min-width: min(4.5ch, 55%); }
.cmcp-chip .dim { color: var(--cmcp-muted); font-weight: 400; }
.cmcp-chip .pi { font-size: var(--cmcp-caption); flex: none; }
.cmcp-ctx { font-size: var(--cmcp-caption); color: var(--cmcp-muted); font-variant-numeric: tabular-nums; }
.cmcp-ring:has(+ .cmcp-ctx:empty):not([aria-pressed="true"]) { display: none; }
.cmcp-ring { flex: none; margin-inline-start: 0.25rem; transform: rotate(-90deg); }
.cmcp-ring .bg { stroke: var(--cmcp-muted); }
.cmcp-ring .fg { stroke: var(--cmcp-accent); transition: stroke-dashoffset 0.3s; }
.cmcp-composer .cmcp-attach-preview { max-height: min(12rem, 20cqh); }
.cmcp-composer .cmcp-chipstrip { max-height: min(4.75rem, 13cqh); }

/* Shared anchored menus. The downward menus and the picker have their own
   budgets to leave their trigger visible even with a tall attachment preview. */
.cmcp-popover {
  position: absolute; bottom: calc(100% + 6px); inset-inline: 0; z-index: 40; padding: 0.25rem;
  max-height: min(15rem, 42cqh); overflow-y: auto; background: var(--cmcp-surface);
  border: 1px solid var(--p-surface-600, #52525b); border-radius: var(--cmcp-radius-lg);
  box-shadow: 0 6px 24px #0003, 0 2px 6px #0001;
}
.cmcp-popover--down {
  bottom: auto; top: calc(100% + 2px); inset-inline: var(--cmcp-gutter); padding: 0;
  max-height: min(36rem, 100cqh - 4.5rem);
}
.cmcp-popover-item {
  display: flex; align-items: center; gap: 0.5rem; width: 100%; min-width: 0;
  padding: 0.4375rem 0.5rem; border: none; background: transparent; cursor: pointer;
  text-align: start; color: var(--cmcp-ink); font: inherit; font-size: var(--cmcp-label);
  border-radius: var(--cmcp-radius);
}
.cmcp-popover-item.sel, .cmcp-popover-item:hover:enabled { background: var(--cmcp-hover); }
.cmcp-popover-item .pi { font-size: var(--cmcp-fs); color: var(--cmcp-muted); flex: none; }
.cmcp-popover-item small { margin-inline-start: auto; color: var(--cmcp-muted); font-size: var(--cmcp-caption); flex: none; }
.cmcp-popover-item .lbl, .cmcp-slash small {
  flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.cmcp-popover-item.cmcp-slash .lbl { flex: 0 0 auto; }
.cmcp-slash small { text-align: end; }
.cmcp-revealing { text-overflow: clip !important; scrollbar-width: none; }
.cmcp-revealing::-webkit-scrollbar { display: none; }
.cmcp-panel-heading {
  display: flex; align-items: center; gap: 0.25rem; padding: 0.5rem 0.5rem 0.375rem 0.75rem;
  font-weight: 600; line-height: 1.3; overflow-wrap: anywhere;
}
.cmcp-panel-heading > span { flex: 1; }
.cmcp-search { display: flex; align-items: center; gap: 0.5rem; min-width: 0; }
.cmcp-search, .cmcp-advanced .cmcp-input {
  padding: 0.4375rem 0.625rem; border: 1px solid var(--p-surface-600, #52525b);
  border-radius: var(--cmcp-radius); color: var(--cmcp-muted); background: var(--cmcp-base);
  font-size: var(--cmcp-label);
}
.cmcp-search:focus-within, .cmcp-advanced .cmcp-input:focus { border-color: var(--cmcp-accent); }
.cmcp-search input {
  flex: 1; min-width: 0; padding: 0; border: none; color: var(--cmcp-ink);
  background: transparent; outline: none; font: inherit;
}
.cmcp-search input::placeholder { opacity: 1; color: var(--cmcp-muted); }

/* Connection */
.cmcp-settings-body { padding: 0 0.75rem 0.75rem; font-size: var(--cmcp-label); overflow-wrap: anywhere; }
.cmcp-settings-body .cmcp-btn {
  background: var(--cmcp-hover); color: var(--cmcp-ink); padding: 0.4375rem 0.5rem;
  border: 1px solid var(--cmcp-line); font-weight: 500; align-self: stretch; line-height: 1.4;
}
.cmcp-settings-body .cmcp-disconnect { color: var(--cmcp-error); }
.cmcp-connection-actions { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0.375rem; }
.cmcp-settings-body label, .cmcp-hist-filter {
  display: flex; align-items: center; gap: 0.5rem; cursor: pointer; padding-block: 0.5rem;
}
.cmcp-settings-body input[type=checkbox], .cmcp-hist-filter input { flex: none; margin: 0; }
.cmcp-settings-body .cmcp-link {
  background: transparent; color: var(--cmcp-muted); border: none;
  font: inherit; cursor: pointer; padding: 0.75rem 0; font-weight: 550;
}
.cmcp-settings-body .cmcp-link:hover { color: var(--cmcp-ink); }
.cmcp-advanced .cmcp-input { color: var(--cmcp-ink); font-family: ui-monospace, monospace; }
.cmcp-advanced .cmcp-label { display: block; padding-block: 0 0.25rem; }
.cmcp-settings-body .cmcp-help { border-top: 1px solid var(--cmcp-line); padding-top: 0.625rem; color: var(--cmcp-muted); }
/* Pairing card (Connect menu, https pages only). A quiet line by default; a tinted,
   bordered card when a signed bridge is waiting on the user's pairing code. The base
   rules set display, which beats the UA [hidden] rule, so re-assert it. */
.cmcp-pair-card { display: flex; flex-direction: column; gap: 0.375rem; }
.cmcp-pair-card[hidden], .cmcp-pair-row[hidden] { display: none; }
.cmcp-pair-terminal { color: var(--cmcp-muted); line-height: 1.4; }
.cmcp-pair-title { font-weight: 600; font-size: var(--cmcp-fs); }
.cmcp-pair-body { color: var(--cmcp-muted); line-height: 1.4; }
.cmcp-pair-row { display: flex; gap: 0.375rem; align-items: stretch; }
.cmcp-pair-row .cmcp-input { flex: 1; min-width: 0; }
.cmcp-pair-error { line-height: 1.4; color: var(--cmcp-error); }
.cmcp-settings-body .cmcp-pair-card .cmcp-link { padding: 0.25rem 0; text-align: start; }
.cmcp-pair-card--prominent {
  padding: 0.75rem; gap: 0.5rem; margin-bottom: 0.5rem;
  border: 1px solid var(--cmcp-blue); border-radius: var(--cmcp-radius-lg);
  background: var(--cmcp-tint);
}
.cmcp-pair-card--prominent .cmcp-pair-title { font-size: calc(var(--cmcp-fs) * 1.15); }
.cmcp-pair-card--prominent .cmcp-pair-body { color: var(--cmcp-ink); }
/* The app's own button is the first way; the code is for people who used a terminal. */
.cmcp-pair-card--prominent .cmcp-pair-terminal {
  border-top: 1px solid var(--cmcp-line); padding-top: 0.5rem;
}
/* Stacked, so the field keeps the full width of a narrow sidebar: side by side, the
   button left room for one word of the placeholder. */
.cmcp-pair-card--prominent .cmcp-pair-row { flex-direction: column; }
.cmcp-pair-card--prominent .cmcp-input { width: 100%; }
.cmcp-settings-body .cmcp-pair-card--prominent .cmcp-pair-row .cmcp-btn { width: 100%; justify-content: center; }

/* Questions above the message box: an address or a pairing code to confirm. Several of
   them scroll, so that the message box stays in view. */
.cmcp-confirmations { flex: none; max-height: 45cqh; overflow-y: auto; }
.cmcp-confirmation {
  display: flex; flex-direction: column; gap: 0.5rem;
  margin: 0.5rem 0.75rem; padding: 0.75rem; line-height: 1.4;
  border: 1px solid var(--cmcp-blue); border-radius: var(--cmcp-radius-lg);
  background: var(--cmcp-tint); color: var(--cmcp-ink);
}
.cmcp-confirmation code, .cmcp-secret-where { overflow-wrap: anywhere; }
.cmcp-confirmation code { max-height: 6rem; overflow-y: auto; font-family: ui-monospace, monospace; }
.cmcp-confirmation .cmcp-btn { background: var(--cmcp-hover); color: var(--cmcp-ink); border: 1px solid var(--cmcp-line); }
.cmcp-confirmation-row { display: flex; flex-wrap: wrap; gap: 0.375rem; }
.cmcp-secret-where { font-size: calc(var(--cmcp-fs, 0.8125rem) * 0.8369); margin-bottom: 0.4rem; }

/* Conversations */
.cmcp-history-pop:not([hidden]) { display: flex; flex-direction: column; overflow: hidden; }
.cmcp-hist-tools { padding-inline: 0.75rem; border-bottom: 1px solid var(--cmcp-line); }
.cmcp-hist-filter { font-size: var(--cmcp-label); color: var(--cmcp-muted); }
.cmcp-hist-list { overflow-y: auto; padding: 0.25rem 0.375rem; }
.cmcp-hist-group, .cmcp-pop-section, .cmcp-modelsearch-cap {
  font-size: var(--cmcp-caption); font-weight: 600; color: var(--cmcp-muted); overflow-wrap: anywhere;
  padding: 0.4375rem 0.5rem 0.25rem;
}
.cmcp-hist-row { display: flex; align-items: center; border-radius: var(--cmcp-radius); }
.cmcp-hist-row.active { background: var(--cmcp-tint); }
.cmcp-hist-row.active .cmcp-hist-open .pi, .cmcp-hist-action.on { color: var(--cmcp-accent); }
.cmcp-hist-row .cmcp-hist-open { flex: 1; }
.cmcp-hist-row.foreign-workflow .cmcp-hist-open { color: var(--cmcp-muted); cursor: not-allowed; }
.cmcp-hist-meta { display: flex; flex-direction: column; min-width: 0; flex: 1; gap: 0.0625rem; }
.cmcp-hist-meta .lbl { font-weight: 550; }
.cmcp-hist-context { display: flex; gap: 0.5rem; align-items: baseline; }
.cmcp-hist-context small { white-space: nowrap; margin: 0; font-variant-numeric: tabular-nums; }
.cmcp-hist-sub { color: var(--cmcp-muted); font-size: var(--cmcp-caption); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cmcp-hist-action, .cmcp-modelrecent-x, .cmcp-hide-provider {
  flex: none; width: 1.625rem; height: 1.875rem; border: none; padding: 0;
  color: var(--cmcp-muted); background: transparent; cursor: pointer; border-radius: var(--cmcp-radius);
}
.cmcp-hist-action:hover, .cmcp-modelrecent-x:hover, .cmcp-hide-provider:hover { background: var(--cmcp-line); color: var(--cmcp-ink); }
.cmcp-hist-action.danger:hover { color: var(--cmcp-error); }
.cmcp-hist-action .pi, .cmcp-modelrecent-x .pi, .cmcp-hide-provider .pi { font-size: var(--cmcp-label); }
.cmcp-hist-footer { padding: 0.625rem 0.75rem; border-top: 1px solid var(--cmcp-line); }
.cmcp-hist-note { margin: 0 0 0.25rem; color: var(--cmcp-muted); font-size: var(--cmcp-caption); }
.cmcp-hist-clear {
  display: flex; align-items: center; gap: 0.375rem; padding: 0.25rem 0;
  border: 0; background: transparent; color: var(--cmcp-error); cursor: pointer;
  font: inherit; font-weight: 500; font-size: var(--cmcp-label);
}
.cmcp-hist-clear:hover:enabled { text-decoration: underline; }
.cmcp-hist-clear:disabled { color: var(--cmcp-muted); cursor: not-allowed; }

/* Model, provider and reasoning effort */
.cmcp-model-pop { bottom: calc(var(--cmcp-hit) + 0.75rem); max-height: min(32rem, 100cqh - 6rem); padding: 0.375rem; scroll-padding-block: 2.75rem 3rem; }
.cmcp-model-nav:not([hidden]) {
  display: flex; gap: 0.25rem; position: sticky; top: -0.375rem; z-index: 1;
  padding-block: 0.375rem; background: var(--cmcp-surface);
}
.cmcp-model-nav button {
  min-width: 0; flex: 1; font: inherit; font-size: var(--cmcp-label); font-weight: 500;
  color: var(--cmcp-muted); background: none; border: 0; padding: 0.375rem 0.25rem;
  border-radius: var(--cmcp-radius); cursor: pointer; overflow-wrap: anywhere;
}
.cmcp-model-nav button:hover { background: var(--cmcp-hover); }
.cmcp-model-nav button[aria-pressed=true] { background: var(--cmcp-tint); color: var(--cmcp-accent); }
.cmcp-modelsearch .cmcp-search { margin: 0.25rem; }
.cmcp-modelsearch-cap:empty { display: none; }
.cmcp-modelresults { position: relative; overflow-y: auto; max-height: clamp(3rem, 100cqh - 14rem, 16rem); }
.cmcp-modelsizer { position: relative; width: 100%; }
.cmcp-modelrow, .cmcp-model-option {
  display: grid; grid-template-columns: minmax(0, 1fr) auto auto; align-items: center;
  gap: 0 0.5rem; padding: 0 0.5rem; text-align: start; width: 100%;
  background: none; border: none; color: inherit; font: inherit; cursor: pointer; border-radius: var(--cmcp-radius);
}
.cmcp-modelrow { position: absolute; inset-inline: 0; height: var(--cmcp-model-row); }
.cmcp-model-option { padding-block: 0.4375rem; grid-template-columns: minmax(0, 1fr) auto; }
.cmcp-modelrow:hover, .cmcp-modelrow.active { background: var(--cmcp-hover); }
.cmcp-modelrow .lbl, .cmcp-modelrow .sub, .cmcp-model-option small, .cmcp-provtag {
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0;
}
/* A model's name reads left to right in every language. */
.cmcp-modelrow .lbl.split { display: flex; direction: ltr; }
.cmcp-modelrow:dir(rtl) .lbl.split { justify-content: flex-end; }
.cmcp-modelrow .lbl.split span { flex: 0 1 auto; min-width: 3ch; overflow: hidden; text-overflow: ellipsis; white-space: pre; }
.cmcp-modelrow .lbl.split span:last-child { flex-shrink: 0; }
.cmcp-modelrow .lbl, .cmcp-model-option .lbl { grid-column: 1; font-weight: 500; font-size: var(--cmcp-label); }
.cmcp-modelrow .sub, .cmcp-model-option small { grid-column: 1; font-size: var(--cmcp-caption); color: var(--cmcp-muted); margin: 0; }
.cmcp-modelrow .lbl:has(+ .sub) { align-self: end; }
.cmcp-modelrow .sub { align-self: start; }
.cmcp-provtag { grid-column: 2; max-width: 10ch; font-size: var(--cmcp-caption); color: var(--cmcp-muted); }
.cmcp-model-pop .check, .cmcp-provtag { grid-row: 1 / 3; }
.cmcp-model-pop .check { grid-column: -2; color: var(--cmcp-accent); font-size: var(--cmcp-label); visibility: hidden; }
.cmcp-model-pop .check.on { visibility: visible; }
.cmcp-model-option.experimental .lbl { color: var(--cmcp-warn); white-space: normal; overflow-wrap: anywhere; }
.cmcp-option-row { display: flex; align-items: center; }
.cmcp-option-row .cmcp-modelrow { position: static; min-width: 0; }
.cmcp-modelempty { padding: 0.75rem; font-size: var(--cmcp-label); color: var(--cmcp-muted); overflow-wrap: anywhere; }

@container cmcp (max-width: 26rem) {
  .cmcp-composer .cmcp-chip .dim { display: none; }
}
@container cmcp (max-width: 21rem) {
  .cmcp-header { gap: 0.125rem; }
  .cmcp-header-actions .cmcp-iconbtn { width: 1.625rem; }
  .cmcp-status { padding-inline: 0.3125rem; gap: 0.25rem; margin-inline-start: 0; font-size: var(--cmcp-caption); }
  .cmcp-composer-row { gap: 0.125rem; }
  .cmcp-modelsearch-input { text-overflow: ellipsis; }
  .cmcp-hist-row .cmcp-hist-open > i, .cmcp-modelrow .cmcp-provtag { display: none; }
  .cmcp-composer-input { min-height: 3.5rem; }
}
@container cmcp (max-width: 16rem) {
  .cmcp-toolbar .cmcp-toolbtn span { position: absolute; width: 1px; height: 1px; clip-path: inset(50%); }
  .cmcp-header { height: auto; }
  .cmcp-toolbar, .cmcp-header, .cmcp-composer-row { flex-wrap: wrap; }
  .cmcp-composer .cmcp-chip { flex: 1 0 55%; }
  .cmcp-composer .cmcp-spacer { flex-basis: 10%; }
  .cmcp-hist-row { flex-wrap: wrap; justify-content: end; }
  .cmcp-hist-row .cmcp-hist-open { flex-basis: 100%; }
  .cmcp-connection-actions { grid-template-columns: 1fr; }
}
/* A normal 300px dock can be only 120 CSS pixels across at 250% UI
   scale. Anchor to the entire panel when the header wraps and stack controls
   rather than cutting off the picker or a history action. */
@container cmcp (max-width: 11rem) {
  .cmcp-header { position: static; }
  .cmcp-header, .cmcp-toolbar, .cmcp-composer-row { padding-inline: 0.25rem; --cmcp-hit: 1.5rem; }
  .cmcp-status { flex: none; }
  .cmcp-toolbar .cmcp-toolbtn { width: var(--cmcp-hit); flex: none; }
  .cmcp-popover--down { top: 0.25rem; inset-inline: 0.25rem; max-height: calc(100cqh - 0.5rem); }
  .cmcp-panel-heading { flex-wrap: wrap; padding: 0.375rem; }
  .cmcp-panel-heading > span { flex-basis: 100%; }
  .cmcp-hist-tools, .cmcp-settings-body, .cmcp-hist-footer { padding-inline: 0.375rem; }
  .cmcp-composer-row { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .cmcp-composer .cmcp-chip { grid-column: 2 / -1; padding-inline: 0; }
  .cmcp-composer .cmcp-ctx, .cmcp-composer .cmcp-spacer { display: none; }
  .cmcp-model-nav { flex-wrap: wrap; }
  .cmcp-model-nav button { flex-basis: 100%; }
  .cmcp-modelrow { padding-inline: 0.125rem; column-gap: 0.125rem; }
}
@container cmcp (max-height: 19rem) {
  .cmcp-header, .cmcp-toolbar { flex-wrap: nowrap; overflow-x: auto; position: static; }
  .cmcp-popover--down { top: 0.25rem; max-height: calc(100cqh - 0.5rem); }
  .cmcp-composer-input { min-height: 2rem; padding-block: 0.25rem; }
  .cmcp-log { padding-block: 0.25rem; }
  .cmcp-model-nav { position: static; }
}
@container cmcp (max-height: 28rem) {
  .cmcp-history-pop:not([hidden]) { display: block; overflow-y: auto; }
  .cmcp-toolbar, .cmcp-header { padding-block: 0.125rem; }
}
@media (prefers-reduced-motion: reduce) {
  .cmcp-root *, .cmcp-root *::before, .cmcp-root *::after { animation: none !important; transition: none !important; }
}
`;
