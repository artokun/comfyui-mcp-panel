import test from "node:test";
import assert from "node:assert/strict";

import { takeOpenRequest } from "../../web/js/lib/open-request.js";
import { consumePairingFragment } from "../../web/js/lib/bridge-pairing.js";

const at = (url) => {
  const location = new URL(url);
  const state = { current: "x" };
  const history = { state, replaceState: (s, _t, to) => { assert.equal(s, state); location.href = new URL(to, location).href; } };
  return { location, history };
};

test("only the parameter itself leaves the address, byte for byte", () => {
  for (const [from, asked, to] of [
    ["http://h:8188/?cmcp-open=1", true, "http://h:8188/"],
    ["http://h:8188/?a=1&cmcp-open=1&b=%20x+y&a=2#part", true, "http://h:8188/?a=1&b=%20x+y&a=2#part"],
    ["http://h/base/?cmcp-open=1#cmcp-pair=abc&z", true, "http://h/base/#cmcp-pair=abc&z"],
    ["http://h:8188/?cmcp-open=0", false, "http://h:8188/?cmcp-open=0"],
    ["http://h:8188/?xcmcp-open=1&cmcp-open=1x", false, "http://h:8188/?xcmcp-open=1&cmcp-open=1x"],
    ["http://h:8188/#cmcp-open=1", false, "http://h:8188/#cmcp-open=1"],
    ["http://h:8188/", false, "http://h:8188/"],
  ]) {
    const page = at(from);
    assert.equal(takeOpenRequest(page), asked, from);
    assert.equal(page.location.href, to);
    assert.equal(takeOpenRequest(page), false, "a reload doesn't ask again");
  }
});

test("a browser that refuses to change the address still gets the panel", () => {
  const { location } = at("http://h/?cmcp-open=1");
  assert.equal(takeOpenRequest({ location, history: { replaceState() { throw new Error("no"); } } }), true);
  assert.equal(takeOpenRequest(), false);
});

test("the pairing part is still read after it", () => {
  const code = "A".repeat(43);
  const page = at(`http://h/?cmcp-open=1&k=v#cmcp-pair=${code}`);
  takeOpenRequest(page);
  const kept = new Map();
  consumePairingFragment({ ...page, storage: { setItem: (k, v) => kept.set(k, v), getItem: (k) => kept.get(k) } });
  assert.doesNotMatch(page.location.href, /cmcp-open/);
  assert.match(page.location.href, /\?k=v/);
});
