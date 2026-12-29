// CivitAI's pictures and videos on the page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { civitaiPicture } from "../../web/js/lib/civitai-direct.js";
import { dropMedia, dropMediaIn, fetchMedia, showMedia } from "../../web/js/lib/civitai-media.js";

const STILL = civitaiPicture("a-1", "width=450", "jpeg");
const CLIP = civitaiPicture("a-1", "transcode=true", "mp4");
const settle = () => new Promise((resolve) => setImmediate(resolve));

function fakeNode(tagName) {
  const set = [];
  const node = { tagName, events: [], dispatchEvent: (e) => node.events.push(e.type) };
  return new Proxy(node, { set(target, name, value) { set.push(name); target[name] = value; return true; }, get: (target, name) => (name === "order" ? set : target[name]) });
}

function urls(t) {
  const live = new Map();
  t.mock.method(URL, "createObjectURL", (blob) => { const url = `blob:${live.size + 1}`; live.set(url, blob); return url; });
  t.mock.method(URL, "revokeObjectURL", (url) => live.delete(url));
  return live;
}
const clip = async () => ({ status: 200, type: "video/mp4", bytes: new Uint8Array([1, 2]) });

test("a picture gets no-referrer before its address", () => {
  const img = fakeNode("IMG");
  showMedia(img, STILL, { direct: () => assert.fail("a picture needs no frame") });
  assert.deepEqual(img.order, ["referrerPolicy", "src"]);
  assert.equal(img.referrerPolicy, "no-referrer");
  assert.equal(img.src, STILL);
});

test("an address that was not made from checked parts is not loaded", async () => {
  for (const other of [null, undefined, "https://other.example/a.png", `${STILL}?x`]) {
    for (const tag of ["IMG", "VIDEO"]) {
      const node = fakeNode(tag);
      showMedia(node, other, { direct: () => assert.fail("asked") });
      await settle();
      assert.equal(node.src, undefined);
      assert.deepEqual(node.events, ["error"]);
    }
  }
});

test("a video plays from memory and never gets CivitAI's address", async (t) => {
  const live = urls(t);
  const video = fakeNode("VIDEO");
  const asked = [];
  showMedia(video, CLIP, { direct: (...args) => { asked.push(args.slice(0, 2)); return clip(); } });
  assert.equal(video.src, undefined);
  await settle();
  assert.deepEqual(asked, [["picture", { uuid: "a-1", transform: "transcode=true", ext: "mp4" }]]);
  assert.equal(video.src, "blob:1");
  assert.equal(live.size, 1);
  dropMedia(video);
  assert.equal(live.size, 0, "its bytes are freed with it");
});

test("a hover that ends first stops the load, and nothing is kept", async (t) => {
  const live = urls(t);
  const video = fakeNode("VIDEO");
  let signal;
  let arrive;
  showMedia(video, CLIP, { direct: (_kind, _values, how) => { signal = how.signal; return new Promise((resolve) => { arrive = resolve; }); } });
  dropMedia(video);
  assert.equal(signal.aborted, true);
  arrive(await clip());
  await settle();
  assert.equal(video.src, undefined);
  assert.equal(live.size, 0);
  assert.deepEqual(video.events, []);
});

test("showing another video, or emptying its box, frees the first", async (t) => {
  const live = urls(t);
  const video = fakeNode("VIDEO");
  showMedia(video, CLIP, { direct: clip });
  await settle();
  showMedia(video, CLIP, { direct: clip });
  await settle();
  assert.equal(live.size, 1);
  dropMediaIn({ querySelectorAll: (what) => { assert.equal(what, "video"); return [video, fakeNode("VIDEO")]; } });
  assert.equal(live.size, 0);
});

test("a video that fails says so, like one with a broken address", async (t) => {
  urls(t);
  for (const direct of [async () => ({ status: 404, type: "", bytes: new Uint8Array() }), async () => { throw new Error("x"); }]) {
    const video = fakeNode("VIDEO");
    showMedia(video, CLIP, { direct });
    await settle();
    assert.deepEqual(video.events, ["error"]);
  }
});

test("what CivitAI calls a video is played as one, whatever type it names", async (t) => {
  const live = urls(t);
  showMedia(fakeNode("VIDEO"), CLIP, { direct: async () => ({ status: 200, type: "text/html", bytes: new Uint8Array([1]) }) });
  await settle();
  assert.equal([...live.values()][0].type, "video/mp4");
});

test("the bytes for the agent keep their type, and a refusal its status", async () => {
  const blob = await fetchMedia(STILL, { direct: async () => ({ status: 200, type: "image/png", bytes: new Uint8Array([1, 2, 3]) }) });
  assert.deepEqual([blob.size, blob.type], [3, "image/png"]);
  await assert.rejects(fetchMedia(STILL, { direct: async () => ({ status: 500, bytes: new Uint8Array() }) }), { status: 500 });
});

test("the tab gives no picture or video its address by hand", () => {
  const ui = readFileSync(new URL("../../web/js/cmcp-civitai-ui.js", import.meta.url), "utf8");
  assert.doesNotMatch(ui, /\.src\s*=|setAttribute\("src"|\.poster\s*=/);
});
