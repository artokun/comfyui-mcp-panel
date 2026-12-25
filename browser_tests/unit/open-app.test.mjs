import { test } from "node:test";
import assert from "node:assert/strict";
import { appDownload, hasApp, appLink, openApp } from "../../web/js/lib/open-app.js";

const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36";
const hints = (architecture) => ({ getHighEntropyValues: async () => ({ architecture }) });
const name = async (nav) => (await appDownload(nav))?.split("/").pop() ?? null;

test("each computer gets its own download", async () => {
  assert.equal(await name({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" }), "ComfyUI-MCP-windows-setup.exe");
  assert.equal(await name({ userAgent: "Mozilla/5.0 (X11; Linux x86_64)" }), "ComfyUI-MCP-ubuntu.deb");
  assert.equal(await name({ userAgent: MAC, userAgentData: hints("arm") }), "ComfyUI-MCP-mac-apple-silicon.dmg");
  assert.equal(await name({ userAgent: MAC, userAgentData: hints("x86") }), "ComfyUI-MCP-mac-intel.dmg");
});

test("no guess when the browser doesn't say, or the app has no build", async () => {
  assert.equal(await name({ userAgent: MAC }), null);
  assert.equal(await name({ userAgent: MAC, userAgentData: { getHighEntropyValues: async () => { throw new Error("no"); } } }), null);
  assert.equal(await name({ userAgent: MAC, maxTouchPoints: 5 }), null);
  assert.equal(await name({ userAgent: "Mozilla/5.0 (Linux; Android 15)" }), null);
  assert.equal(await name({ userAgent: "Mozilla/5.0 (X11; Linux aarch64)" }), null);
});

function page() {
  const frame = { remove() {} };
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible", body: { append() {} }, createElement: () => frame });
  const win = Object.assign(new EventTarget(), { document: doc, setTimeout, clearTimeout });
  return { win, doc, frame };
}

test("losing focus means the app opened", async () => {
  const { win, frame } = page();
  const opened = openApp("http://10.0.0.2:8188", { win, wait: 500 });
  assert.equal(frame.src, "comfyui-mcp://start?url=http%3A%2F%2F10.0.0.2%3A8188");
  assert.equal(frame.src, appLink("http://10.0.0.2:8188"));
  win.dispatchEvent(new Event("blur"));
  assert.equal(await opened, true);
});

test("a page that keeps its focus means there is no app", async () => {
  assert.equal(await openApp("http://127.0.0.1:8188", { win: page().win, wait: 10 }), false);
});

test("phones and ARM Linux have no app; a Mac that won't say which it is still does", async () => {
  assert.equal(await hasApp({ userAgent: "Mozilla/5.0 (Linux; Android 15)" }), false);
  assert.equal(await hasApp({ userAgent: MAC, maxTouchPoints: 5 }), false);
  assert.equal(await hasApp({ userAgent: "Mozilla/5.0 (X11; Linux aarch64)" }), false);
  // Chrome says x86_64 on every Linux; only the hint tells.
  assert.equal(await hasApp({ userAgent: "Mozilla/5.0 (X11; Linux x86_64)", userAgentData: hints("arm") }), false);
  assert.equal(await hasApp({ userAgent: "Mozilla/5.0 (X11; Linux x86_64)" }), true);
  assert.equal(await hasApp({ userAgent: MAC }), true);
});
