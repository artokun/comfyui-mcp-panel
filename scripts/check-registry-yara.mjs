#!/usr/bin/env node
// Local replica of the Comfy Registry's `python_network_operations` YARA rule.
//
// WHY THIS EXISTS. ci.yml already has a "registry parity" step, but it covers only
// SUSP_SVG_Onload_Onerror and the process-spawn literals. The registry added a
// network-operations rule family, and because nothing here knew about it, CI stayed
// green through EIGHT consecutive flagged releases (0.15.96 - 0.15.103). A parity
// gate that does not track the ruleset is not a parity gate.
//
// The patterns are NOT guessed. The registry publishes the matched pattern name per
// finding at GET /nodes/<id>/versions?include_status_reason=true (metadata.matched_patterns):
//
//   $socket3            .connect(            litegraph slot wiring
//   $socket4            .bind(               JavaScript Function.prototype.bind
//   $socket_stage_recv  .send( / .sendall( / .recv(   socket traffic, EITHER DIRECTION
//   $http5              aiohttp.ClientSession
//
// It also reports socket.socket( and socket.create_connection(. That rule's id here is ours.
//
// WHITESPACE IS ALLOWED BEFORE THE PAREN: web/changelog.json was flagged on the prose
// "Function.prototype.bind (#1867)", where the changelog generator's own " (#N)" suffix
// supplied the paren.
//
// COMMENTS ARE STRIPPED IN CODE FILES, NOT DATA FILES. Calibrated on v0.15.103:
//   flagged  rehello-gate.js:573         entry.send();                      (code)
//   flagged  restart-tab-identity.js:150 socket.send(...)                   (code)
//   NOT      completion-delivery-diagnostics.js:4   // ... WebSocket.send() ...
//   NOT      connect-verify.js:3                    // ... LGraphNode.connect(...) ...
//   flagged  web/changelog.json:1        prose - JSON has no comments to strip
//
// One finding per (rule, file), as the registry reports. Line numbers are not part of
// the identity: the registry's own anchor drifts as a file grows.
//
// SCAN THE PACKAGED ARCHIVE, NEVER THE REPO (#1886). The registry reads node.zip.
// The working tree still contains every trigger in tests and scripts; the published
// pack does not. A repo-wide grep would have called the clean 0.15.113 dirty, and
// a scan that only knew about the rules it already modelled stayed green through
// ten flagged releases. Default CLI path = git-tracked minus .comfyignore, which
// is what `comfy node publish` packs. `--archive DIR` scans a packed tree as-is.

import { readFileSync, readdirSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const RULES = [
  { id: "$socket3", re: /\.connect\s*\(/ },
  { id: "$socket4", re: /\.bind\s*\(/ },
  // READS COUNT TOO. v0.15.111 flagged __init__.py on this rule anchored at
  // `chunk = probe.recv(4096)` — after the only .sendall( calls in that file had been
  // refactored away. The rule's own NAME says recv; we all read it as "send" and the
  // replica under-reported for it. `send`/`sendall`/`recv` are evidenced by real
  // verdicts; `sendto`/`recvfrom`/`recv_into` are included as the conservative
  // superset, because this gate must fail CLOSED — a miss ships a flagged release.
  { id: "$socket_stage_recv", re: /\.(?:send(?:all|to)?|recv(?:from|_into)?)\s*\(/ },
  { id: "$http5", re: /aiohttp\s*\.\s*ClientSession/ },
  { id: "socket", re: /socket\s*\.\s*(?:socket|create_connection)\s*\(/ },
  // The registry's rule for reading or changing environment variables. It hasn't published
  // its pattern names for this pack, so these ids are ours.
  { id: "env", rule: "python_environment_manipulation", re: /os\s*\.\s*(?:environ\s*\.\s*get\s*\(|environ\s*\[|getenv\s*\(|putenv\s*\()/ },
  // Starting a program or installing a package. Not a pattern the registry has published:
  // it covers the ways that Bandit doesn't report, such as asyncio's. No file is accepted
  // for it. The pack never starts a process; an install goes through ComfyUI-Manager.
  {
    id: "process",
    rule: "process_start",
    re: /asyncio\s*\.\s*create_subprocess_(?:exec|shell)\s*\(|\bsubprocess\s*\.\s*\w+\s*\(|\bimport\s+(?:subprocess|pty|multiprocessing|runpy|pip)\b|\bfrom\s+(?:subprocess|pty|multiprocessing|runpy|pip)\b|\bos\s*\.\s*(?:system|popen|startfile|fork|forkpty|exec[lv]p?e?|spawn[lv]p?e?|posix_spawnp?)\s*\(/,
  },
];

// The matches we accept, by exact file, call and number of calls. The registry's rule
// python_network_operations looks for Python network code and also matches ordinary
// JavaScript calls and release notes. A file can match two rules. Any other file, any other call or any other number fails, fewer too,
// so this list always says exactly what ships. Changing it takes a reason beside the
// change, and the same change in docs/registry-scan-exception.md.
export const EXCEPTIONS = [
  {
    file: "web/js/comfyui-mcp-panel.js",
    rule: "python_network_operations",
    calls: { ".connect(": 6, ".send(": 14 },
    reason: "WebSocket.send() to the agent the person connected, and LiteGraph's connect(), which joins two nodes.",
  },
  {
    file: "web/js/lib/unpack-link-verify.js",
    rule: "python_network_operations",
    calls: { ".connect(": 1 },
    reason: "LiteGraph's connect(), which joins two nodes.",
  },
  {
    file: "web/js/lib/restart-tab-identity.js",
    rule: "python_network_operations",
    calls: { ".send(": 1 },
    reason: "WebSocket.send() to the agent the person connected.",
  },
  {
    file: "web/changelog.json",
    rule: "python_network_operations",
    calls: { ".recv(": 1, ".bind(": 1 },
    reason: "Two old release notes that name these methods. The file is text and never runs.",
  },
  {
    file: "__init__.py",
    rule: "python_environment_manipulation",
    calls: { "os.environ.get(": 10, "os.environ[": 1 },
    reason: "Reads the agent's port, ComfyUI's address and folder, and where agent programs are installed. Nothing is changed.",
  },
  {
    file: "py/apps_routes.py",
    rule: "python_environment_manipulation",
    calls: { "os.environ.get(": 1 },
    reason: "Reads COMFYUI_MCP_APPS_DIR, the folder for saved apps. Nothing is changed.",
  },
  {
    file: "py/model_download.py",
    rule: "python_environment_manipulation",
    calls: { "os.environ.get(": 2 },
    reason: "Reads whether model downloads are allowed, and the size limit. Nothing is changed.",
  },
  {
    file: "py/training_routes.py",
    rule: "python_environment_manipulation",
    calls: { "os.environ.get(": 2 },
    reason: "Reads the two settings for the training folder. Nothing is changed.",
  },
  {
    file: "__init__.py",
    rule: "python_network_operations",
    calls: { "aiohttp.ClientSession": 1, "socket.socket(": 1 },
    reason: "Asks the launcher on this computer to start the agent, and checks whether an agent answers on its port.",
  },
  {
    file: "py/apps_routes.py",
    rule: "python_network_operations",
    calls: { "aiohttp.ClientSession": 1 },
    reason: "Queues a saved app's workflow in this ComfyUI.",
  },
  {
    file: "py/civitai_proxy.py",
    rule: "python_network_operations",
    calls: { "aiohttp.ClientSession": 2 },
    reason: "Reaches CivitAI for the browser: one session for its fixed addresses, one for redirects to public addresses only.",
  },
  {
    file: "py/model_download.py",
    rule: "python_network_operations",
    calls: { "aiohttp.ClientSession": 1 },
    reason: "Downloads a model that the user asks for.",
  },
];

function posix(p) {
  return String(p ?? "").replace(/\\/g, "/");
}

// Blank comments and string contents while PRESERVING offsets so line numbers stay true.
// Code inside a template string's ${…} is code and stays. A regular expression is skipped
// as one piece, because a quote or // inside it starts nothing.
export function stripComments(text, path) {
  const js = /\.(?:js|mjs|cjs|ts|mts|cts)$/i.test(path);
  const py = /\.py$/i.test(path);
  if (!js && !py) return text;
  let out = "";
  let i = 0;
  const blank = (n) => {
    for (const end = Math.min(text.length, i + n); i < end; i += 1) out += text[i] === "\n" ? "\n" : " ";
  };
  const blankTo = (end) => blank(end - i);
  const lineEnd = () => (text.indexOf("\n", i) + 1 || text.length + 1) - 1;
  const string = (quote) => {
    blank(quote.length);
    while (i < text.length && !text.startsWith(quote, i)) blank(text[i] === "\\" ? 2 : 1);
    blank(quote.length);
  };
  const template = () => {
    blank(1);
    while (i < text.length && text[i] !== "`") {
      if (text[i] === "\\") blank(2);
      else if (text.startsWith("${", i)) { blank(2); code(true); blank(1); }
      else blank(1);
    }
    blank(1);
  };
  // A slash divides after a value and starts a regular expression anywhere else.
  let last = ""; // the last word, or the last other sign; "value" for a string or regex
  let lastAt = -1;
  const KEYWORD = /^(?:return|typeof|case|in|of|delete|void|throw|new|else|do|await|yield|instanceof)$/;
  const startsRegex = () => KEYWORD.test(last) || !/[\w$)\]]$/.test(last);
  const regex = () => {
    blank(1);
    for (let inClass = false; i < text.length && text[i] !== "\n" && (inClass || text[i] !== "/"); ) {
      if (text[i] === "[") inClass = true;
      else if (text[i] === "]") inClass = false;
      blank(text[i] === "\\" ? 2 : 1);
    }
    blank(1);
  };
  const code = (inTemplate) => {
    let depth = 0;
    while (i < text.length) {
      const c = text[i];
      const n = text[i + 1];
      if (py && c === "#") { blankTo(lineEnd()); continue; }
      if (js && c === "/" && n === "/") { blankTo(lineEnd()); continue; }
      if (js && c === "/" && n === "*") { blankTo((text.indexOf("*/", i + 2) + 1 || text.length) + 1); continue; }
      if (c === '"' || c === "'") {
        string(py && text.startsWith(c.repeat(3), i) ? c.repeat(3) : c);
        last = "value";
        continue;
      }
      if (js && c === "`") { template(); last = "value"; continue; }
      if (js && c === "/" && startsRegex()) { regex(); last = "value"; continue; }
      if (inTemplate && c === "{") depth += 1;
      if (inTemplate && c === "}" && depth-- === 0) return;
      if (!/\s/.test(c)) {
        last = /[\w$]/.test(c) && lastAt === i - 1 && /^[\w$]/.test(last) ? last + c : c;
        lastAt = i;
      }
      out += c;
      i += 1;
    }
  };
  code(false);
  return out;
}

/**
 * Scan a packaged archive. `files` is the pack itself — every entry is a file the
 * registry would see. Callers that still have a repo must already have dropped
 * .comfyignore'd paths; this function does not second-guess that.
 */
export function scanArchive(files) {
  const findings = [];
  for (const entry of files) {
    const file = posix(entry.file);
    const text = String(entry.text ?? "");
    const scanned = stripComments(text, file);
    for (const rule of RULES) {
      const all = [...scanned.matchAll(new RegExp(rule.re.source, "g"))];
      if (!all.length) continue;
      const m = all[0];
      const calls = {};
      for (const [text] of all) {
        const call = text.replace(/\s+/g, "");
        calls[call] = (calls[call] || 0) + 1;
      }
      findings.push({
        file,
        rule: rule.id,
        line: scanned.slice(0, m.index).split("\n").length,
        match: m[0].trim(),
        calls,
      });
    }
  }
  const byFile = new Map();
  for (const f of findings) {
    if (!byFile.has(f.file)) byFile.set(f.file, []);
    byFile.get(f.file).push(f);
  }
  return { findings, byFile, files: [...byFile.keys()].sort() };
}

/** Every difference between what ships and the accepted matches, one line each. */
export function unexpectedMatches(result, exceptions = EXCEPTIONS) {
  const problems = [];
  const accepted = new Map();
  for (const { file, calls } of exceptions) accepted.set(file, { ...accepted.get(file), ...calls });
  for (const file of new Set([...result.files, ...accepted.keys()])) {
    const found = Object.assign({}, ...(result.byFile.get(file) || []).map((f) => f.calls));
    const allowed = accepted.get(file) || {};
    for (const call of new Set([...Object.keys(found), ...Object.keys(allowed)])) {
      const [has, may] = [found[call] || 0, allowed[call] || 0];
      if (has !== may) problems.push(`${file}: ${has} × ${call} (accepted: ${may})`);
    }
  }
  return problems;
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function isComfyignored(root, path) {
  try {
    execFileSync(
      "git",
      ["-c", "core.excludesFile=.comfyignore", "check-ignore", "--no-index", "-q", path],
      { cwd: root, stdio: "ignore" },
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Published archive = tracked files minus .comfyignore. `--no-index` is REQUIRED:
 * without it git reports a TRACKED file as not-ignored regardless of the pattern,
 * which silently included scripts/, registry/ and browser_tests/ and made this
 * over-report by a factor of eight.
 */
export function listShippedPaths(root) {
  const tracked = git(root, "ls-files", "-z").split("\0").filter(Boolean);
  return tracked.filter((p) => !isComfyignored(root, p));
}

export function loadShippedArchive(root) {
  return listShippedPaths(root).flatMap((file) => {
    try {
      return [{ file, text: readFileSync(resolve(root, file), "utf8") }];
    } catch {
      return [];
    }
  });
}

function walkFiles(dir, prefix = "") {
  const out = [];
  for (const name of readdirSync(dir)) {
    const rel = prefix ? `${prefix}/${name}` : name;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walkFiles(full, rel));
    else out.push(rel);
  }
  return out;
}

export function loadArchiveDir(dir) {
  return walkFiles(dir).flatMap((file) => {
    try {
      return [{ file: posix(file), text: readFileSync(join(dir, ...file.split("/")), "utf8") }];
    } catch {
      return [];
    }
  });
}

/**
 * Registry status_reason is a JSON array of findings when Flagged, the prose
 * "Passed automated checks" when Active, and empty while the version is still
 * in the scan queue.
 */
export function parseStatusReason(statusReason) {
  if (statusReason == null || statusReason === "") return [];
  if (Array.isArray(statusReason)) return statusReason;
  if (typeof statusReason === "object") {
    return Array.isArray(statusReason.findings) ? statusReason.findings : [statusReason];
  }
  const raw = String(statusReason).trim();
  if (!raw || raw === "Passed automated checks") return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Pending is a queue position, not a pass (#1886). An unscanned version is
 * neither passing nor failing; reading it as "clean" invents a verdict.
 *
 *   fail    — Flagged / Banned, or any parsed findings
 *   queued  — Pending with no findings yet
 *   pass    — Active with no findings
 *   unknown — any other status
 */
export function classifyRegistryVersion(record) {
  const status = String(record?.status ?? "");
  const findings = parseStatusReason(record?.status_reason);
  if (findings.length > 0 || /Flagged|Banned/i.test(status)) {
    return { verdict: "fail", status, findings };
  }
  if (/Pending/i.test(status)) {
    return { verdict: "queued", status, findings };
  }
  if (/Active/i.test(status)) {
    return { verdict: "pass", status, findings };
  }
  return { verdict: "unknown", status, findings };
}

export function isRegistryClean(record) {
  return classifyRegistryVersion(record).verdict === "pass";
}

function printReport(result, { json, problems, scanned }) {
  if (json) {
    console.log(JSON.stringify({ files: result.files, findings: result.findings, problems }, null, 2));
    return;
  }
  console.log(`scanned ${scanned} shipped file(s)\n`);
  for (const file of result.files) {
    console.log(`  ${file}`);
    for (const f of result.byFile.get(file)) {
      const calls = Object.entries(f.calls).map(([call, n]) => `${n} × ${call}`).join(", ");
      console.log(`      ${f.rule} first @${f.line}  ${calls}`);
    }
  }
  console.log(`\n${result.byFile.size} file(s) match a registry rule`);
  for (const problem of problems) console.log(`NOT ACCEPTED  ${problem}`);
  if (!problems.length) console.log("all of them are the accepted matches in EXCEPTIONS");
}

export function main(argv = process.argv.slice(2), { cwd } = {}) {
  const JSON_OUT = argv.includes("--json");
  const archiveIdx = argv.indexOf("--archive");
  const archiveDir = archiveIdx >= 0 ? argv[archiveIdx + 1] : null;

  const root = cwd
    || (archiveDir ? resolve(archiveDir) : git(".", "rev-parse", "--show-toplevel").trim());
  const files = archiveDir ? loadArchiveDir(resolve(archiveDir)) : loadShippedArchive(root);
  const result = scanArchive(files);
  const problems = unexpectedMatches(result);
  printReport(result, { json: JSON_OUT, problems, scanned: files.length });
  return problems.length ? 1 : 0;
}

const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) process.exit(main());
