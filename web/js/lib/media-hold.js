// A browser opens only six connections to one ComfyUI. A gallery that is still
// loading can use them all, and then nothing else gets through. hold() stops what
// is loading and keeps new pictures and videos waiting; release() loads them.
export function createMediaHold() {
  let held = false;
  const waiting = new Map();
  return {
    set(node, url) {
      node.dataset.cvMedia = "";
      if (held) waiting.set(node, url);
      else node.src = url;
    },
    hold() {
      if (held) return;
      held = true;
      for (const node of document.querySelectorAll("[data-cv-media][src]")) {
        const video = node.tagName === "VIDEO";
        // A picture that is complete holds no connection. A paused video may.
        if (!video && node.complete) continue;
        waiting.set(node, node.getAttribute("src"));
        node.removeAttribute("src"); // an empty src would report an error
        node.style.visibility = "hidden"; // or the browser paints its broken-picture icon
        if (video) node.load();
      }
    },
    release() {
      held = false;
      for (const [node, url] of waiting) {
        node.style.visibility = "";
        if (node.isConnected) node.src = url;
      }
      waiting.clear();
    },
  };
}
