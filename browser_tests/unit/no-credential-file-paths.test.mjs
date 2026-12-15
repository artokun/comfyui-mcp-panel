/**
 * The Comfy Registry flagged 0.15.184 as "policy-v0.7: credential-exfiltration":
 * the pack's Python opened Claude's login file and probed Codex's and Gemini's,
 * and the result reached the browser through GET /comfyui_mcp_panel/backends.
 *
 * Sign-in status is the orchestrator's to report (it already pushes per-backend
 * readiness over the bridge). The SHIPPED pack must not open, stat or even name
 * another tool's credential/token files — comments included, because a reviewer
 * reads those too.
 *
 * Scans the published archive (git-tracked minus .comfyignore), the same file
 * set the registry receives, so dev-only tests and docs may still discuss them.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { listShippedPaths } from "../../scripts/check-registry-yara.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

// Other tools' credential/token file names and the markers that go with them.
// `auth.json` must be a whole file name: the pack's OWN civitai-oauth.json is fine.
const FORBIDDEN = [
  [/\.credentials\.json/, ".credentials.json (Claude login)"],
  [/claudeAiOauth/, "claudeAiOauth (Claude login payload)"],
  [/(?<![\w-])auth\.json/, "auth.json (Codex / pi login)"],
  [/oauth_creds(\.json)?/, "oauth_creds.json (Gemini / Qwen login)"],
  [/GEMINI_CLI_HOME/, "GEMINI_CLI_HOME (Gemini login dir)"],
  [/application_default_credentials\.json/, "gcloud ADC credentials"],
  [/[~/\\]\.(claude|codex|gemini|qwen|kimi)[/\\]/, "a path into another tool's home dot-dir"],
  [/["']\.(claude|codex|gemini)["']/, "another tool's home dot-dir as a path segment"],
];

test("no shipped file names another tool's credential files", () => {
  const shipped = listShippedPaths(ROOT);
  assert.ok(shipped.includes("__init__.py"), "enumeration must include __init__.py");
  const hits = [];
  for (const path of shipped) {
    let text;
    try {
      text = readFileSync(join(ROOT, path), "utf8");
    } catch {
      continue;
    }
    for (const [re, why] of FORBIDDEN) {
      const m = re.exec(text);
      if (m) {
        const line = text.slice(0, m.index).split("\n").length;
        hits.push(`${path}:${line}: ${why}`);
      }
    }
  }
  assert.deepEqual(hits, []);
});

test("the pattern list catches the 0.15.184 shapes", () => {
  const samples = [
    'os.path.join(home, ".claude", ".credentials.json")',
    'os.path.isfile(os.path.join(home, ".codex", "auth.json"))',
    "# <home>/.gemini/oauth_creds.json (or GEMINI_CLI_HOME when set)",
    "// (`~/.claude/.credentials.json`)",
  ];
  for (const s of samples) {
    assert.ok(FORBIDDEN.some(([re]) => re.test(s)), s);
  }
  // The panel's own file must not trip the auth.json rule.
  assert.ok(!FORBIDDEN.some(([re]) => re.test('os.path.join(d, "civitai-oauth.json")')));
});
