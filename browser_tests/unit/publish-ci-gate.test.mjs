// The publish job waits for CI on its own commit. These tests run that step's real shell
// code with a stand-in for `gh`, so nothing is asked of GitHub and nothing is published.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const yaml = readFileSync(new URL("../../.github/workflows/publish_action.yml", import.meta.url), "utf8");
const NAME = "      - name: CI must have passed on this commit\n";
const step = yaml.slice(yaml.indexOf(NAME)).split(/\n(?=\n? {6}(?:- |# ))/)[0];
const script = step.split("        run: |\n")[1]?.replace(/^ {10}/gm, "");

/** Runs the step. `answers`: what gh prints call by call, the last one repeating;
 *  "FAIL" makes gh fail and "HANG" makes it never answer. */
function gate(answers, attempts = 4) {
  const dir = mkdtempSync(join(tmpdir(), "ci-gate-"));
  const tool = (name, body) => {
    writeFileSync(join(dir, name), `#!/bin/bash\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  writeFileSync(join(dir, "answers"), answers.join("\n") + "\n");
  tool("gh", `echo "$*" >> "${dir}/calls"
n=$(wc -l < "${dir}/calls"); a=$(sed -n "$((n))p" "${dir}/answers"); [ -n "$a" ] || a=$(tail -1 "${dir}/answers")
case "$a" in FAIL) exit 1 ;; HANG) exec /bin/sleep 20 ;; *) echo "$a" ;; esac`);
  tool("sleep", "exit 0");
  // The real one, but with a second instead of the step's own limit.
  tool("timeout", `shift; "$@" & p=$!; ( /bin/sleep 1; kill $p 2>/dev/null ) >/dev/null 2>&1 & wait $p 2>/dev/null`);
  try {
    const run = spawnSync("bash", ["-e", "-c", script], {
      encoding: "utf8",
      timeout: 15_000,
      env: { ...process.env, PATH: dir + delimiter + process.env.PATH, GITHUB_SHA: "abc123", WAIT_ATTEMPTS: String(attempts) },
    });
    const calls = readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
    return { ok: run.status === 0, ended: run.error === undefined && run.signal === null, calls, out: run.stdout + run.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("CI is green: goes on, and asked about the push of this commit only", () => {
  const { ok, calls } = gate(["completed success"]);
  assert.ok(ok);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /--workflow ci\.yml --commit abc123 --event push /);
});

test("CI is still running: waits, and goes on once it is green", () => {
  const { ok, calls } = gate(["none", "queued ", "in_progress ", "completed success"]);
  assert.ok(ok);
  assert.equal(calls.length, 4);
});

test("CI never finishes, or never started: stops after the last attempt", () => {
  for (const state of ["in_progress ", "none"]) {
    const { ok, ended, calls } = gate([state]);
    assert.ok(ended && !ok, state);
    assert.equal(calls.length, 4);
  }
});

test("CI ended in any other way than success: stops at once", () => {
  for (const end of ["failure", "cancelled", "timed_out", "skipped", "neutral", "stale", "action_required", ""]) {
    const { ok, calls } = gate(["in_progress ", `completed ${end}`, "completed success"]);
    assert.ok(!ok, end);
    assert.equal(calls.length, 2, end);
  }
});

test("GitHub doesn't answer: a failed or a hanging question never counts as green", () => {
  assert.ok(gate(["FAIL", "completed success"]).ok);
  assert.ok(!gate(["FAIL"]).ok);
  const { ok, ended } = gate(["HANG"], 2);
  assert.ok(ended, "each question has a time limit");
  assert.ok(!ok);
});

test("nothing gets around the step: it comes before the publish, and both must run", () => {
  const publish = yaml.indexOf("      - name: Publish custom node\n");
  assert.ok(yaml.indexOf(NAME) > 0 && yaml.indexOf(NAME) < publish);
  assert.doesNotMatch(yaml, /^\s*(?:- )?(?:if|continue-on-error):/m);
  assert.equal(yaml.match(/^\s+(?:if )?comfy node publish/gm).length, 2);
  assert.ok(yaml.search(/^\s+(?:if )?comfy node publish/m) > publish);
});

test("the job has a time limit, and two runs for one commit go one after the other", () => {
  assert.ok(/^ {4}timeout-minutes: \d+$/m.test(yaml), "time limit");
  assert.ok(yaml.includes("\nconcurrency:\n  group: publish-${{ github.sha }}\n  cancel-in-progress: false\n"), "one at a time");
});
