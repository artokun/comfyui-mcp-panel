// The panel's colours, derived from ComfyUI's own palette.
//
// Every panel stylesheet paints with PrimeVue design tokens —
// `var(--p-surface-800, #27272a)`, `var(--p-text-color, #fff)` — and relied on
// the ComfyUI frontend to define them and to switch them with the theme. Current
// frontends do neither: they no longer ship PrimeVue, emit no `--p-*` token, and
// never set the `.dark-theme` class the tokens were switched by. Two results,
// both wrong (comfyui-mcp-panel#2323):
//
//   - nothing defines the tokens → every `var()` takes its hard-coded DARK
//     fallback, so the panel stays dark on a light palette and ignores custom
//     palettes entirely;
//   - another extension ships its own PrimeVue copy (Model Manager does) → the
//     tokens resolve, but to that copy's LIGHT state, permanently, since nothing
//     adds `.dark-theme`. The panel renders white with dark grey text inside a
//     dark ComfyUI. Because the tokens resolve, the dark fallbacks never apply.
//
// What every frontend version does define, on <html>, is its palette:
// `--comfy-menu-bg` (the sidebar/menu surface the panel sits in) and
// `--fg-color`. This module re-declares the tokens the panel uses from those
// two, on the panel's own elements only.
//
// The surface ladder is a MIX of the two anchors rather than a lookup of other
// palette entries, because the other entries do not form a ladder: `--content-bg`
// is lighter than the menu in one palette and darker in the next. Mixing toward
// the foreground gives a step that is lighter on a dark palette and darker on a
// light one, which is what "raised surface" means in both. The percentages
// reproduce the previous dark values on the default dark palette (#171718 /
// #fff → #252526, #3e3e3f, #515152 against the old #27272a, #3f3f46, #52525b).
//
// Scope: custom properties inherit, so declaring them on a container themes the
// subtree. `.cmcp-root` is the panel; the sub-modals, lightboxes, side-panel
// shell and toasts mount on <body>, outside it, hence the second selector. It is
// NOT declared on `:root`: that would re-theme other extensions' PrimeVue UI.
// Unlayered rules also beat a PrimeVue copy's `@layer primevue` declarations.
//
// If a palette variable is missing the declaration is invalid at computed-value
// time, the token is the guaranteed-invalid value, and each `var(--p-x, #hex)`
// in the panel falls back to its hex exactly as before — no worse than today.
//
// Status hues (`--p-primary-color`, the green/red/orange scales) are not
// bridged: they are the same in both PrimeVue states, and the panel's fallbacks
// supply them when nothing defines them.

const BG = "var(--comfy-menu-bg)";
const FG = "var(--fg-color)";

/** `pct`% of the foreground mixed into the panel background: a raised surface,
 *  a border, or muted text, depending on how far it goes. */
const toward = (pct) => `color-mix(in srgb, ${FG} ${pct}%, ${BG})`;
/** A sunken well: the background pulled toward black. */
const sunken = (pct) => `color-mix(in srgb, #000 ${pct}%, ${BG})`;

/** Token → value. The keys are every theme-dependent `--p-*` colour the panel
 *  paints with; a unit test fails when a stylesheet starts using one that is
 *  not listed here. */
export const THEME_BRIDGE_TOKENS = Object.freeze({
  "--p-text-color": FG,
  "--p-text-muted-color": toward(60),
  "--p-content-background": BG,
  "--p-content-hover-background": toward(7),
  "--p-content-border-color": toward(17),
  "--p-highlight-background": toward(12),
  "--p-surface-950": sunken(12),
  "--p-surface-900": BG,
  "--p-surface-800": toward(6),
  "--p-surface-700": toward(17),
  "--p-surface-600": toward(25),
  "--p-surface-500": toward(30),
  "--p-form-field-background": sunken(12),
  "--p-form-field-color": FG,
  "--p-form-field-border-color": toward(17),
  "--p-inputtext-background": sunken(12),
});

/** The panel root, plus anything of the panel's mounted directly on <body>. */
export const THEME_BRIDGE_SCOPE = '.cmcp-root, body > [class*="cmcp-"]';

export const THEME_BRIDGE_CSS = `
${THEME_BRIDGE_SCOPE} {
${Object.entries(THEME_BRIDGE_TOKENS).map(([k, v]) => `  ${k}: ${v};`).join("\n")}
}
`;
