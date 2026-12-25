// Connect, when no agent is running: open the ComfyUI MCP app, or download it.

const RELEASE = "https://github.com/artokun/comfyui-mcp/releases";
export const APP_PAGE = `${RELEASE}/tag/desktop-latest`;
const file = (name) => `${RELEASE}/download/desktop-latest/ComfyUI-MCP-${name}`;

/** The app shows this ComfyUI's address for the person to accept, if it's a new one. */
export const appLink = (origin) => `comfyui-mcp://start?url=${encodeURIComponent(origin)}`;

const architecture = async (nav) =>
  (await nav?.userAgentData?.getHighEntropyValues?.(["architecture"]).catch(() => null))?.architecture;

/** Whether there is an app for this device: not for phones, tablets, ChromeOS or ARM Linux. */
export async function hasApp(nav) {
  const ua = String(nav?.userAgent ?? "");
  if (/Android|iPhone|iPad|CrOS/i.test(ua) || (/Mac/i.test(ua) && nav?.maxTouchPoints > 1)) return false;
  if (/Windows|Mac/i.test(ua)) return true;
  return /Linux/i.test(ua) && !/aarch64|armv/i.test(ua) && (await architecture(nav)) !== "arm";
}

/** The download for this computer, or null when the browser doesn't say enough.
 *  Browsers call every Mac "Intel"; only Chromium's hint tells the two apart. */
export async function appDownload(nav) {
  if (!(await hasApp(nav))) return null;
  const ua = nav.userAgent;
  if (/Windows/i.test(ua)) return file("windows-setup.exe");
  if (/Linux/i.test(ua)) return file("ubuntu.deb");
  const arch = await architecture(nav);
  if (arch === "arm") return file("mac-apple-silicon.dmg");
  if (arch === "x86") return file("mac-intel.dmg");
  return null;
}

/** Follows the app's link and resolves true if something answered it.
 *  A browser never says whether a link has an app, but the page loses focus to
 *  the app, or to the browser's question about opening it. The link goes through
 *  a frame because leaving the page would trip ComfyUI's unsaved-changes prompt. */
export function openApp(origin, { win = window, wait = 2000 } = {}) {
  const doc = win.document;
  return new Promise((resolve) => {
    const frame = doc.createElement("iframe");
    frame.hidden = true;
    const left = () => done(true);
    const hidden = () => { if (doc.visibilityState === "hidden") done(true); };
    const timer = win.setTimeout(() => done(false), wait);
    function done(opened) {
      win.clearTimeout(timer);
      win.removeEventListener("blur", left);
      doc.removeEventListener("visibilitychange", hidden);
      win.setTimeout(() => frame.remove(), 1000);
      resolve(opened);
    }
    win.addEventListener("blur", left);
    doc.addEventListener("visibilitychange", hidden);
    doc.body.append(frame);
    frame.src = appLink(origin);
  });
}
