// Text written by an agent or on CivitAI is shown as HTML. It must not make the browser
// load anything from another address by itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

import { addRichTextRules, isPlainStyle, ownMedia, sanitizeRichText, showRichText } from "../../web/js/lib/rich-text.js";

const PAGE = "http://127.0.0.1:8188/";

function fakeNode(tagName, attrs = {}, parentLink = false) {
  const node = {
    tagName,
    attrs: { ...attrs },
    added: [],
    getAttribute: (name) => (name in node.attrs ? node.attrs[name] : null),
    hasAttribute: (name) => name in node.attrs,
    setAttribute: (name, value) => { node.attrs[name] = value; },
    removeAttribute: (name) => { delete node.attrs[name]; },
    closest: (what) => (what === "a" && parentLink ? {} : null),
    after: (other) => node.added.push(other),
    ownerDocument: { createElement: (tag) => fakeNode(tag.toUpperCase()) },
  };
  return node;
}

function clean(node) {
  let hook;
  addRichTextRules({ addHook: (name, fn) => { assert.equal(name, "afterSanitizeAttributes"); hook = fn; } }, PAGE);
  hook(node);
  return node;
}

const UUID = "0a1b2c3d-1111-2222-3333-444455556666";
const CDN = "https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA";
const PAGES = ["http://localhost:8188", "http://127.0.0.1:8188", "http://192.168.1.9:8188", "https://pc.tail.example", "https://pod.example"];
const AGENTS = [...PAGES, "http://[::1]:8188", "http://host.docker.internal:8188", "http://172.17.0.2:9000", "http://me:pw@10.0.0.5"];

test("a result loads from the page's own address, whatever address the agent wrote", () => {
  for (const page of PAGES) {
    for (const agent of ["", ...AGENTS]) {
      for (const path of ["/view", "/api/view", "/proxy/8188/view"]) {
        assert.equal(ownMedia(`${agent}${path}?filename=a%20%26b%23.png&type=temp&subfolder=x%2Fy&preview=webp&other=1#t`, `${page}/#wf`),
          `${page}/api/view?filename=a+%26b%23.png&subfolder=x%2Fy&type=temp`, `${agent}${path} on ${page}`);
      }
    }
  }
  assert.equal(ownMedia("http://10.0.0.5/view?filename=a.mp4&type=output", "https://host.example/comfy/?x=1"),
    "https://host.example/comfy/api/view?filename=a.mp4&subfolder=&type=output");
  assert.equal(ownMedia("/view?filename=a.png", PAGE), `${PAGE}api/view?filename=a.png&subfolder=&type=output`);
});

test("an address that only looks like a result loads nothing", () => {
  const q = "filename=a.png&type=output";
  for (const other of ["https://other.example/view", "https://other.example/view?filename=a.png", `https://other.example/review?${q}`,
    `https://other.example/view/x?${q}`, `https://other.example/manager/reboot?/view?${q}`, `/manager/reboot?${q}`, `https://other.example/a.png#/view?${q}`,
    "/view?type=output", "/view?filename=&type=output", "/view?filename=a.png&type=models", "/view?filename=a.png&type=",
    "/view?filename=..%2Fa.png&type=output", "/view?filename=%2Fetc%2Fpasswd&type=output", "/view?filename=x%5Ca.png&type=output",
    "/view?filename=blake3:00&type=output", "/view?filename=a%00.png&type=output", `/view?${q}&subfolder=..`, `/view?${q}&subfolder=a%2F..%2F..%2Fb`,
    `/view?${q}&subfolder=a%5C..%5Cb`, `/view?${q}&subfolder=%2Fetc`, `/view?${q}&subfolder=C:%5Cx`, `/view?${q}&subfolder=%5C%5Cserver%5Cx`,
    `ftp://other.example/view?${q}`, "data:text/html,x", "javascript:0", "http://["]) {
    assert.equal(ownMedia(other, PAGE), null, other);
  }
  // A second value or an encoded separator can't add a parameter or change the path.
  assert.equal(ownMedia("https://x.example/view?filename=a%26type%3Dinput%23.png&filename=b&type=output&type=input", PAGE),
    `${PAGE}api/view?filename=a%26type%3Dinput%23.png&subfolder=&type=output`);
});

test("CivitAI pictures come from its picture server, no other host's do", () => {
  const own = (transform, ext) => `${CDN}/${UUID}/${transform}/x.${ext}`;
  assert.equal(ownMedia(`${CDN}/${UUID}/width=450/a%20cat.jpeg`, PAGE), own("width=450", "jpeg"));
  assert.equal(ownMedia(`${CDN}/${UUID}/anim=false,transcode=true/x.MP4?token=1`, PAGE), own("anim=false,transcode=true", "mp4"));
  assert.equal(ownMedia(`${CDN}/${UUID}/x`, PAGE), own("original=true", "jpeg"));
  for (const other of [`${CDN.replace("https", "http")}/${UUID}/width=450/x.jpeg`, `https://image.civitai.com:8443/xG1nkqKTMzGDvpLrqFT7WA/${UUID}/x.jpeg`,
    `https://image.civitai.com.other.example/xG1nkqKTMzGDvpLrqFT7WA/${UUID}/x.jpeg`, `https://image.civitai.com/other/${UUID}/x.jpeg`,
    `${CDN}/not-a-uuid/width=450/x.jpeg`, `${CDN}/${UUID}/width=450/x.svg`, `${CDN}/${UUID}/a%2Fb/c/x.jpeg`, `${CDN}/${UUID}/%zz/x.jpeg`,
    `https://civitai.com/images/${UUID}`]) {
    assert.equal(ownMedia(other, PAGE), null, other);
  }
});

test("the panel's former CivitAI address in an old chat leads to the same picture", () => {
  const old = "/comfyui_mcp_panel/civitai/media";
  for (const start of ["", "/api", "http://10.0.0.5:8188", "https://pod.example/api"]) {
    assert.equal(ownMedia(`${start}${old}?uuid=${UUID}&transform=original%3Dtrue&ext=mp4`, PAGE), `${CDN}/${UUID}/original=true/x.mp4`);
    // What that address meant without the other two values.
    assert.equal(ownMedia(`${start}${old}?uuid=${UUID}&url=https://other.example`, PAGE), `${CDN}/${UUID}/width=450/x.jpeg`);
  }
  for (const query of ["", "?uuid=", "?uuid=a%2Fb", `?uuid=${UUID}&transform=a%2Fb`, `?uuid=${UUID}&ext=svg`]) {
    assert.equal(ownMedia(`${old}${query}`, PAGE), null, query);
  }
});

test("a CivitAI picture is asked for without a Referer, and that is set before the address", () => {
  const img = fakeNode("IMG", { src: `${CDN}/${UUID}/width=450/a.jpeg`, referrerpolicy: "unsafe-url" });
  const set = [];
  img.setAttribute = (name, value) => { set.push(name); img.attrs[name] = value; };
  clean(img);
  assert.equal(img.attrs.referrerpolicy, "no-referrer");
  assert.equal(img.attrs.src, `${CDN}/${UUID}/width=450/x.jpeg`);
  assert.ok(set.indexOf("referrerpolicy") < set.indexOf("src"), set.join());
  assert.equal(clean(fakeNode("IMG", { src: "/view?filename=a.png", referrerpolicy: "unsafe-url" })).attrs.referrerpolicy, undefined);
});

test("a CivitAI video gets no address, only a note of it for the private frame", () => {
  const url = `${CDN}/${UUID}/original=true/x.mp4`;
  const video = clean(fakeNode("VIDEO", { src: url, "data-cmcp-civitai-video": "https://forged.example/" }));
  assert.deepEqual(video.attrs, { "data-cmcp-civitai-video": url, "data-cmcp-written": url });
  assert.deepEqual(clean(fakeNode("VIDEO", { "data-cmcp-civitai-video": "https://forged.example/" })).attrs, {});

  const player = fakeNode("VIDEO");
  const source = fakeNode("SOURCE", { src: url });
  source.closest = () => player;
  clean(source);
  assert.deepEqual(source.attrs, {});
  assert.equal(player.attrs["data-cmcp-civitai-video"], url);
  // A second source must not take the working player away.
  const spare = fakeNode("SOURCE", { src: "https://other.example/a.webm" });
  spare.closest = () => player;
  clean(spare);
  assert.equal(player.attrs.hidden, undefined);

  // Sound always sends a Referer too, and has no private way.
  const audio = clean(fakeNode("AUDIO", { src: url }));
  assert.equal(audio.attrs.src, undefined);
  assert.equal(audio.added[0].attrs.href, url);
});

test("data and blobs in the page stay as they are", () => {
  for (const own of ["blob:http://127.0.0.1:8188/x", "data:image/png;base64,AA=="]) assert.equal(ownMedia(own, PAGE), own);
});

test("if the server has no such file, the address from the text is shown as a link", () => {
  let onError;
  const box = { querySelectorAll: () => [], addEventListener: (type, fn, capture) => { assert.deepEqual([type, capture], ["error", true]); onError = fn; } };
  showRichText({ sanitize: (html) => html }, box, "<b>x</b>");
  assert.equal(box.innerHTML, "<b>x</b>");
  const written = "http://10.0.0.5:8188/view?filename=gone.png&type=output";
  const img = clean(fakeNode("IMG", { src: written, "data-cmcp-written": "https://forged.example/" }));
  assert.equal(img.attrs.src, `${PAGE}api/view?filename=gone.png&subfolder=&type=output`);
  onError({ target: img });
  assert.deepEqual(img.attrs, { hidden: "", style: "display:none" });
  assert.equal(img.added[0].attrs.href, written);
  onError({ target: img });
  assert.equal(img.added.length, 1, "one link only");
  const forged = clean(fakeNode("IMG", { "data-cmcp-written": "https://forged.example/" }));
  assert.deepEqual(forged.attrs, {});
});

test("only pictures, sounds and videos may load", () => {
  for (const tag of ["INPUT", "TRACK", "EMBED"]) assert.equal(clean(fakeNode(tag, { src: "/view?filename=a.png&type=output" })).attrs.src, undefined, tag);
});

test("a style keeps colours and sizes but nothing that can name an address", () => {
  for (const css of ["color:red", "color:rgb(1, 2, 3);width:calc(1px + 2px)", "color:var(--fg)"]) assert.ok(isPlainStyle(css), css);
  for (const css of ["background:url(x)", "background:URL (x)", "background:image-set('x' 1x)", "background:\\75rl(x)"]) assert.ok(!isPlainStyle(css), css);
});

test("a picture from another address becomes a link", () => {
  const img = clean(fakeNode("IMG", { src: "https://other.example/a.png", srcset: "https://other.example/b 2x", alt: "a cat" }));
  assert.deepEqual(img.attrs, { alt: "a cat", hidden: "", style: "display:none" });
  assert.equal(img.added.length, 1);
  assert.equal(img.added[0].tagName, "A");
  assert.equal(img.added[0].textContent, "a cat");
  assert.equal(img.added[0].attrs.href, "https://other.example/a.png");
});

test("inside a link only the picture's text is added, and own pictures stay", () => {
  assert.equal(clean(fakeNode("IMG", { src: "https://other.example/a.png" }, true)).added[0].tagName, "SPAN");
  const own = clean(fakeNode("IMG", { src: "/view?filename=a.png" }));
  assert.equal(own.attrs.src, `${PAGE}api/view?filename=a.png&subfolder=&type=output`);
  assert.equal(own.added.length, 0);
});

test("a video's preview picture is dropped too", () => {
  assert.equal("poster" in clean(fakeNode("VIDEO", { src: "/view?filename=a.mp4", poster: "https://other.example/p" })).attrs, false);
});

test("every place that shows such text uses the shared rules", () => {
  const calls = [];
  for (const dir of ["", "lib/"]) {
    const base = new URL(`../../web/js/${dir}`, import.meta.url);
    for (const name of readdirSync(base).filter((n) => n.endsWith(".js"))) {
      const count = (readFileSync(new URL(name, base), "utf8").match(/\bDOMPurify\.sanitize\(/g) || []).length;
      if (count) calls.push(`${dir}${name}:${count}`);
    }
  }
  assert.deepEqual(calls, ["lib/rich-text.js:1"]);
  for (const name of ["comfyui-mcp-panel.js", "cmcp-civitai-ui.js"]) {
    assert.match(readFileSync(new URL(`../../web/js/${name}`, import.meta.url), "utf8"), /\bshowRichText\(/, name);
  }
  const seen = [];
  sanitizeRichText({ sanitize: (...args) => seen.push(args) }, "<b>x</b>");
  assert.deepEqual(seen[0][1].USE_PROFILES, { html: true });
  assert.deepEqual(seen[0][1].FORBID_TAGS, ["style", "form"]);
});
