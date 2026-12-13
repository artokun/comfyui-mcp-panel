// comfyui-mcp-panel#2323 — the panel rendered light inside a dark ComfyUI.
//
// The panel paints with PrimeVue `--p-*` tokens; current frontends define none
// of them and never set `.dark-theme`, so the tokens were either undefined
// (hard-coded dark fallbacks, whatever the palette) or supplied by another
// extension's PrimeVue copy stuck in its light state. lib/theme-bridge.js
// re-declares them from ComfyUI's palette on the panel's own elements.
//
// The colour maths is checked in a browser (the declarations are plain CSS);
// these tests pin what a later edit can silently break: a stylesheet starting to
// paint with a token the bridge does not declare, the scope, and the wiring.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { THEME_BRIDGE_CSS, THEME_BRIDGE_SCOPE, THEME_BRIDGE_TOKENS } from "../../web/js/lib/theme-bridge.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const JS_DIR = join(ROOT, "web/js");
const SHEETS = [...readdirSync(JS_DIR).filter((f) => f.endsWith(".js")), "lib/panel-styles.js"];
const read = (f) => readFileSync(join(JS_DIR, f), "utf8");

// Tokens that are the same in PrimeVue's light and dark states, or are not
// colours at all — nothing to bridge. The panel's fallbacks cover them when
// nothing defines them.
const THEME_INDEPENDENT = /^--p-(primary-|button-primary-|focus-ring-|border-radius-|form-field-padding-|(red|green|orange|yellow|amber|blue|purple|emerald|sky|cyan|teal|pink|rose|indigo|violet|lime)-\d)/;

test("every theme-dependent --p-* token the panel paints with is bridged", () => {
  const used = new Map();
  for (const f of SHEETS) {
    for (const m of read(f).matchAll(/var\(\s*(--p-[a-z0-9-]+)/g)) {
      if (!used.has(m[1])) used.set(m[1], f);
    }
  }
  assert.ok(used.size > 20, `expected the panel to use many tokens, found ${used.size}`);
  const unbridged = [...used].filter(([t]) => !THEME_INDEPENDENT.test(t) && !(t in THEME_BRIDGE_TOKENS));
  assert.deepEqual(
    unbridged,
    [],
    "these tokens resolve to another extension's light PrimeVue values, or to a dark-only fallback — add them to THEME_BRIDGE_TOKENS",
  );
});

test("each bridged token derives only from ComfyUI's two palette anchors", () => {
  for (const [token, value] of Object.entries(THEME_BRIDGE_TOKENS)) {
    const refs = [...value.matchAll(/var\((--[a-z-]+)\)/g)].map((m) => m[1]);
    assert.ok(refs.length > 0, `${token} is a constant: it would not follow the palette`);
    for (const r of refs) assert.ok(r === "--comfy-menu-bg" || r === "--fg-color", `${token} reads ${r}`);
    // No fallback inside the var(): a missing palette must leave the token
    // invalid so each `var(--p-x, #hex)` in the panel keeps its own fallback.
    assert.ok(!/var\(--[a-z-]+\s*,/.test(value), `${token} must not carry a fallback`);
    assert.ok(!value.includes("--p-"), `${token} must not read a PrimeVue token (a cycle makes it invalid)`);
  }
});

test("the panel background is the surface it sits in, and text is the palette foreground", () => {
  assert.equal(THEME_BRIDGE_TOKENS["--p-content-background"], "var(--comfy-menu-bg)");
  assert.equal(THEME_BRIDGE_TOKENS["--p-surface-900"], "var(--comfy-menu-bg)");
  assert.equal(THEME_BRIDGE_TOKENS["--p-text-color"], "var(--fg-color)");
});

test("raised surfaces step monotonically toward the foreground", () => {
  const pct = (t) => Number(/var\(--fg-color\) (\d+)%/.exec(THEME_BRIDGE_TOKENS[t])?.[1]);
  const ladder = ["--p-surface-800", "--p-surface-700", "--p-surface-600", "--p-surface-500"].map(pct);
  assert.ok(ladder.every(Number.isFinite), `ladder: ${ladder}`);
  for (let i = 1; i < ladder.length; i++) assert.ok(ladder[i] > ladder[i - 1], `ladder not increasing: ${ladder}`);
  // Muted text must stay well clear of the surfaces it is drawn on.
  assert.ok(pct("--p-text-muted-color") >= ladder.at(-1) + 25);
});

test("the scope is the panel's own elements, never :root", () => {
  const selectors = THEME_BRIDGE_SCOPE.split(",").map((s) => s.trim());
  assert.deepEqual(selectors, [".cmcp-root", 'body > [class*="cmcp-"]']);
  assert.ok(!/(^|[\s,}])(:root|html|body)\s*\{/.test(THEME_BRIDGE_CSS), "must not re-theme other extensions");
  assert.ok(!THEME_BRIDGE_CSS.includes("@layer"), "must stay unlayered to beat a PrimeVue copy's @layer primevue");
});

test("everything the panel mounts on <body> with tokens in its style carries a cmcp- class", () => {
  // The toast is the one body-level element styled inline; without a class it is
  // outside the scope and takes the stuck-light token for its background.
  const modal = read("cmcp-modal.js");
  assert.match(modal, /const t = el\("div", "cmcp-toast", msg\);/);
  // …and its text must follow the bridged surface it sits on, not stay white.
  assert.match(modal, /background:var\(--p-surface-800,#27272a\);" \+\s*"color:var\(--p-text-color,#fafafa\)/);
});

test("the panel stylesheet ships the bridge", () => {
  const panel = read("comfyui-mcp-panel.js");
  const fn = panel.slice(panel.indexOf("function ensureStyles()"));
  assert.match(fn.slice(0, 700), /tag\.textContent = THEME_BRIDGE_CSS;\s*tag\.textContent \+= PANEL_CSS;/);
});
