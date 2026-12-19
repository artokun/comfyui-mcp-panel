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
  --cmcp-blue: var(--p-primary-color, #3985ee);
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
.cmcp-header, .cmcp-toolbar, .cmcp-header-actions, .cmcp-brand, .cmcp-status, .cmcp-toolbtn, .cmcp-iconbtn {
  display: flex; align-items: center;
}
.cmcp-header, .cmcp-toolbar {
  padding-inline: var(--cmcp-gutter); flex: none; gap: 0.25rem;
}
.cmcp-header { position: relative; padding-block: 0.5625rem 0.375rem; }
.cmcp-brand { gap: 0.4375rem; font-size: calc(var(--cmcp-fs) * 1.1538); font-weight: 650; letter-spacing: -0.025em; }
.cmcp-brand b { font-weight: inherit; color: var(--cmcp-accent); }
/* Use the icon part of the existing wordmark. Render its text in the user's palette. */
.cmcp-logo { display: block; width: 1.625rem; height: 1.625rem; object-fit: cover; object-position: left; max-width: none; }
.cmcp-header-actions { gap: 0.125rem; margin-inline-start: auto; }
.cmcp-iconbtn, .cmcp-toolbtn, .cmcp-status {
  color: var(--cmcp-muted); cursor: pointer; background: transparent; border: 0;
  font: inherit; font-size: var(--cmcp-label); font-weight: 500; padding: 0;
  height: var(--cmcp-hit); border-radius: var(--cmcp-radius);
  transition: color 120ms, background 120ms;
}
.cmcp-iconbtn, .cmcp-toolbtn-iconic { width: var(--cmcp-hit); justify-content: center; flex: none; }
.cmcp-iconbtn .pi, .cmcp-toolbtn-iconic .pi { font-size: calc(var(--cmcp-fs) * 1.1538); }
.cmcp-root :is(.cmcp-iconbtn, .cmcp-toolbtn, .cmcp-status, .cmcp-chip):is(:hover, [aria-expanded="true"]):enabled {
  background: var(--cmcp-hover); color: var(--cmcp-ink);
}
.cmcp-toolbtn[hidden] { display: none; }
.cmcp-iconbtn:disabled, .cmcp-toolbtn:disabled, .cmcp-toolbtn[data-soon] { opacity: 0.4; cursor: default; }
.cmcp-iconbtn.active, .cmcp-toolbtn.gate-on-deafen { color: var(--cmcp-error); }
.cmcp-toolbtn.gate-on-deafen svg { animation: cmcp-pulse 1s ease-in-out infinite; }
.cmcp-toolbtn.gate-on-blind { color: var(--cmcp-warn); }
.cmcp-status {
  padding-inline: 0.5rem; gap: 0.375rem; background: var(--cmcp-surface);
  min-width: 0; margin-inline-start: 0.25rem;
}
.cmcp-status-text, .cmcp-toolbtn span { text-overflow: ellipsis; white-space: nowrap; overflow: hidden; }
.cmcp-status .pi { font-size: var(--cmcp-fs); }
.cmcp-dot { width: 0.4375rem; height: 0.4375rem; border-radius: 50%; background: var(--cmcp-error); flex: none; }
.cmcp-dot.connected { background: var(--cmcp-ok); }
.cmcp-dot.connecting { background: var(--cmcp-warn); animation: cmcp-pulse 1.2s ease-in-out infinite; }
.cmcp-toolbar {
  padding-block: 0 0.4375rem; gap: 0.125rem; border-bottom: 1px solid var(--cmcp-line);
}
.cmcp-toolbtn { gap: 0.375rem; min-width: 0; }
.cmcp-toolbtn:not(.cmcp-toolbtn-iconic) { padding-inline: 0.4375rem; }
.cmcp-toolbtn svg { width: 0.9375rem; height: 0.9375rem; flex: none; }
.cmcp-toolbtn.cmcp-toolbtn-active { color: var(--cmcp-accent); background: var(--cmcp-tint); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--cmcp-accent) 70%, transparent); }
.cmcp-toolbtn-iconic span { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
.cmcp-spacer { flex: 1; }
/* Toolbar fit levels, set by the fit check in comfyui-mcp-panel.js. */
.cmcp-toolbar.cmcp-tb-measure { flex-wrap: nowrap; }
.cmcp-toolbar.cmcp-tb-measure .cmcp-toolbtn { flex: none; }
.cmcp-toolbar.cmcp-tb-measure .cmcp-spacer { flex: 0 0 0.5rem; }
.cmcp-toolbar.cmcp-tb-measure .cmcp-toolbtn span { overflow: visible; text-overflow: clip; }
.cmcp-toolbar .cmcp-toolbtn.cmcp-tb-nolabel > span:not([role="switch"]) {
  position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%);
}
.cmcp-toolbar .cmcp-toolbtn.cmcp-tb-nolabel { flex: none; padding-inline: 0.375rem; }
.cmcp-toolbar.cmcp-tb-compact { gap: 0; --cmcp-hit: 1.75rem; }
.cmcp-toolbar.cmcp-tb-compact .cmcp-toolbtn.cmcp-tb-nolabel { padding-inline: 0.25rem; }
.cmcp-toolbar.cmcp-tb-wrap { flex-wrap: wrap; row-gap: 0.125rem; }

/* Empty transcript */
.cmcp-empty {
  margin: auto; padding-block: 1rem; width: min(100%, 26rem);
  color: var(--cmcp-muted); text-align: start; font-size: var(--cmcp-label); line-height: 1.55;
}
.cmcp-empty > .pi { color: var(--cmcp-accent); font-size: calc(var(--cmcp-fs) * 1.7); }
.cmcp-empty-title {
  font-size: calc(var(--cmcp-fs) * 1.38); line-height: 1.3; font-weight: 600;
  color: var(--cmcp-ink); letter-spacing: -0.02em; margin-block: 0.625rem 0.375rem;
}
.cmcp-examples { display: grid; gap: 0.375rem; margin-top: 1.125rem; }
.cmcp-example {
  display: flex; align-items: center; gap: 0.625rem; padding: 0.625rem 0.75rem;
  text-align: start; font: inherit; font-weight: 500; line-height: 1.4; cursor: pointer;
  border: 1px solid var(--cmcp-line); border-radius: var(--cmcp-radius-lg);
  background: var(--cmcp-surface); color: var(--cmcp-ink); overflow-wrap: anywhere;
}
.cmcp-example:hover { border-color: var(--cmcp-accent); background: var(--cmcp-hover); }
.cmcp-example .pi { color: var(--cmcp-accent); font-size: var(--cmcp-fs); }
.cmcp-example .pi:last-child { margin-inline-start: auto; color: var(--cmcp-muted); }

/* The transcript and the tray can scroll independently of the composer. */
.cmcp-composer {
  position: relative; margin: 0.375rem var(--cmcp-gutter) var(--cmcp-gutter); flex: none;
  display: flex; flex-direction: column; background: var(--cmcp-surface);
  border: 1px solid var(--p-surface-600, #52525b); border-radius: var(--p-border-radius-xl, 12px);
  transition: border-color 120ms;
}
.cmcp-composer:focus-within { border-color: var(--cmcp-blue); }
.cmcp-composer-input {
  width: 100%; resize: none; border: none; outline: none; background: transparent;
  color: var(--cmcp-ink); font: inherit; padding: 0.75rem 0.8125rem 0.25rem;
  min-height: 2.625rem; max-height: min(7.5rem, 22cqh);
}
.cmcp-composer-input::placeholder { color: var(--cmcp-muted); opacity: 1; }
.cmcp-composer-row { display: flex; align-items: center; gap: 0.1875rem; padding: 0.25rem 0.4375rem 0.4375rem; }
.cmcp-composer .cmcp-send, .cmcp-root .cmcp-composer .cmcp-send:hover:enabled,
.cmcp-conn-pop .cmcp-btn.cmcp-connect {
  color: #fff; background: #2563d9;
}
.cmcp-composer .cmcp-send { border-radius: var(--cmcp-radius-lg); }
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
/* Stacked, so the field keeps the full width of a narrow sidebar: side by side, the
   button left room for one word of the placeholder. */
.cmcp-pair-card--prominent .cmcp-pair-row { flex-direction: column; }
.cmcp-pair-card--prominent .cmcp-input { font-size: 1rem; padding: 0.5rem 0.625rem; width: 100%; }
.cmcp-settings-body .cmcp-pair-card--prominent .cmcp-pair-row .cmcp-btn {
  font-size: 1rem; padding: 0.5rem 0.875rem; width: 100%; justify-content: center;
  color: #fff; background: #2563d9; border-color: transparent; font-weight: 600;
}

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
.cmcp-model-pop { bottom: calc(var(--cmcp-hit) + 0.75rem); max-height: min(32rem, 100cqh - 6rem); padding: 0.375rem; }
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
  .cmcp-toolbar:has(.cmcp-toolbtn:not(.cmcp-toolbtn-iconic, :first-child, [hidden])) .cmcp-toolbtn span {
    position: absolute; width: 1px; height: 1px; clip-path: inset(50%);
  }
}
@container cmcp (max-width: 21rem) {
  .cmcp-brand { font-size: var(--cmcp-label); gap: 0.25rem; }
  .cmcp-logo { width: 1.375rem; height: 1.375rem; }
  .cmcp-header { gap: 0.125rem; }
  .cmcp-header-actions .cmcp-iconbtn { width: 1.625rem; }
  .cmcp-status { padding-inline: 0.3125rem; gap: 0.25rem; margin-inline-start: 0; font-size: var(--cmcp-caption); }
  .cmcp-header:has(.cmcp-update-badge:not([hidden])) .cmcp-brand > span { display: none; }
  .cmcp-composer-row { gap: 0.125rem; }
  .cmcp-modelsearch-input { text-overflow: ellipsis; }
  .cmcp-hist-row .cmcp-hist-open > i, .cmcp-modelrow .cmcp-provtag { display: none; }
  .cmcp-composer-input { min-height: 3.5rem; }
}
@container cmcp (max-width: 18.5rem) {
  .cmcp-brand > span { display: none; }
}
@container cmcp (max-width: 16rem) {
  .cmcp-status-text, .cmcp-toolbar .cmcp-toolbtn span { position: absolute; width: 1px; height: 1px; clip-path: inset(50%); }
  .cmcp-toolbar, .cmcp-header, .cmcp-composer-row { flex-wrap: wrap; }
  .cmcp-toolbtn:not(.cmcp-toolbtn-iconic) { padding-inline: 0.25rem; }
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
