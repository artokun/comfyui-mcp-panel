/**
 * Registry policy-v0.7 "credential-exfiltration" (0.15.184): the CivitAI client
 * shipped a 64-hex MeiliSearch key as a string literal and sent it from the
 * browser as `authorization: Bearer ${SEARCH_KEY}`. That is exactly the shape a
 * secret scanner flags, whether or not the key is "public".
 *
 * These scan the PUBLISHED archive (git-tracked minus .comfyignore, the same file
 * list the registry-YARA gate uses) so a credential-shaped literal cannot come
 * back in any shipped file, JS or Python.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { loadShippedArchive } from "../../scripts/check-registry-yara.mjs";
import { CivitaiClient } from "../../web/js/cmcp-civitai.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TEXT_EXT = /\.(m?js|py|json|toml|md|html|css|svg)$/i;
const shipped = loadShippedArchive(ROOT).filter(({ file }) => TEXT_EXT.test(file));

// A 64-hex run is the shape of a MeiliSearch key (and of most API keys/secrets).
const HEX64 = /(?<![0-9A-Fa-f])[0-9a-fA-F]{64}(?![0-9A-Fa-f])/g;

// The one sanctioned 64-hex literal: a SHA-256 of the vendored tool vocabulary
// (a public artefact), regenerated and gated by scripts/check-tool-vocabulary.mjs.
// It identifies a file; it authorizes nothing.
const HEX64_ALLOWED = [
  { file: "web/js/lib/vocabulary-hash.js", context: /VENDORED_VOCABULARY_HASH\s*=\s*"$/ },
];

test("the shipped-file scan actually sees the pack (guards a vacuous pass)", () => {
  const files = shipped.map((f) => f.file);
  assert.ok(files.includes("web/js/cmcp-civitai.js"), "civitai client must be in the archive");
  assert.ok(files.includes("py/civitai_proxy.py"), "civitai proxy must be in the archive");
  assert.ok(!files.some((f) => f.startsWith("browser_tests/")), "dev tests must not ship");
});

test("no shipped file contains a 64-hex key literal", () => {
  const hits = [];
  for (const { file, text } of shipped) {
    for (const m of text.matchAll(HEX64)) {
      const before = text.slice(Math.max(0, m.index - 80), m.index);
      const ok = HEX64_ALLOWED.some((a) => a.file === file && a.context.test(before));
      if (!ok) hits.push(`${file}: …${m[0].slice(0, 8)}…`);
    }
  }
  assert.deepEqual(hits, []);
});

test("no shipped file builds a Bearer header from a hard-coded literal", () => {
  const hits = [];
  for (const { file, text } of shipped) {
    // `Bearer ${NAME}` where NAME is assigned a string literal in the same file.
    for (const m of text.matchAll(/Bearer\s*\$\{\s*([A-Za-z_$][\w$]*)\s*\}/g)) {
      const name = m[1];
      const literal = new RegExp(`\\b${name.replace(/\$/g, "\\$")}\\s*=\\s*["'\`]`);
      if (literal.test(text)) hits.push(`${file}: Bearer \${${name}} (literal-assigned)`);
    }
    // `"Bearer <token>"` / `'Bearer <token>'` / Python "Bearer " + "<token>".
    for (const m of text.matchAll(/["'`]Bearer\s+[A-Za-z0-9._~+/-]{16,}/g)) {
      hits.push(`${file}: ${m[0].slice(0, 16)}…`);
    }
    for (const m of text.matchAll(/["']Bearer\s*["']\s*\+\s*["'][A-Za-z0-9._~+/-]{16,}/g)) {
      hits.push(`${file}: ${m[0].slice(0, 16)}…`);
    }
  }
  assert.deepEqual(hits, []);
});

test("the scanner rules catch the exact 0.15.184 shape (no false negative)", () => {
  const bad = 'const SEARCH_KEY =\n  "' + "ab".repeat(32) + '";\nconst h = { authorization: `Bearer ${SEARCH_KEY}` };';
  assert.equal([...bad.matchAll(HEX64)].length, 1);
  const name = /Bearer\s*\$\{\s*([A-Za-z_$][\w$]*)\s*\}/.exec(bad)[1];
  assert.ok(new RegExp(`\\b${name}\\s*=\\s*["'\`]`).test(bad));
});

test("keyword media search sends no browser-side credential and no search-host call", async () => {
  const specs = [];
  const client = new CivitaiClient({
    fetchApi: async (_path, opts) => {
      specs.push(JSON.parse(opts.body));
      return { ok: true, status: 200, json: async () => ({ result: { data: { json: { items: [] } } } }) };
    },
    apiURL: (p) => p,
  });
  await client.searchMedia("cat", { username: "someone" });
  assert.equal(specs.length, 1);
  const spec = specs[0];
  assert.equal(new URL(spec.url).hostname, "civitai.red");
  assert.ok(!/search-new|multi-search/.test(spec.url), spec.url);
  const hdrs = Object.keys(spec.headers || {}).map((k) => k.toLowerCase());
  assert.ok(!hdrs.includes("authorization"), JSON.stringify(spec.headers));
});
