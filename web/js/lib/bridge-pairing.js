// Bridge pairing — which advertised wss:// bridge a REMOTE pod's panel may trust.
//
// THE HOLE THIS CLOSES. `POST /comfyui_mcp_panel/advertise_bridge` is unauthenticated:
// anyone who can reach the pod's ComfyUI port can post a wss:// URL. This panel then
// connected to whatever was posted and sent the user's typed API keys over it
// (`set_secret`), and followed the `console_url` that bridge handed back. So anyone who
// could reach the pod could choose where the user's keys went.
//
// THE PROOF. The comfyui-mcp the user runs holds a pairing key K per pod origin. The user
// carries K to this origin once — by opening the pairing link `<origin>/#cmcp-pair=<K>`
// that comfyui-mcp prints (a URL FRAGMENT, which the browser never sends to any server),
// or by pasting the code into the Connect menu's pairing card. Every advertisement now
// carries sig = HMAC-SHA256(K, "cmcp-bridge-v1\n" + url) (K used as its UTF-8 bytes). The
// pack cannot check it (it has no K); this file does, before the panel dials the URL and
// before any secret leaves the page. Mirrors comfyui-mcp src/services/bridge-pairing.ts.
//
// NOT AFFECTED: loopback ws:// bridges, and a Bridge URL the user typed by hand — the user
// chose those, nobody can plant them through the advertise route.

import { directLocalBridgeUrl } from "./direct-local-bridge.js";

export const PAIRING_FRAGMENT_PARAM = "cmcp-pair";
export const PAIRING_STORAGE_KEY = "cmcp.bridgePairingKey";
export const BRIDGE_SIG_PREFIX = "cmcp-bridge-v1\n";
const KEY_RE = /^[A-Za-z0-9_-]{32,256}$/;
const SIG_RE = /^[0-9a-f]{64}$/;

/**
 * A pairing code from what the user pasted: the bare code, or the whole pairing link.
 * Returns null for anything that isn't one.
 */
export function normalizePairingCode(input) {
  if (typeof input !== "string") return null;
  let s = input.trim();
  if (!s) return null;
  const marker = `${PAIRING_FRAGMENT_PARAM}=`;
  const at = s.indexOf(marker);
  if (at !== -1) s = s.slice(at + marker.length).split(/[&\s]/)[0];
  return KEY_RE.test(s) ? s : null;
}

/**
 * Split our parameter out of a `location.hash`. `rest` is the hash with ONLY our part
 * removed ("" when nothing else was there), so any other fragment use is left intact.
 */
export function extractPairingFromHash(hash) {
  if (typeof hash !== "string" || !hash.startsWith("#")) return { key: null, rest: hash || "" };
  const parts = hash.slice(1).split("&");
  let key = null;
  const kept = [];
  for (const part of parts) {
    if (part.startsWith(`${PAIRING_FRAGMENT_PARAM}=`)) {
      key = normalizePairingCode(part) ?? key;
    } else if (part) {
      kept.push(part);
    }
  }
  return { key, rest: kept.length ? `#${kept.join("&")}` : "" };
}

export function storedPairingKey(storage) {
  try {
    return normalizePairingCode(storage?.getItem(PAIRING_STORAGE_KEY) ?? "");
  } catch {
    return null;
  }
}

/** Save a pasted/linked code. Returns the normalized key, or null if it wasn't one. */
export function savePairingKey(storage, input) {
  const key = normalizePairingCode(input);
  if (!key) return null;
  try {
    storage?.setItem(PAIRING_STORAGE_KEY, key);
  } catch {
    return null;
  }
  return key;
}

/**
 * Read the pairing key from the address bar, save it for this origin, and REMOVE it from
 * the address bar immediately so it does not linger in the visible URL, a screenshot, or
 * a copied link. Returns the saved key or null.
 */
export function consumePairingFragment({ location, history, storage } = {}) {
  if (!location) return null;
  const { key, rest } = extractPairingFromHash(location.hash);
  if (!key) return null;
  try {
    history?.replaceState(history.state, "", `${location.pathname}${location.search}${rest}`);
  } catch {
    /* best effort — the key is still saved */
  }
  return savePairingKey(storage, key);
}

/** Constant-time equality of two equal-format strings. */
export function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i) | 0) ^ (b.charCodeAt(i) | 0);
  return diff === 0;
}

async function hmacHex(key, message, subtle) {
  if (!subtle) throw new Error("WebCrypto unavailable");
  const enc = new TextEncoder();
  const cryptoKey = await subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await subtle.sign("HMAC", cryptoKey, enc.encode(message)));
  return Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function bridgeSigFor(key, url, subtle = globalThis.crypto?.subtle) {
  return hmacHex(key, BRIDGE_SIG_PREFIX + url, subtle);
}

// PROVING OURSELVES TO THE BRIDGE. The pod serves the advertised URL to anyone who can
// reach it, so the `token` in that URL is only a ticket: comfyui-mcp ignores a connection
// that carries it until its hello also carries HMAC-SHA256(K, prefix + ticket). A verified
// URL says so with `proof=1`; without it, comfyui-mcp is older and wants no proof.
export const BRIDGE_PROOF_PREFIX = "cmcp-bridge-proof-v1\n";
// Kept by whole URL, never by ticket: the ticket is public, so anyone can put it in a URL.
const proofs = new Map(); // verified URL, or the loopback URL it names → proof

function ticketOf(url) {
  try {
    return new URL(url).searchParams.get("token") || null;
  } catch {
    return null;
  }
}

/** Work out the proof for a URL whose sig has verified, ready for the hello. */
export async function prepareBridgeProof(key, verifiedUrl, subtle = globalThis.crypto?.subtle) {
  const ticket = ticketOf(verifiedUrl);
  if (!key || !ticket || new URL(verifiedUrl).searchParams.get("proof") !== "1") return;
  const proof = await hmacHex(key, BRIDGE_PROOF_PREFIX + ticket, subtle);
  for (const url of [verifiedUrl, directLocalBridgeUrl({ secureUrl: verifiedUrl })]) if (url) proofs.set(url, proof);
  while (proofs.size > 16) proofs.delete(proofs.keys().next().value);
}

/** The proof to send on a connection to `url`, or undefined when none is wanted. */
export function bridgeProofFor(url) {
  return proofs.get(url);
}

/**
 * Decide whether an advertised wss:// URL may be used.
 *
 * Returns `{ secure, reason }`: `secure` is the URL when its sig verifies under this
 * origin's pairing key, else null with `reason`:
 *   "unsigned" — no sig (or the pack refused an unsigned POST): an older comfyui-mcp;
 *   "unpaired" — signed, but this browser has no pairing key for this pod yet;
 *   "bad_sig"  — signed with a key that isn't ours (forged, or paired elsewhere);
 *   "no_crypto" — WebCrypto unavailable (insecure context).
 * `{ secure: null, reason: null }` when nothing was advertised at all.
 */
export async function classifyAdvertisedBridge({ url, sig, refused, key, subtle = globalThis.crypto?.subtle } = {}) {
  const isWss = typeof url === "string" && url.startsWith("wss://");
  if (!isWss) return { secure: null, reason: refused === "unsigned" ? "unsigned" : null };
  if (typeof sig !== "string" || !SIG_RE.test(sig)) return { secure: null, reason: "unsigned" };
  if (!key) return { secure: null, reason: "unpaired" };
  if (!subtle) return { secure: null, reason: "no_crypto" };
  let expected;
  try {
    expected = await bridgeSigFor(key, url, subtle);
  } catch {
    return { secure: null, reason: "no_crypto" };
  }
  return constantTimeEqual(expected, sig) ? { secure: url, reason: null } : { secure: null, reason: "bad_sig" };
}

/**
 * What the Connect menu's pairing card shows.
 *
 * Pairing only matters on an https page (a remote pod): that is the only place an
 * advertised wss:// bridge is used. There the card is PROMINENT exactly when the user has
 * to act — a signed bridge is being advertised and this browser cannot verify it:
 *   "needed"   — refusal "unpaired": no pairing code in this browser yet;
 *   "mismatch" — refusal "bad_sig": a code is saved, but not the advertiser's.
 * Otherwise it is one quiet line: "paired" (a code is saved) or "idle" (none, and nothing
 * is waiting on one). `refusal` is the reason from the LATEST classifyAdvertisedBridge.
 */
export function pairingCardView({ protocol, hasKey, refusal } = {}) {
  if (protocol !== "https:") return { show: false, prominent: false, state: "off" };
  if (refusal === "bad_sig") return { show: true, prominent: true, state: "mismatch" };
  if (refusal === "unpaired") return { show: true, prominent: true, state: "needed" };
  return { show: true, prominent: false, state: hasKey ? "paired" : "idle" };
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/**
 * Whether the chat can't connect by itself here, because this https page of another
 * computer holds no pairing code, or one that was just refused. The app's Open ComfyUI
 * button opens the page paired.
 */
export function pageNeedsPairing({ protocol, hostname, hasKey, refusal } = {}) {
  if (protocol !== "https:" || LOOPBACK_HOSTS.has(String(hostname).toLowerCase())) return false;
  return !hasKey || refusal === "bad_sig";
}

function parse(url) {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

export function isLoopbackUrl(url) {
  const u = parse(url);
  return !!u && LOOPBACK_HOSTS.has(u.hostname.toLowerCase());
}

/**
 * May the panel send credentials to this console URL (the bridge's `console_url`)?
 * Only when it is loopback, or the SAME host as the bridge the panel is connected to —
 * which is itself loopback, user-typed, or a verified advertisement. Anything else is a
 * bridge trying to send the user's keys somewhere new.
 */
export function consoleUrlAllowed(consoleUrl, bridgeUrl) {
  const c = parse(consoleUrl);
  if (!c || (c.protocol !== "http:" && c.protocol !== "https:")) return false;
  if (LOOPBACK_HOSTS.has(c.hostname.toLowerCase())) return true;
  const b = parse(bridgeUrl);
  return !!b && b.hostname.toLowerCase() === c.hostname.toLowerCase();
}

/**
 * Remembers which bridge URLs came from the advertise route, and which of those were
 * verified. A URL that came from an advertisement must be verified before any secret is
 * sent over it; URLs from anywhere else (loopback defaults, the user's own Bridge URL,
 * the pack's /connect reply) are unchanged.
 */
export function createBridgeSecretGate() {
  const advertised = new Set();
  const verified = new Set();
  const chosen = new Set();
  return {
    noteAdvertised(url) {
      if (typeof url === "string" && url) advertised.add(url);
    },
    markVerified(url) {
      if (typeof url !== "string" || !url) return;
      advertised.add(url);
      verified.add(url);
    },
    /** The user chose this URL (typed/saved Bridge URL): trusted even if also advertised. */
    trustChosen(url) {
      if (typeof url === "string" && url) chosen.add(url);
    },
    allows(url) {
      if (typeof url !== "string" || !url) return false;
      if (isLoopbackUrl(url) && url.startsWith("ws://")) return true;
      if (chosen.has(url) || verified.has(url)) return true;
      return !advertised.has(url);
    },
  };
}

/** The page-wide gate (the bridge client and the advertise reader share it). */
export const bridgeSecretGate = createBridgeSecretGate();

/** Free-function views of the page-wide gate (what the bridge client calls). */
export function trustChosenBridgeUrl(url) {
  bridgeSecretGate.trustChosen(url);
}
/** True when secrets must NOT be sent over this bridge URL. */
export function bridgeSecretRefused(url) {
  return !bridgeSecretGate.allows(url);
}
