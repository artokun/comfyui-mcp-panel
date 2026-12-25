// `?cmcp-open=1` in the page's address: a program that opens ComfyUI for someone, such as
// the desktop app, asks for the panel to be open with the cursor in the message box.
//
// It opens and focuses, and nothing else. No text is read from the address.

const PARAM = "cmcp-open=1";

/** Was it asked for? Takes only this parameter out of the address, so a reload doesn't ask again. */
export function takeOpenRequest({ location, history } = {}) {
  const parts = String(location?.search ?? "").replace(/^\?/, "").split("&");
  if (!parts.includes(PARAM)) return false;
  const rest = parts.filter((part) => part !== PARAM).join("&");
  try {
    history.replaceState(history.state, "", `${location.pathname}${rest ? `?${rest}` : ""}${location.hash}`);
  } catch {
    // The panel still opens. At worst a reload opens it again.
  }
  return true;
}

/**
 * Open the panel and put the cursor in its message box, however late ComfyUI restores its own
 * sidebar tab or shows a window. A window on top keeps the cursor until it closes. Ends once
 * the panel has kept both for `settleMs`, or as soon as the person does something else.
 *
 * @param isOpen  () => is the panel's tab the open one
 * @param open    () => open it (never closes it)
 * @param input   () => the message box, or null while it isn't there
 */
export function openAndFocus({ isOpen, open, input, doc = document, settleMs = 3000, everyMs = 150 }) {
  const windowOnTop = () =>
    [...doc.querySelectorAll('[aria-modal="true"], [role="dialog"], [role="alertdialog"], .p-dialog')].find(
      (el) => !el.closest(".cmcp-root") && el.getClientRects().length,
    );
  let settled = 0;
  let timer = null;
  const stop = () => {
    clearTimeout(timer);
    for (const type of ["pointerdown", "keydown"]) doc.removeEventListener(type, onAction, true);
  };
  // Answering ComfyUI's window is not a sign that the person wants to be elsewhere.
  const onAction = () => { if (!windowOnTop()) stop(); };
  const step = () => {
    timer = setTimeout(step, everyMs);
    if (!isOpen()) {
      settled = 0;
      open();
      return;
    }
    const box = input();
    if (!box || windowOnTop()) {
      settled = 0;
      return;
    }
    if (doc.activeElement !== box) {
      settled = 0;
      box.focus();
      return;
    }
    settled += everyMs;
    if (settled >= settleMs) stop();
  };
  for (const type of ["pointerdown", "keydown"]) doc.addEventListener(type, onAction, true);
  step();
  return stop;
}
