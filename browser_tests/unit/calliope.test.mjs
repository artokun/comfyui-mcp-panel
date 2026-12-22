import test from "node:test";
import assert from "node:assert/strict";
import {
  calliopeAddress, calliopeAddresses, calliopeChatContext, callCalliope, findCalliope, listCalliopeTools, readCalliope, readCalliopePicture,
} from "../../web/js/lib/calliope.js";

const A = "http://127.0.0.1:8247";
const B = "http://127.0.0.1:5173";
const serve = (routes) => async (url) => {
  if (!(url in routes)) throw new TypeError("Failed to fetch");
  const body = routes[url];
  return body instanceof Response ? body : new Response(typeof body === "string" ? body : JSON.stringify(body));
};
const health = { status: "ok", version: "1.8.0", dry_run: false };
const beat = { name: "add_beat", groups: ["story"], description: "Insert a beat. Order is optional.", parameters: { type: "object" } };
const actor = { name: "add_actor", groups: ["shot"], description: "Add an actor.", parameters: {} };
const host = { protocol: 1, tools: [beat, actor] };

test("an address is reduced to its origin, and anything but a web address is refused", () => {
  assert.equal(calliopeAddress(" 192.168.1.5:8247/projects "), "http://192.168.1.5:8247");
  assert.equal(calliopeAddress("https://film.local/x?y"), "https://film.local");
  for (const bad of ["", null, "javascript://alert(1)", "http://"]) assert.equal(calliopeAddress(bad), null);
});

test("Calliope is looked for beside a ComfyUI on another computer first", () => {
  assert.equal(calliopeAddresses("192.168.1.5")[0], "http://192.168.1.5:8247");
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) assert.deepEqual(calliopeAddresses(host), [A, B]);
});

test("another app on the same port, or nothing at all, is not Calliope", async () => {
  for (const routes of [{}, { [`${A}/api/health`]: "<!doctype html>" }, { [`${A}/api/health`]: { status: "ok" } }]) {
    assert.equal(await readCalliope(A, { fetchFn: serve(routes) }), null);
  }
});

test("a Calliope that can run in the panel is preferred to one that can't", async () => {
  const both = { [`${A}/api/health`]: health, [`${B}/api/health`]: health, [`${B}/api/host/tools`]: host };
  assert.deepEqual(await findCalliope([A, B], { fetchFn: serve(both) }), { address: B, version: "1.8.0", embeds: true });
  assert.equal((await findCalliope([A], { fetchFn: serve(both) })).embeds, false);
  assert.equal(await findCalliope([A, B], { fetchFn: serve({}) }), null);
});

test("the tool list is short until a tool is asked for by name", async () => {
  const fetchFn = serve({ [`${A}/api/host/tools`]: host });
  assert.deepEqual(await listCalliopeTools(A, { group: "story", fetchFn }), [
    { name: "add_beat", groups: ["story"], about: "Insert a beat" },
  ]);
  assert.deepEqual(await listCalliopeTools(A, { names: ["add_actor"], fetchFn }), [actor]);
});

test("a refused call carries Calliope's own reason", async () => {
  const refuse = (detail) => serve({ [`${A}/api/host/call`]: new Response(JSON.stringify({ detail }), { status: 422 }) });
  await assert.rejects(callCalliope(A, { tool: "get_stage" }, { fetchFn: refuse("Open a scene first") }), { message: "Open a scene first" });
  await assert.rejects(callCalliope(A, { tool: "x" }, { fetchFn: refuse([{ loc: ["body"] }]) }), /refused x \(HTTP 422\).*body/);
});

test("the agent sees an image job's picture, and is told when there is none", async () => {
  const fetchFn = serve({
    [`${A}/api/jobs/1`]: { id: 1, kind: "image", status: "done", output_paths: ["/a b/x.png"] },
    [`${A}/api/file?path=%2Fa%20b%2Fx.png`]: "pixels",
    [`${A}/api/jobs/2`]: { id: 2, kind: "video", status: "running", output_paths: [] },
  });
  const shrink = (blob) => blob.text();
  assert.deepEqual(await readCalliopePicture(A, 1, { fetchFn, shrink }), { ok: true, job_id: 1, mimeType: "image/jpeg", image: "pixels" });
  await assert.rejects(readCalliopePicture(A, 2, { fetchFn, shrink }), /Job 2 \(video, running\) has no picture/);
});

test("the agent is told where the user is", () => {
  assert.match(calliopeChatContext({ path: "/project/3", projectId: 3 }), /page \/project\/3, project 3\).*Calliope tool/);
  assert.doesNotMatch(calliopeChatContext(null), /\(/);
});
