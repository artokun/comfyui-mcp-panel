import { isEmbeddedDesktopShell } from "./voice-support.js";

// #2023: reduce DirectWrite emoji fallback while replaying long transcripts in
// Windows Desktop. A saved preference takes precedence on every host.
export function preferTextSymbols(value, { userAgent, electronBridge } = {}) {
  if (typeof value === "boolean") return value;
  return /\bWindows\b/i.test(userAgent || "") &&
    isEmbeddedDesktopShell({ userAgent, electronBridge });
}
