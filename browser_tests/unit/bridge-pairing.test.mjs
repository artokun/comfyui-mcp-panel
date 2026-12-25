/**
 * Advertised-bridge pairing. `POST /comfyui_mcp_panel/advertise_bridge` is
 * unauthenticated, and the panel used to dial whatever wss:// URL was posted there and
 * send the user's typed API keys over it. Now an advertised wss:// URL is used only when
 * its sig = HMAC-SHA256(K, "cmcp-bridge-v1\n" + url) verifies under the pairing key K the
 * user carried to this origin (pairing-link fragment or pasted code). These tests drive
 * the shipped lib/bridge-pairing.js.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import {
  bridgeProofFor,
  bridgeSecretRefused,
  bridgeSigFor,
  classifyAdvertisedBridge,
  consoleUrlAllowed,
  constantTimeEqual,
  consumePairingFragment,
  createBridgeSecretGate,
  extractPairingFromHash,
  normalizePairingCode,
  pageNeedsPairing,
  pairingCardView,
  prepareBridgeProof,
  PAIRING_STORAGE_KEY,
  savePairingKey,
  storedPairingKey,
  trustChosenBridgeUrl,
} from "../../web/js/lib/bridge-pairing.js";
import { confirmedAddresses } from "../../web/js/lib/confirmed-addresses.js";

const subtle = webcrypto.subtle;
// Same vector comfyui-mcp's src/__tests__/services/bridge-pairing.test.ts pins, so the
// two halves of the contract cannot drift apart silently.
const VECTOR_KEY = "test-pairing-key-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const VECTOR_URL = "wss://shiny-otter.trycloudflare.com/?token=abc";
const VECTOR_SIG = "de5f90d11c9c7e38d7334f4ff924b15e1d84c7b953a59186ef2fa5db20f17c1d";

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), _m: m };
}

test("signature matches the orchestrator's contract vector", async () => {
  assert.equal(await bridgeSigFor(VECTOR_KEY, VECTOR_URL, subtle), VECTOR_SIG);
});

test("a valid signed advertisement is accepted", async () => {
  const v = await classifyAdvertisedBridge({ url: VECTOR_URL, sig: VECTOR_SIG, key: VECTOR_KEY, subtle });
  assert.deepEqual(v, { secure: VECTOR_URL, reason: null });
});

test("an unsigned advertisement (old comfyui-mcp, or anyone) is refused", async () => {
  assert.deepEqual(await classifyAdvertisedBridge({ url: VECTOR_URL, key: VECTOR_KEY, subtle }), {
    secure: null,
    reason: "unsigned",
  });
  // The pack refused the unsigned POST and dropped the URL; the panel still says why.
  assert.deepEqual(await classifyAdvertisedBridge({ url: null, refused: "unsigned", key: VECTOR_KEY, subtle }), {
    secure: null,
    reason: "unsigned",
  });
});

test("a forged advertisement is refused: attacker URL, or a sig made with another key", async () => {
  // Replaying the real sig against the attacker's URL fails…
  const swapped = await classifyAdvertisedBridge({
    url: "wss://attacker.example/?token=x",
    sig: VECTOR_SIG,
    key: VECTOR_KEY,
    subtle,
  });
  assert.deepEqual(swapped, { secure: null, reason: "bad_sig" });
  // …and so does a sig the attacker computed with their own key.
  const ownKey = await bridgeSigFor("attacker-key-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB", VECTOR_URL, subtle);
  assert.deepEqual(await classifyAdvertisedBridge({ url: VECTOR_URL, sig: ownKey, key: VECTOR_KEY, subtle }), {
    secure: null,
    reason: "bad_sig",
  });
  // Malformed sigs never reach the comparison.
  for (const sig of ["", "zz".repeat(32), VECTOR_SIG.toUpperCase(), 42]) {
    assert.equal((await classifyAdvertisedBridge({ url: VECTOR_URL, sig, key: VECTOR_KEY, subtle })).secure, null);
  }
});

test("a signed advertisement with no pairing key in this browser is refused", async () => {
  assert.deepEqual(await classifyAdvertisedBridge({ url: VECTOR_URL, sig: VECTOR_SIG, key: null, subtle }), {
    secure: null,
    reason: "unpaired",
  });
});

test("nothing advertised is not an error", async () => {
  assert.deepEqual(await classifyAdvertisedBridge({ url: null, sig: null, key: VECTOR_KEY, subtle }), {
    secure: null,
    reason: null,
  });
});

test("constant-time compare is plain equality on results", () => {
  assert.equal(constantTimeEqual("abc", "abc"), true);
  assert.equal(constantTimeEqual("abc", "abd"), false);
  assert.equal(constantTimeEqual("abc", "abcd"), false);
  assert.equal(constantTimeEqual("abc", undefined), false);
});

test("the pairing fragment is saved and removed from the address bar, other hash parts kept", () => {
  const storage = memoryStorage();
  const calls = [];
  const history = { state: { s: 1 }, replaceState: (...a) => calls.push(a) };
  const key = consumePairingFragment({
    location: { pathname: "/", search: "?q=1", hash: `#graph=2&cmcp-pair=${VECTOR_KEY}` },
    history,
    storage,
  });
  assert.equal(key, VECTOR_KEY);
  assert.equal(storage.getItem(PAIRING_STORAGE_KEY), VECTOR_KEY);
  assert.deepEqual(calls, [[{ s: 1 }, "", "/?q=1#graph=2"]]);

  const bare = [];
  consumePairingFragment({
    location: { pathname: "/", search: "", hash: `#cmcp-pair=${VECTOR_KEY}` },
    history: { state: null, replaceState: (...a) => bare.push(a) },
    storage: memoryStorage(),
  });
  assert.deepEqual(bare, [[null, "", "/"]]);
});

test("no fragment leaves the address bar and storage alone", () => {
  const storage = memoryStorage();
  let touched = false;
  const key = consumePairingFragment({
    location: { pathname: "/", search: "", hash: "#graph=2" },
    history: { replaceState: () => (touched = true) },
    storage,
  });
  assert.equal(key, null);
  assert.equal(touched, false);
  assert.equal(storage._m.size, 0);
  assert.deepEqual(extractPairingFromHash(""), { key: null, rest: "" });
});

test("the paste field accepts the bare code or the whole pairing link, nothing else", () => {
  assert.equal(normalizePairingCode(`  ${VECTOR_KEY} `), VECTOR_KEY);
  assert.equal(normalizePairingCode(`https://pod-3000.proxy.runpod.net/#cmcp-pair=${VECTOR_KEY}`), VECTOR_KEY);
  assert.equal(normalizePairingCode("short"), null);
  assert.equal(normalizePairingCode("has spaces in it but is long enough to pass"), null);
  const storage = memoryStorage();
  assert.equal(savePairingKey(storage, "nope"), null);
  assert.equal(storedPairingKey(storage), null);
  assert.equal(savePairingKey(storage, VECTOR_KEY), VECTOR_KEY);
  assert.equal(storedPairingKey(storage), VECTOR_KEY);
});

test("a bridge is used when it is on this computer, verified, or chosen", () => {
  const gate = createBridgeSecretGate();
  const other = "wss://bridge.example/?token=x";
  assert.equal(gate.allows(other), false, "neither verified nor chosen");
  gate.markVerified(VECTOR_URL);
  assert.equal(gate.allows(VECTOR_URL), true);
  assert.equal(gate.allows("ws://127.0.0.1:9199"), true);
  assert.equal(gate.allows("wss://my-own-relay.example/s/abc?token=t"), false);
  assert.equal(gate.allows(""), false);
  gate.trustChosen(other);
  assert.equal(gate.allows(other), true);
});

test("a saved Bridge URL counts as chosen once it is confirmed in this browser", () => {
  const url = "ws://saved.example:9300/agent";
  trustChosenBridgeUrl(url);
  assert.equal(bridgeSecretRefused(url), true);
  confirmedAddresses.confirm("bridge", url);
  trustChosenBridgeUrl(url);
  assert.equal(bridgeSecretRefused(url), false);
});

test("a link with another pairing code asks before it replaces the saved one", () => {
  const other = "B".repeat(43);
  const open = (storage, key) => {
    const asked = [];
    const moved = [];
    const saved = consumePairingFragment({
      location: { pathname: "/", search: "", hash: `#cmcp-pair=${key}` },
      history: { state: null, replaceState: (...a) => moved.push(a[2]) },
      storage,
      onDifferent: (k) => asked.push(k),
    });
    assert.deepEqual(moved, ["/"], "the code leaves the address bar either way");
    return { saved, asked };
  };
  const storage = memoryStorage();
  assert.deepEqual(open(storage, VECTOR_KEY), { saved: VECTOR_KEY, asked: [] }, "first pairing");
  assert.deepEqual(open(storage, VECTOR_KEY), { saved: VECTOR_KEY, asked: [] }, "the same code");
  assert.deepEqual(open(storage, other), { saved: null, asked: [other] });
  assert.equal(storedPairingKey(storage), VECTOR_KEY);
});

test("console_url secrets go only to loopback or the bridge's own host", () => {
  const bridge = "wss://shiny-otter.trycloudflare.com/?token=abc";
  assert.equal(consoleUrlAllowed("http://127.0.0.1:9197", bridge), true);
  assert.equal(consoleUrlAllowed("http://localhost:9197", bridge), true);
  assert.equal(consoleUrlAllowed("http://[::1]:9197", bridge), true);
  assert.equal(consoleUrlAllowed("https://shiny-otter.trycloudflare.com/console", bridge), true);
  assert.equal(consoleUrlAllowed("https://attacker.example", bridge), false);
  assert.equal(consoleUrlAllowed("https://shiny-otter.trycloudflare.com.attacker.example", bridge), false);
  assert.equal(consoleUrlAllowed("javascript:alert(1)", bridge), false);
  assert.equal(consoleUrlAllowed("https://attacker.example", null), false);
  assert.equal(consoleUrlAllowed("not a url", bridge), false);
});

test("the page-wide gate's free functions follow the same rule", async () => {
  const lib = await import("../../web/js/lib/bridge-pairing.js");
  const other = "wss://free-fn.example/?token=x";
  assert.equal(lib.bridgeSecretRefused(other), true);
  assert.equal(lib.bridgeSecretRefused("ws://127.0.0.1:9199"), false);
  confirmedAddresses.confirm("bridge", other);
  lib.trustChosenBridgeUrl(other);
  assert.equal(lib.bridgeSecretRefused(other), false);
});

test("pairing card: hidden off https, where an advertised bridge is never used", () => {
  for (const protocol of ["http:", "file:", undefined]) {
    assert.deepEqual(pairingCardView({ protocol, hasKey: false, refusal: "unpaired" }), {
      show: false,
      prominent: false,
      state: "off",
    });
  }
});

test("pairing card: prominent exactly when a signed bridge is waiting on the user", () => {
  assert.deepEqual(pairingCardView({ protocol: "https:", hasKey: false, refusal: "unpaired" }), {
    show: true,
    prominent: true,
    state: "needed",
  });
  // A saved code that isn't the advertiser's still needs the user: the card must not
  // read "paired" just because SOME code is stored.
  assert.deepEqual(pairingCardView({ protocol: "https:", hasKey: true, refusal: "bad_sig" }), {
    show: true,
    prominent: true,
    state: "mismatch",
  });
});

test("pairing card: one quiet line when nothing is waiting on a code", () => {
  for (const refusal of [null, undefined, "unsigned", "no_crypto"]) {
    assert.deepEqual(pairingCardView({ protocol: "https:", hasKey: true, refusal }), {
      show: true,
      prominent: false,
      state: "paired",
    });
    assert.deepEqual(pairingCardView({ protocol: "https:", hasKey: false, refusal }), {
      show: true,
      prominent: false,
      state: "idle",
    });
  }
});

test("a verified proof=1 URL gets the proof comfyui-mcp expects, on the tunnel and on loopback", async () => {
  const url = "wss://a.example/?token=ticket&proof=1&local=9199";
  await prepareBridgeProof(VECTOR_KEY, url, subtle);
  // Same vector comfyui-mcp's bridge-ticket.test.ts pins.
  const proof = "5842732162316927ccc420b68b3973662485ad789752992a88b457c731a33624";
  assert.equal(bridgeProofFor(url), proof);
  assert.equal(bridgeProofFor("ws://127.0.0.1:9199/?token=ticket"), proof);
  // The same ticket at an address nobody signed gets nothing.
  for (const other of ["ws://127.0.0.1:6666/?token=ticket", "ws://127.0.0.1:9199/x?token=ticket", "wss://b.example/?token=ticket&proof=1"]) {
    assert.equal(bridgeProofFor(other), undefined);
  }
});

test("an older comfyui-mcp's URL, a hand-typed URL and a plain local one get no proof", async () => {
  await prepareBridgeProof(VECTOR_KEY, "wss://a.example/?token=old-style", subtle);
  await prepareBridgeProof(null, "wss://a.example/?token=no-key&proof=1", subtle);
  for (const url of ["wss://a.example/?token=old-style", "wss://a.example/?token=no-key&proof=1", "ws://127.0.0.1:9199", ""]) {
    assert.equal(bridgeProofFor(url), undefined);
  }
});

test("a bridge that wants a proof is dialled only on the port inside its signed URL", async () => {
  const { directLocalBridgeUrl } = await import("../../web/js/lib/direct-local-bridge.js");
  const localUrl = "ws://127.0.0.1:6666";
  const at = (query) => directLocalBridgeUrl({ secureUrl: `wss://t.example/?token=k${query}`, localUrl });
  assert.equal(at("&proof=1&local=9199"), "ws://127.0.0.1:9199/?token=k");
  assert.equal(at("&proof=1"), null);
  assert.equal(at("&proof=1&local=9199%40evil.example"), null);
  assert.equal(at(""), "ws://127.0.0.1:6666/?token=k");
});

test("the app must open the page paired only on another computer's https page without a good code", () => {
  const remote = { protocol: "https:", hostname: "abc123-8188.proxy.runpod.net" };
  assert.equal(pageNeedsPairing({ ...remote, hasKey: false }), true);
  assert.equal(pageNeedsPairing({ ...remote, hasKey: true, refusal: "bad_sig" }), true);
  assert.equal(pageNeedsPairing({ ...remote, hasKey: true, refusal: null }), false);
  for (const hostname of ["127.0.0.1", "localhost", "[::1]"]) {
    for (const protocol of ["http:", "https:"]) assert.equal(pageNeedsPairing({ protocol, hostname, hasKey: false }), false);
  }
});
