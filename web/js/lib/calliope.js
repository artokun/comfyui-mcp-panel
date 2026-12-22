// Talking to Calliope, a story-to-video app that renders through ComfyUI. The panel
// needs our version of it (artokun/Calliope, branch panel-embed), which adds a host API
// for the panel's agent and a page mode without Calliope's own chat.

export const CALLIOPE_HOME = "https://github.com/artokun/Calliope/tree/panel-embed";
/**
 * Where to look when the user gave no address: beside ComfyUI when that is another
 * computer, then on this one, then Calliope's development web server.
 */
export function calliopeAddresses(comfyHost = "") {
  const here = ["http://127.0.0.1:8247", "http://127.0.0.1:5173"];
  return /^(localhost|127\.0\.0\.1|\[::1\]|)$/.test(comfyHost) ? here : [`http://${comfyHost}:8247`, ...here];
}

/** The origin of what the user typed, or null if it isn't a web address. */
export function calliopeAddress(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  try {
    const url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

async function getJson(url, fetchFn, timeoutMs) {
  const res = await fetchFn(url, { credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/**
 * { address, version, embeds } for a running Calliope, or null when none answers.
 * `embeds` is false for a Calliope without our host API. 5173 is every Vite app's
 * port, so an answer counts only if it is Calliope's.
 */
export async function readCalliope(address, { fetchFn = fetch, timeoutMs = 5000 } = {}) {
  let health;
  try {
    health = await getJson(`${address}/api/health`, fetchFn, timeoutMs);
  } catch {
    return null;
  }
  if (health?.status !== "ok" || typeof health.version !== "string" || !("dry_run" in health)) return null;
  const host = await getJson(`${address}/api/host/tools`, fetchFn, timeoutMs).catch(() => null);
  return { address, version: health.version, embeds: host?.protocol === 1 };
}

/** The first of `addresses` that can run in the panel, or else any that answers. */
export async function findCalliope(addresses, options) {
  const found = (await Promise.all(addresses.map((a) => readCalliope(a, options)))).filter(Boolean);
  return found.find((c) => c.embeds) ?? found[0] ?? null;
}

/** Tools the agent may use, one line each; `names` returns those in full. */
export async function listCalliopeTools(address, { names, group, fetchFn = fetch, timeoutMs = 8000 } = {}) {
  const { tools } = await getJson(`${address}/api/host/tools`, fetchFn, timeoutMs);
  if (names?.length) return tools.filter((t) => names.includes(t.name));
  return tools
    .filter((t) => !group || t.groups.includes(group))
    .map((t) => ({ name: t.name, groups: t.groups, about: t.description.split(". ")[0].slice(0, 160) }));
}

/** Run one Calliope tool. A refusal is thrown with Calliope's own reason. */
export async function callCalliope(address, { tool, args, projectId, sessionId }, { fetchFn = fetch, timeoutMs = 15000 } = {}) {
  const res = await fetchFn(`${address}/api/host/call`, {
    method: "POST",
    credentials: "omit",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tool, arguments: args ?? {}, project_id: projectId ?? null, session_id: sessionId ?? null }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const detail = body?.detail;
    throw new Error(typeof detail === "string" ? detail : `Calliope refused ${tool} (HTTP ${res.status}): ${JSON.stringify(detail ?? null)}`);
  }
  return body;
}

/** The picture an image job made, small enough to send to the agent. */
export async function readCalliopePicture(address, jobId, { fetchFn = fetch, timeoutMs = 15000, shrink = shrinkPicture } = {}) {
  const job = await getJson(`${address}/api/jobs/${jobId}`, fetchFn, timeoutMs);
  const path = job.output_paths?.find((p) => /\.(png|jpe?g|webp)$/i.test(p));
  if (!path) throw new Error(`Job ${jobId} (${job.kind}, ${job.status}) has no picture to look at.`);
  const url = `${address}/api/file?path=${encodeURIComponent(path)}`;
  const res = await fetchFn(url, { credentials: "omit", signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`Calliope couldn't send the picture (HTTP ${res.status}).`);
  return { ok: true, job_id: job.id, mimeType: "image/jpeg", image: await shrink(await res.blob()) };
}

async function shrinkPicture(blob, longest = 1024) {
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(1, longest / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const draw = canvas.getContext("2d");
  draw.fillStyle = "#fff"; // JPEG has no transparency
  draw.fillRect(0, 0, canvas.width, canvas.height);
  draw.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return canvas.toDataURL("image/jpeg", 0.85).split(",")[1];
}

/** What the agent should know when the user writes while Calliope is on screen. */
export function calliopeChatContext(context) {
  const at = [
    context?.path && `page ${context.path}`,
    context?.projectId && `project ${context.projectId}`,
    context?.canvasId && `canvas ${context.canvasId}`,
  ].filter(Boolean).join(", ");
  return `The user has Calliope open over the canvas${at ? ` (${at})` : ""}. If you have a Calliope tool, use it to act in it.`;
}
