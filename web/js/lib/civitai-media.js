// Shows CivitAI's pictures and videos without telling CivitAI where this ComfyUI is.
//
// A picture loads straight from the picture server, with no Referer. A video element
// always sends one, so a video's bytes come through the private frame
// (civitai-direct.js) and play from memory. They are let go of with the element.

import { civitaiDirect, civitaiPictureParts } from "./civitai-direct.js";

const loads = new WeakMap(); // video → what stops its load and frees its bytes
// For a video that left the page without dropMedia(), such as one in a deleted chat.
const forgotten = new FinalizationRegistry((stop) => stop());

/** The bytes at a CivitAI picture address. Rejects a CivitaiDirectError, or an Error
 *  that carries the HTTP status. */
export async function fetchMedia(address, { signal, direct = civitaiDirect } = {}) {
  const res = await direct("picture", civitaiPictureParts(address), { signal });
  if (res.status !== 200) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
  return new Blob([res.bytes], { type: res.type });
}

function loadVideo(video, address, direct) {
  const own = new AbortController();
  let url = null;
  const stop = () => {
    own.abort();
    if (url) URL.revokeObjectURL(url);
    url = null;
  };
  loads.set(video, stop);
  forgotten.register(video, stop, video);
  // The element is held weakly, or a load that is running would keep it from being forgotten.
  const held = new WeakRef(video);
  fetchMedia(address, { signal: own.signal, direct }).then((blob) => {
    const node = held.deref();
    if (!node || own.signal.aborted) return;
    // Its type is CivitAI's word. Only ever a video here.
    url = URL.createObjectURL(/^video\//.test(blob.type) ? blob : new Blob([blob], { type: "video/mp4" }));
    node.src = url;
  }).catch(() => {
    if (!own.signal.aborted) held.deref()?.dispatchEvent(new Event("error"));
  });
}

/** Loads a picture or video element from an address that civitaiPicture() made. */
export function showMedia(node, address, { direct = civitaiDirect } = {}) {
  dropMedia(node);
  if (!civitaiPictureParts(address)) {
    queueMicrotask(() => node.dispatchEvent(new Event("error")));
  } else if (node.tagName === "VIDEO") {
    loadVideo(node, address, direct);
  } else {
    node.referrerPolicy = "no-referrer"; // before the address, or the first request has a Referer
    node.src = address;
  }
}

/** Ends the load of a video and frees its bytes. */
export function dropMedia(node) {
  loads.get(node)?.();
  loads.delete(node);
  forgotten.unregister(node);
}

/** The same for every video in an element that is about to be emptied or removed. */
export function dropMediaIn(root) {
  for (const video of root.querySelectorAll("video")) dropMedia(video);
}
