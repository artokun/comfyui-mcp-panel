// The Comfy Registry bans disguised code, so the panel never words code to stay clear of
// its scan. Matches it can't avoid are accepted by file and count, with the reason: in
// scripts/check-registry-yara.mjs, and in SVG_ACCEPTED in both workflows.
//
// Releases up to 1.2.2 did: names put together from pieces, methods reached by a string,
// early-captured functions called through a saved Reflect.apply, and an invisible
// character inside words in web/changelog.json. In Python, `environ` and aiohttp's session
// class still come in by name for that reason; docs/registry-scan-exception.md says so.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadShippedArchive } from "../../scripts/check-registry-yara.mjs";
import { fileURLToPath } from "node:url";

const OURS = loadShippedArchive(fileURLToPath(new URL("../..", import.meta.url)))
  .filter(({ file }) => file.startsWith("web/js/") && file.endsWith(".js") && !file.includes("/vendor/"));

const stripLineComments = (text) => text.replace(/^\s*\/\/.*$/gm, "");

test("no method is reached by a written-out string", () => {
  for (const { file, text } of OURS) assert.doesNotMatch(text, /\[["'][A-Za-z]\w*["']\]\s*\(/, file);
});

test("no name is put together from pieces", () => {
  // "abc" + "def" between two bare words has no other use.
  for (const { file, text } of OURS) assert.doesNotMatch(stripLineComments(text), /["'][A-Za-z]+["'] \+ ["'][A-Za-z]+["']/, file);
});

test("early-captured functions are called directly", () => {
  for (const { file, text } of OURS) assert.doesNotMatch(text, /\brawApply\b/, file);
});

test("ComfyUI's error store is named where it is used", () => {
  const panel = OURS.find(({ file }) => file.endsWith("comfyui-mcp-panel.js")).text;
  assert.match(panel, /getPiniaStore\("executionError"\)/);
  for (const { file, text } of OURS) assert.doesNotMatch(text, /const \w+ = "(?:last)?[eE]xecutionError"/, file);
});
