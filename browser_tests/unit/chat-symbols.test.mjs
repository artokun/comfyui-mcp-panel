import { test } from "node:test";
import assert from "node:assert/strict";
import { preferTextSymbols } from "../../web/js/lib/chat-symbols.js";

const windows = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/144.0.7559.173";
const desktop = { userAgent: windows + " Electron/40.4.1" };

test("text symbols default on only for Windows desktop shells", () => {
  assert.equal(preferTextSymbols(undefined, desktop), true);
  assert.equal(preferTextSymbols(null, { userAgent: windows, electronBridge: {} }), true);
  assert.equal(preferTextSymbols(undefined, { userAgent: windows }), false);
  assert.equal(preferTextSymbols(undefined, { userAgent: "Macintosh Electron/40.4.1" }), false);
  assert.equal(preferTextSymbols(undefined, { userAgent: "Linux", electronBridge: {} }), false);
  assert.equal(preferTextSymbols(), false);
});

test("a saved choice overrides host detection in both directions", () => {
  assert.equal(preferTextSymbols(false, desktop), false);
  assert.equal(preferTextSymbols(true, { userAgent: windows }), true);
  assert.equal(preferTextSymbols(true), true);
});
