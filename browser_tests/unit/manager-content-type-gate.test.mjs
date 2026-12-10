// ComfyUI-Manager's Content-Type gate (3.45 / 4.6).
//
// Reported from a live session against a remote Manager 4.6: `nodes_install` failed
// with
//
//   Manager manager/queue/start: HTTP 400
//
// and seven tasks it had already queued sat pending forever. The body behind that
// status was "Invalid Content-Type for this endpoint. Use application/json." —
// Manager's CSRF gate, which refuses EVERY state-changing POST that does not declare
// JSON, body or not, before the handler runs. The panel attached the header only
// alongside a JSON body, so the body-less control routes went out with none.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { managerRequestInit } from "../../web/js/lib/manager-request-init.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const PANEL = readFileSync(join(ROOT, "web/js/comfyui-mcp-panel.js"), "utf8");

const GATE_BODY = "Invalid Content-Type for this endpoint. Use application/json.";

/** Manager's gate, verbatim: `if request.content_type != 'application/json': 400`. */
function gate(init) {
  if ((init?.method ?? "GET") !== "POST") return { status: 200, text: "" };
  const contentType = new Headers(init?.headers).get("content-type");
  return contentType === "application/json"
    ? { status: 200, text: "" }
    : { status: 400, text: GATE_BODY };
}

test("the reported request: a body-less queue/start POST now passes the gate", () => {
  const init = { method: "POST", ...managerRequestInit("POST") };
  assert.equal(gate(init).status, 200);
});

test("the shape it replaces is the one the gate refuses", () => {
  // What managerV2 / managerCall built for a body-less POST before this fix.
  const body = undefined;
  const before = {
    method: "POST",
    ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
  };
  assert.deepEqual(gate(before), { status: 400, text: GATE_BODY });
});

test("no body is invented to carry the header", () => {
  // Manager pins this exact shape as accepted
  // (tests/e2e/test_e2e_csrf.py::test_json_post_without_body_accepted). A made-up
  // `{}` body would reach handlers that never expected one.
  assert.deepEqual(managerRequestInit("POST"), { headers: { "Content-Type": "application/json" } });
  assert.equal("body" in managerRequestInit("POST"), false);
});

test("a POST with a body keeps the header and serializes the body", () => {
  assert.deepEqual(managerRequestInit("POST", { ui_id: "u1", kind: "install" }), {
    headers: { "Content-Type": "application/json" },
    body: '{"ui_id":"u1","kind":"install"}',
  });
});

test("read-only requests get no Content-Type", () => {
  for (const method of [undefined, "GET", "get", "HEAD"]) {
    assert.deepEqual(managerRequestInit(method), {}, String(method));
  }
});

test("both Manager transports build their request through the shared rule", () => {
  // managerV2 (the /v2 dialects) and managerCall (released 3.x) are the only two
  // senders every Manager mutation goes through. If either goes back to attaching
  // the header conditionally, the body-less routes break again on one dialect and
  // nothing else in this suite would notice.
  for (const name of ["managerV2", "managerCall"]) {
    const start = PANEL.indexOf(`async function ${name}(route,`);
    assert.notEqual(start, -1, `${name} not found`);
    const fetchCall = PANEL.slice(start, PANEL.indexOf("} catch (err) {", start));
    assert.match(fetchCall, /\.\.\.managerRequestInit\(method, body\)/, name);
    assert.doesNotMatch(fetchCall, /body \? \{ headers:/, `${name} still gates the header on a body`);
  }
});

test("the reboot POST goes through the same rule", () => {
  // /v2/manager/reboot and /manager/reboot are gated too, and the reboot is sent
  // outside managerV2/managerCall because a dropped connection is its success case.
  assert.match(PANEL, /api\.fetchApi\(route, \{ method, \.\.\.managerRequestInit\(method\) \}\)/);
});
