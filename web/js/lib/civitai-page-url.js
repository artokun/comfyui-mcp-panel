// The page on civitai.com for a result that the agent reads (#1958). The result's `urls`
// hold the picture server's own addresses, and those can't be opened as a page.

/** Public CivitAI page for a serialized result. Models use /models/{id};
 *  images and videos use /images/{id} (CivitAI's media route). */
export function civitaiPageUrl({ kind, id } = {}) {
  if (id == null || id === "") return null;
  const n = String(id);
  if (!n || n === "undefined" || n === "null") return null;
  if (kind === "model") return `https://civitai.com/models/${n}`;
  if (kind === "image" || kind === "video") return `https://civitai.com/images/${n}`;
  return null;
}
