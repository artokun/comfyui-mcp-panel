// comfyui-mcp-panel#2325 — Ctrl+Enter in the chat composer sent the message AND
// queued the workflow.
//
// The event kept bubbling to ComfyUI's window-level keybinding handler, which
// ignores text-field keystrokes only when they carry no modifier. The fake
// `coreKeybindHandler` below applies that rule as the frontend does, so a leak
// shows up here as a queued prompt.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { composerOwnsKey } from "../../web/js/lib/composer-keys.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const PANEL = readFileSync(join(ROOT, "web/js/comfyui-mcp-panel.js"), "utf8");

/** ComfyUI's rule: a keystroke from a text field is dropped only if unmodified
 *  (or Shift-only). Returns the command it would run, if any. */
function coreKeybindHandler(ev) {
  const hasModifier = ev.ctrlKey || ev.metaKey || ev.altKey;
  const reservedByTextInput = !hasModifier;
  if (reservedByTextInput && ev.target === "TEXTAREA") return null;
  if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) {
    return ev.shiftKey ? "Comfy.QueuePromptFront" : "Comfy.QueuePrompt";
  }
  if (ev.key === "s" && (ev.ctrlKey || ev.metaKey)) return "Comfy.SaveWorkflow";
  return null;
}

/** Dispatch a composer keydown: the composer's listener runs at the target, and
 *  the window listener runs only if the event was not stopped. */
function typeInComposer(init) {
  let stopped = false;
  const ev = { target: "TEXTAREA", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...init,
    stopPropagation() { stopped = true; } };
  if (composerOwnsKey(ev)) ev.stopPropagation();
  return stopped ? null : coreKeybindHandler(ev);
}

test("the reported keystroke: Ctrl+Enter no longer queues the workflow", () => {
  assert.equal(typeInComposer({ key: "Enter", ctrlKey: true }), null);
});

test("without the fix the same keystroke does reach Comfy.QueuePrompt", () => {
  const ev = { target: "TEXTAREA", key: "Enter", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false };
  assert.equal(coreKeybindHandler(ev), "Comfy.QueuePrompt");
});

test("Cmd+Enter and the queue-front variant are held too", () => {
  assert.equal(typeInComposer({ key: "Enter", metaKey: true }), null);
  assert.equal(typeInComposer({ key: "Enter", ctrlKey: true, shiftKey: true }), null);
  assert.equal(typeInComposer({ key: "Enter", metaKey: true, shiftKey: true }), null);
});

test("other workflow shortcuts typed in the composer are left alone", () => {
  assert.equal(typeInComposer({ key: "s", ctrlKey: true }), "Comfy.SaveWorkflow");
  assert.equal(composerOwnsKey({ key: "a" }), false);
  assert.equal(composerOwnsKey({ key: "Escape" }), false);
  assert.equal(composerOwnsKey(undefined), false);
});

test("the composer's keydown listener applies the rule before anything can return early", () => {
  // The slash/mention menu branch returns on Enter; if the rule sat below it, an
  // Enter that picks a menu item with Ctrl held would still leak.
  const start = PANEL.indexOf('input.addEventListener("keydown", (ev) => {\n    // While a CJK IME is composing');
  assert.notEqual(start, -1, "composer keydown listener not found");
  const body = PANEL.slice(start, PANEL.indexOf("form.requestSubmit();", start));
  const rule = body.indexOf("if (composerOwnsKey(ev)) ev.stopPropagation();");
  assert.notEqual(rule, -1, "composer keydown does not apply composerOwnsKey");
  assert.ok(rule < body.indexOf("if (!menuPop.hidden && menuItems.length)"), "rule must precede the menu branch");
  // IME composition still returns first: the commit keystroke is the IME's.
  assert.ok(body.indexOf("if (isImeComposing(ev)) return;") < rule);
});
