// Text written by an agent or on CivitAI is shown as HTML. It must not make the browser
// load anything from another address by itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

import { addRichTextRules, isPlainStyle, ownMedia, sanitizeRichText } from "../../web/js/lib/rich-text.js";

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
    closest: () => (parentLink ? {} : null),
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

test("only this ComfyUI's own media and data in the page load by themselves", () => {
  for (const own of ["/view?filename=a.png", "/api/view?filename=a.png", `${PAGE}view?filename=a.png`,
    "/comfyui_mcp_panel/civitai/media?id=1", "blob:http://127.0.0.1:8188/x", "data:image/png;base64,AA=="]) {
    assert.equal(ownMedia(own, PAGE), own);
  }
  for (const other of ["https://other.example/view", "//other.example/view", "http://127.0.0.1:9000/view",
    "/manager/reboot", "data:text/html,x", "javascript:0", "http://["]) {
    assert.equal(ownMedia(other, PAGE), null, other);
  }
});

test("another name for this computer becomes the page's own address", () => {
  const path = "/view?filename=a%20b.png&type=output";
  for (const [page, address] of [["http://localhost:8188", "http://127.0.0.1:8188"], ["http://127.0.0.1:8188", "http://localhost:8188"],
    ["http://localhost:8188", "http://[::1]:8188"], ["http://[::1]:8188", "http://127.0.0.2:8188"], ["http://localhost", "http://127.0.0.1:80"]]) {
    assert.equal(ownMedia(address + path, `${page}/`), page + path, `${address} on ${page}`);
  }
  assert.equal(ownMedia(`http://me:pw@127.0.0.1:8188${path}`, "http://localhost:8188/"), `http://localhost:8188${path}`);
  for (const [page, address] of [["http://localhost:8188", "http://127.0.0.1:9000"], ["http://localhost:8188", "https://127.0.0.1:8188"],
    ["http://192.168.1.9:8188", "http://127.0.0.1:8188"], ["http://localhost:8188", "http://192.168.1.9:8188"],
    ["https://pod.example", "http://127.0.0.1:8188"], ["http://localhost:8188", "http://127.0.0.1.other.example:8188"],
    ["http://localhost:8188", "http://localhost.other.example:8188"], ["http://localhost.other.example:8188", "http://localhost:8188"]]) {
    assert.equal(ownMedia(address + path, `${page}/`), null, `${address} on ${page}`);
  }
  assert.equal(ownMedia("http://127.0.0.1:8188/manager/reboot?x=/view", "http://localhost:8188/"), null);
  assert.deepEqual(clean(fakeNode("IMG", { src: `http://localhost:8188${path}` })).attrs, { src: `http://127.0.0.1:8188${path}` });
});

test("a style keeps colours and sizes but nothing that can name an address", () => {
  for (const css of ["color:red", "color:rgb(1, 2, 3);width:calc(1px + 2px)", "color:var(--fg)"]) assert.ok(isPlainStyle(css), css);
  for (const css of ["background:url(x)", "background:URL (x)", "background:image-set('x' 1x)", "background:\\75rl(x)"]) assert.ok(!isPlainStyle(css), css);
});

test("a picture from another address becomes a link", () => {
  const img = clean(fakeNode("IMG", { src: "https://other.example/a.png", srcset: "https://other.example/b 2x", alt: "a cat" }));
  assert.deepEqual(img.attrs, { alt: "a cat", hidden: "" });
  assert.equal(img.added.length, 1);
  assert.equal(img.added[0].tagName, "A");
  assert.equal(img.added[0].textContent, "a cat");
  assert.equal(img.added[0].attrs.href, "https://other.example/a.png");
});

test("inside a link only the picture's text is added, and own pictures stay", () => {
  assert.equal(clean(fakeNode("IMG", { src: "https://other.example/a.png" }, true)).added[0].tagName, "SPAN");
  const own = clean(fakeNode("IMG", { src: "/view?filename=a.png" }));
  assert.deepEqual(own.attrs, { src: "/view?filename=a.png" });
  assert.equal(own.added.length, 0);
});

test("a video's preview picture is dropped too", () => {
  assert.deepEqual(clean(fakeNode("VIDEO", { src: "/view?filename=a.mp4", poster: "https://other.example/p" })).attrs, { src: "/view?filename=a.mp4" });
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
  const seen = [];
  sanitizeRichText({ sanitize: (...args) => seen.push(args) }, "<b>x</b>");
  assert.deepEqual(seen[0][1].USE_PROFILES, { html: true });
  assert.deepEqual(seen[0][1].FORBID_TAGS, ["style", "form"]);
});
