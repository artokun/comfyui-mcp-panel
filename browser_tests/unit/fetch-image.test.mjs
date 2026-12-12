import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  FETCH_IMAGE_ERROR_CODES,
  fetchImageForMcp,
  readFetchImageErrorCode,
  validateFetchImageRef,
} from "../../web/js/lib/fetch-image.js";
import { commandIsCanvasIndependent, commandIsCanvasTargetless } from "../../web/js/lib/workflow-chat-identity.js";

function response({
  status = 200,
  mime = "image/png",
  bytes = [],
  contentLength,
  body = true,
  url,
  type,
  redirected = false,
} = {}) {
  const data = Uint8Array.from(bytes);
  let consumed = false;
  return {
    status,
    ok: status >= 200 && status < 300,
    ...(url === undefined ? {} : { url }),
    ...(type === undefined ? {} : { type }),
    redirected,
    headers: {
      get(name) {
        const key = name.toLowerCase();
        if (key === "content-type") return mime;
        if (key === "content-length") return contentLength == null ? null : String(contentLength);
        return null;
      },
    },
    body: body
      ? {
          getReader() {
            return {
              async read() {
                if (consumed) return { done: true, value: undefined };
                consumed = true;
                return { done: false, value: data };
              },
              cancel() {},
              releaseLock() {},
            };
          },
        }
      : null,
  };
}

async function rejection(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code, error.message);
    return true;
  });
}

test("#2149: valid refs use the file/base-path URL and return bounded media bytes", async () => {
  const calls = [];
  const result = await fetchImageForMcp(
    { filename: "cat.png", subfolder: "renders", type: "output" },
    {
      api: { fileURL: (path) => `/comfy${path}` },
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return response({ bytes: [0, 1, 2, 255] });
      },
    },
  );

  assert.deepEqual(result, { ok: true, base64: "AAEC/w==", mimeType: "image/png", bytes: 4 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/comfy/view?filename=cat.png&subfolder=renders&type=output");
  assert.equal(calls[0].init.credentials, "include");
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.cache, "no-store");
  assert.equal(calls[0].init.redirect, "manual");
  assert.ok(calls[0].init.signal instanceof AbortSignal);
});

test("#2884: apiURL/fetchApi without fileURL cannot be used as a /view transport", async () => {
  await rejection(
    fetchImageForMcp(
      { filename: "clip.mp4" },
      {
        expectedOrigin: "https://panel.test",
        api: {
          apiURL: (path) => `https://panel.test/api${path}`,
          fetchApi: async () => { throw new Error("Failed to fetch"); },
        },
        fetchImpl: async () => { throw new Error("must not fetch"); },
      },
    ),
    "api_unavailable",
  );
});

test("#2884: a production-like fetchApi that prefixes /api is not used for /view", async () => {
  const fetchApiCalls = [];
  const fetchCalls = [];
  const origin = "https://panel.test";
  function apiURL(path) {
    return `${origin}${this.api_base}/api${path}`;
  }
  function fileURL(path) {
    return `${origin}${this.api_base}${path}`;
  }
  const result = await fetchImageForMcp(
    { filename: "clip.mp4", type: "output" },
    {
      expectedOrigin: origin,
      api: {
        api_base: "/comfy",
        user: "alice",
        apiURL,
        fileURL,
        fetchApi: async (path, init) => {
          fetchApiCalls.push({ path, init });
          throw new Error("Failed to fetch");
        },
      },
      fetchImpl: async (url, init) => {
        fetchCalls.push({ url, init });
        return response({ mime: "video/mp4", bytes: [0, 0, 0, 1], url });
      },
    },
  );

  assert.equal(result.ok, true);
  assert.equal(result.mimeType, "video/mp4");
  assert.equal(fetchApiCalls.length, 0);
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, `${origin}/comfy/view?filename=clip.mp4&subfolder=&type=output`);
  assert.equal(fetchCalls[0].url.includes("/api/view"), false);
  assert.equal(fetchCalls[0].init.credentials, "include");
  assert.equal(fetchCalls[0].init.redirect, "manual");
  assert.equal(fetchCalls[0].init.headers["Comfy-User"], "alice");
});

test("#2149: file refs reject separators, traversal, invalid subfolders, types, URLs, and extra fields", async () => {
  const invalidRefs = [
    { filename: 7 },
    { filename: "   " },
    { filename: "nested/cat.png" },
    { filename: "nested\\cat.png" },
    { filename: ".." },
    { filename: "cat.png", subfolder: 7 },
    { filename: "cat.png", subfolder: "../outside" },
    { filename: "cat.png", subfolder: "nested\\child" },
    { filename: "cat.png", subfolder: "/absolute" },
    { filename: "cat.png", subfolder: "http://evil.test" },
    { filename: "cat.png", type: "models" },
    { filename: "https://evil.test/cat.png" },
    { filename: "cat.png", url: "https://evil.test" },
    { filename: "cat.png", origin: "https://evil.test" },
    { filename: "cat.png", target: "other-tab" },
  ];

  for (const ref of invalidRefs) {
    assert.throws(() => validateFetchImageRef(ref), { code: "invalid_input" }, JSON.stringify(ref));
    await rejection(
      fetchImageForMcp(ref, {
        api: { fileURL: (path) => path },
        fetchImpl: async () => { throw new Error("must not fetch"); },
      }),
      "invalid_input",
    );
  }
});

test("#2149: an absolute API URL must remain same-origin", async () => {
  await rejection(
    fetchImageForMcp(
      { filename: "cat.png" },
      {
        api: { fileURL: () => "https://evil.test/view?filename=cat.png" },
        expectedOrigin: "https://panel.test",
        fetchImpl: async () => { throw new Error("must not fetch"); },
      },
    ),
    "invalid_origin",
  );
});

test("#2149: HTTP failures preserve status classification", async () => {
  let error;
  try {
    await fetchImageForMcp(
      { filename: "missing.png" },
      {
        api: { fileURL: (path) => path },
        fetchImpl: async () => response({ status: 404, mime: "text/html", body: false }),
      },
    );
  } catch (caught) {
    error = caught;
  }
  assert.equal(error?.code, "http_error");
  assert.equal(error?.status, 404);
  assert.match(error?.message ?? "", /HTTP 404/);
});

test("#2149: redirects and cross-origin final response URLs are typed refusals", async () => {
  const options = {
    api: { fileURL: (path) => path },
    expectedOrigin: "https://panel.test",
  };

  await rejection(
    fetchImageForMcp(
      { filename: "redirect.png" },
      { ...options, fetchImpl: async () => response({ status: 302, url: "https://panel.test/login", body: false }) },
    ),
    "redirect_error",
  );
  await rejection(
    fetchImageForMcp(
      { filename: "opaque-redirect.png" },
      { ...options, fetchImpl: async () => response({ status: 0, type: "opaqueredirect", body: false }) },
    ),
    "redirect_error",
  );
  await rejection(
    fetchImageForMcp(
      { filename: "cross-origin.png" },
      { ...options, fetchImpl: async () => response({ url: "https://evil.test/image.png", bytes: [1] }) },
    ),
    "invalid_origin",
  );
});

test("#2149: a same-origin final response URL remains valid", async () => {
  const result = await fetchImageForMcp(
    { filename: "same-origin.png" },
    {
      api: { fileURL: (path) => `https://panel.test/base${path}` },
      expectedOrigin: "https://panel.test",
      fetchImpl: async (url, init) => {
        assert.equal(init.redirect, "manual");
        return response({ url, bytes: [1, 2, 3] });
      },
    },
  );
  assert.equal(result.bytes, 3);
});

test("#2149: non-media MIME types are refused", async () => {
  await rejection(
    fetchImageForMcp(
      { filename: "not-an-image.txt" },
      {
        api: { fileURL: (path) => path },
        fetchImpl: async () => response({ mime: "text/plain", bytes: [1] }),
      },
    ),
    "invalid_mime",
  );
});

test("#2149: Content-Length and streamed bytes cannot exceed the configured cap", async () => {
  await rejection(
    fetchImageForMcp(
      { filename: "large.png" },
      {
        api: { fileURL: (path) => path },
        maxBytes: 4,
        fetchImpl: async () => response({ contentLength: 5, bytes: [1, 2, 3, 4, 5] }),
      },
    ),
    "too_large",
  );

  await rejection(
    fetchImageForMcp(
      { filename: "chunked.png" },
      {
        api: { fileURL: (path) => path },
        maxBytes: 4,
        fetchImpl: async () => response({ bytes: [1, 2, 3, 4, 5] }),
      },
    ),
    "too_large",
  );
});

test("#2149: the fetch and body read have an abort timeout", async () => {
  let signal;
  await rejection(
    fetchImageForMcp(
      { filename: "hung.png" },
      {
        api: { fileURL: (path) => path },
        timeoutMs: 10,
        fetchImpl: async (_url, init) => {
          signal = init.signal;
          return new Promise(() => {});
        },
      },
    ),
    "timeout",
  );
  assert.equal(signal?.aborted, true);
});

test("#2149: fetch_image is wired as a canvas-independent dispatcher command", () => {
  const source = readFileSync(new URL("../../web/js/comfyui-mcp-panel.js", import.meta.url), "utf8");
  assert.match(source, /fetch_image\(args = \{\}\)/);
  assert.match(source, /return fetchImageForMcp\(args, \{ api \}\)/);
  assert.match(source, /"ui_render", "ui_update", "ui_dismiss", "fetch_image"/);
  assert.equal(commandIsCanvasIndependent("fetch_image"), true);
  assert.equal(commandIsCanvasTargetless("fetch_image"), true);
});

// #2217 — the panel's typed reason has to reach the bridge reply as a field;
// before this, comfyui-mcp only ever saw PANEL_FETCH_FAILED plus prose.
async function caught(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  assert.fail("expected a rejection");
}

test("#2217 readFetchImageErrorCode reports too_large with the size and the cap", async () => {
  const err = await caught(
    fetchImageForMcp(
      { filename: "large.png" },
      {
        api: { fileURL: (path) => path },
        maxBytes: 4,
        fetchImpl: async () => response({ contentLength: 5, bytes: [1, 2, 3, 4, 5] }),
      },
    ),
  );
  assert.deepEqual(readFetchImageErrorCode(err), { code: "too_large", bytes: 5, max_bytes: 4 });
});

test("#2217 every other minted code is readable too", async () => {
  const err = await caught(fetchImageForMcp({ filename: "../x.png" }, { api: { fileURL: (p) => p } }));
  assert.deepEqual(readFetchImageErrorCode(err), { code: "invalid_input" });
});

test("#2217 a .code on a foreign error is never relayed as the panel's", () => {
  const spoof = new Error("fetch_image response exceeds the limit");
  spoof.code = "too_large";
  assert.equal(readFetchImageErrorCode(spoof), null);
  const inherited = Object.create({ code: "too_large" });
  assert.equal(readFetchImageErrorCode(inherited), null);
  assert.equal(readFetchImageErrorCode(null), null);
  assert.equal(readFetchImageErrorCode("too_large"), null);
});

test("#2217 every code the module throws is in the published list", () => {
  const src = readFileSync(new URL("../../web/js/lib/fetch-image.js", import.meta.url), "utf8");
  const thrown = new Set([...src.matchAll(/fetchImageError\(\s*"([a-z_]+)"/g)].map((m) => m[1]));
  for (const code of thrown) assert.ok(FETCH_IMAGE_ERROR_CODES.includes(code), code);
});

test("#2217 the bridge reply carries fetch_image_code for fetch_image failures", () => {
  const src = readFileSync(new URL("../../web/js/comfyui-mcp-panel.js", import.meta.url), "utf8");
  assert.match(src, /msg\.cmd === "fetch_image" \? readFetchImageErrorCode\(err\) : null/);
  assert.match(src, /fetch_image_code: fetchImageFailure\.code/);
});
