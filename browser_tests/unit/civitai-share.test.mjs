import { test } from "node:test";
import assert from "node:assert/strict";
import { prepareCivitaiShare } from "../../web/js/lib/civitai-share.js";
import { sampleVideoSheet } from "../../web/js/lib/media-preview.js";

const ref = { filename: "clip (1).mp4", subfolder: "refs", type: "input" };
const video = { ref, video: true, gen: { meta: {} } };
function fixture() {
  const calls = [];
  const ctx = {
    imageViewUrl(input) {
      assert.equal(input, ref);
      return "/view?" + new URLSearchParams(input);
    },
    async buildVideoStoryboard(url) {
      calls.push({ url });
      return { size: 23, type: "image/png", paintedFrames: 3 };
    },
    storyboardFrameCount: () => 20,
    async uploadBlobToInput(blob, name, options) {
      calls.push({ blob, name, options });
      return { filename: name, type: options.type };
    },
    isBlind: () => false,
    videoStoryboardEnabled: () => true,
  };
  return { ctx, calls };
}

test("share the sampled PNG, preserve the uploaded video name and count only painted cells", async () => {
  const { ctx, calls } = fixture();
  const share = await prepareCivitaiShare(ctx, video);
  assert.equal(calls.length, 2);
  const source = new URL(calls[0].url, "http://localhost");
  assert.equal(source.pathname, "/view");
  for (const [key, value] of Object.entries(ref)) assert.equal(source.searchParams.get(key), value);
  assert.ok(source.searchParams.get("cmcp_storyboard"));
  assert.ok(calls[1].name.endsWith(source.searchParams.get("cmcp_storyboard") + ".png"));
  assert.equal(calls[1].options.type, "temp");
  assert.deepEqual(share.images, [{ filename: calls[1].name, type: "temp" }]);
  assert.match(share.text, /clip \(1\)\.mp4/);
  assert.match(share.text, /3 sampled frames/);
  assert.doesNotMatch(share.text, /20|settings/i);
});

test("still images keep their ref, structured prompts and zero-valued settings", async () => {
  const { ctx, calls } = fixture();
  const image = { filename: "cat.jpeg", type: "input" };
  const share = await prepareCivitaiShare(ctx, {
    ref: image, video: false, gen: { meta: { prompt: { text: "cat" }, seed: 0, steps: 17 } },
  });
  assert.deepEqual(share.images, [image]);
  assert.match(share.text, /Prompt: cat/);
  assert.match(share.text, /steps: 17/);
  assert.match(share.text, /seed: 0/);
  assert.doesNotMatch(share.text, /object Object|sampled/);
  assert.equal(calls.length, 0);
});

test("never build a preview when withheld at click, disabled or currently Blind", async () => {
  for (const gate of ["blind", "isBlind", "videoStoryboardEnabled"]) {
    const { ctx, calls } = fixture();
    ctx[gate] = () => gate === "isBlind";
    const share = await prepareCivitaiShare(ctx, { ...video, blind: gate === "blind" });
    assert.deepEqual(share.images, []);
    assert.equal(calls.length, 0);
  }
});

test("a privacy change during sampling suppresses the result and any claim it arrived", async () => {
  const { ctx } = fixture();
  ctx.buildVideoStoryboard = async () => {
    ctx.isBlind = () => true;
    return { size: 128, paintedFrames: 5 };
  };
  const share = await prepareCivitaiShare(ctx, video);
  assert.deepEqual(share.images, []);
  assert.doesNotMatch(share.text, /attached PNG/);
});

test("a failed decode, refused upload or malformed sheet never sends the MP4 as an image", async () => {
  for (const patch of [
    { buildVideoStoryboard: async () => ({ reason: "codec" }) },
    { buildVideoStoryboard: async () => { throw new Error("decode"); } },
    { buildVideoStoryboard: undefined },
    { uploadBlobToInput: async () => null },
    { uploadBlobToInput: async () => ref },
    { uploadBlobToInput: async () => ({}) },
  ]) {
    const share = await prepareCivitaiShare({ ...fixture().ctx, ...patch }, video);
    assert.match(share.text, /clip \(1\)\.mp4/);
    assert.doesNotMatch(share.text, /attached PNG/);
    assert.deepEqual(share.images, []);
  }
});

test("a stuck decode is bounded and never launches a second upload", async () => {
  const { ctx, calls } = fixture();
  const sheet = await sampleVideoSheet({ name: ref.filename, url: "/view" }, {
    ...ctx, buildVideoStoryboard: () => new Promise(() => {}), timeoutMs: 2,
  });
  assert.equal(sheet.ref, null);
  assert.match(sheet.why, /abandoned/);
  assert.equal(calls.length, 0);
});
