// Addresses from ComfyUI's settings are used once the person has confirmed them in this
// browser. The panel's own functions are lifted out of the shipped file.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

import {
  addressInSentence,
  fullAddress,
  addressText,
  CONFIRMED_ADDRESSES_KEY,
  createConfirmedAddresses,
  isOwnComputer,
} from "../../web/js/lib/confirmed-addresses.js";
import { DEFAULT_BRIDGE_URL, resolvedDefaultBridgeUrl } from "../../web/js/lib/bridge-defaults.js";

const PANEL = readFileSync(new URL("../../web/js/comfyui-mcp-panel.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");

/** A function of the panel, up to the brace that closes it at the same indent. */
function shipped(signature) {
  const start = PANEL.indexOf(signature);
  assert.notEqual(start, -1, `missing: ${signature}`);
  const indent = PANEL.slice(PANEL.lastIndexOf("\n", start) + 1, start);
  return PANEL.slice(start, PANEL.indexOf(`\n${indent}}`, start) + indent.length + 2);
}

function browser() {
  const kept = new Map();
  const storage = {
    getItem: (key) => kept.get(key) ?? null,
    setItem: (key, value) => kept.set(key, String(value)),
  };
  return { kept, answers: () => createConfirmedAddresses(() => storage) };
}

const REMOTE = "ws://agent.example:9300/x";

test("this computer needs no confirmation, everything else does", () => {
  const { answers } = browser();
  const a = answers();
  for (const url of ["ws://127.0.0.1:9199", "ws://localhost:9300/", "ws://[::1]:9199"]) assert.equal(a.allowed("bridge", url), true, url);
  for (const url of [REMOTE, "wss://agent.example/", "ws://192.168.1.20:9199", "wss://127.0.0.1:9199", "ws://127.0.0.1.example:9199", "ws://127.0.0.1@agent.example/", "http://127.0.0.1:9199", "not an address", ""]) {
    assert.equal(a.allowed("bridge", url), false, url);
  }
  for (const url of ["localhost:11434", "127.0.0.1", ":11500", "::1", "0.0.0.0"]) assert.equal(a.allowed("ollama", url), true, url);
  for (const purpose of ["ollama", "custom", "comfyui"]) {
    for (const url of ["http://127.0.0.1:11434", "https://localhost:8000/v1"]) assert.equal(a.allowed(purpose, url), true, url);
    for (const url of ["https://api.example/v1", "192.168.1.20:8000/v1", "127.0.0.1:11434@api.example", "http:/api.example/v1", "ws://127.0.0.1:1"]) assert.equal(a.allowed(purpose, url), false, url);
  }
  assert.equal(isOwnComputer("bridge", null), false);
});

test("a confirmation is for one purpose and one whole address", () => {
  const { answers } = browser();
  const a = answers();
  a.confirm("custom", "https://API.example:443/v1/");
  for (const same of ["https://api.example/v1", " https://api.example/v1/ ", "https://api.example/a/../v1"]) assert.equal(a.allowed("custom", same), true, same);
  for (const other of ["http://api.example/v1", "https://api.example/v2", "https://api.example", "https://api.example:8443/v1", "https://b.api.example/v1", "https://user@api.example/v1", "https://user:word@api.example/v1", "https://api.example/v1?to=b", "https://api.example/v1#b"]) {
    assert.equal(a.allowed("custom", other), false, other);
  }
  assert.equal(a.allowed("ollama", "https://api.example/v1"), false);
  assert.equal(fullAddress("custom", "https://API.example:443/v1/"), "https://api.example/v1");
  a.confirm("bridge", "wss://one@agent.example/x?token=1");
  assert.equal(a.confirmed("bridge", "wss://one@agent.example/x?token=1"), true);
  for (const other of ["wss://two@agent.example/x?token=1", "wss://one@agent.example/x?token=2", "wss://one@agent.example/x?token=1&to=b", "wss://agent.example/x"]) {
    assert.deepEqual([a.allowed("bridge", other), a.waiting("bridge", other)], [false, true], other);
  }
});

test("an address has the form the agent uses", () => {
  const forms = JSON.parse(readFileSync(new URL("./fixtures/address-forms.json", import.meta.url), "utf8"));
  for (const [purpose, given, full] of forms) {
    assert.equal(fullAddress(purpose, given), full, `${purpose} ${given}`);
    assert.equal(fullAddress(purpose, full), full, `${purpose} ${full} stays as it is`);
    const { kept, answers } = browser();
    answers().confirm(purpose, given);
    assert.deepEqual(JSON.parse(kept.get(CONFIRMED_ADDRESSES_KEY))[purpose].use, [full]);
    assert.equal(answers().confirmed(purpose, full), true);
  }
  const a = browser().answers();
  a.confirm("ollama", "ollama.example");
  assert.equal(a.confirmed("ollama", "http://ollama.example"), false, "that is port 80");
  a.confirm("bridge", "wss://agent.example/x");
  assert.equal(a.confirmed("bridge", "wss://agent.example/x/"), false, "dialled as it is written");
});

test("\"Don't use it\" takes an earlier yes back", () => {
  const one = browser();
  one.answers().confirm("ollama", "ollama.example");
  one.answers().skip("ollama", "http://ollama.example:11434/");
  assert.deepEqual([one.answers().allowed("ollama", "ollama.example"), one.answers().confirmed("ollama", "ollama.example")], [false, false]);
  assert.deepEqual(JSON.parse(one.kept.get(CONFIRMED_ADDRESSES_KEY)).ollama, { use: [], skip: ["http://ollama.example:11434"], clear: true });
});

test("the agent is told once to clear an address that isn't used", () => {
  const one = browser();
  const a = one.answers();
  a.skip("bridge", REMOTE);
  a.skip("comfyui", "https://comfy.example");
  assert.deepEqual(a.untold(), [], "the agent saves neither");
  a.skip("custom", "https://api.example/v1");
  a.askAgain("custom", "https://api.example/v1");
  assert.deepEqual(one.answers().untold(), ["custom"], "still so after a reload, and when it is asked about again");
  one.answers().told("custom");
  assert.deepEqual(one.answers().untold(), []);
  a.skip("custom", "https://api.example/v1");
  a.confirm("custom", "https://api.example/v1");
  assert.deepEqual(a.untold(), [], "a later yes counts");
  assert.equal(a.confirmed("custom", "https://api.example/v1"), true);
});

test("the answers stay in this browser and survive a reload", () => {
  const one = browser();
  one.answers().confirm("bridge", REMOTE);
  assert.equal(one.answers().allowed("bridge", REMOTE), true);
  assert.deepEqual([...one.kept.keys()], [CONFIRMED_ADDRESSES_KEY]);
  assert.equal(browser().answers().allowed("bridge", REMOTE), false, "another browser asks");
});

test("only the answer to the question is a confirmation", () => {
  const { kept, answers } = browser();
  const old = { "comfyui-mcp.panel.bridgeUrl": REMOTE, "comfyui-mcp.bridgeUrl.single": REMOTE, "cmcp.bridgeUrl": REMOTE };
  for (const [key, value] of Object.entries(old)) kept.set(key, value);
  const a = answers();
  assert.deepEqual([a.allowed("bridge", REMOTE), a.confirmed("bridge", REMOTE), a.waiting("bridge", REMOTE)], [false, false, true]);
  a.askAgain("bridge", REMOTE);
  assert.equal(kept.has(CONFIRMED_ADDRESSES_KEY), false, "asking writes nothing");
  a.skip("bridge", REMOTE);
  assert.deepEqual([a.allowed("bridge", REMOTE), a.confirmed("bridge", REMOTE)], [false, false]);
  a.confirm("bridge", REMOTE);
  assert.deepEqual([a.allowed("bridge", REMOTE), a.confirmed("bridge", REMOTE)], [true, true]);
  assert.deepEqual([a.allowed("bridge", "ws://127.0.0.1:9199"), a.confirmed("bridge", "ws://127.0.0.1:9199")], [true, false], "never asked about");
  assert.equal(a.confirmed("bridge", ""), false);
});

test("without storage an answer lasts until the page is closed", () => {
  const a = createConfirmedAddresses(() => { throw new Error("blocked"); });
  a.confirm("bridge", REMOTE);
  assert.equal(a.allowed("bridge", REMOTE), true);
  // The same when the storage is full and holds an earlier answer.
  const full = createConfirmedAddresses(() => ({
    getItem: () => '{"bridge":{"use":["ws://earlier.example"],"skip":[]}}',
    setItem: () => { throw new Error("full"); },
  }));
  full.confirm("bridge", REMOTE);
  assert.deepEqual([full.allowed("bridge", REMOTE), full.allowed("bridge", "ws://earlier.example/")], [true, true]);
});

test("damaged storage confirms nothing", () => {
  for (const value of ["{", "[]", "1", '{"bridge":true}', '{"bridge":{"use":"ws://agent.example:9300/x"}}']) {
    const { kept, answers } = browser();
    kept.set(CONFIRMED_ADDRESSES_KEY, value);
    assert.equal(answers().allowed("bridge", REMOTE), false, value);
  }
});

test("\"Don't use it\" isn't asked again until the address is entered again", () => {
  const a = browser().answers();
  assert.equal(a.waiting("bridge", REMOTE), true);
  a.skip("bridge", REMOTE);
  assert.deepEqual([a.waiting("bridge", REMOTE), a.allowed("bridge", REMOTE), a.unconfirmed("bridge", REMOTE)], [false, false, true]);
  a.askAgain("bridge", REMOTE);
  assert.deepEqual([a.waiting("bridge", REMOTE), a.allowed("bridge", REMOTE)], [true, false]);
  a.confirm("bridge", REMOTE);
  a.askAgain("bridge", REMOTE);
  assert.equal(a.allowed("bridge", REMOTE), true, "a change of the setting takes no confirmation away");
  assert.equal(a.waiting("bridge", ""), false);
});

test("the address is shown in full, without a token", () => {
  assert.equal(addressText("bridge", "wss://agent.example:9300/a/b?token=abcdef&x=1"), "wss://agent.example:9300/a/b?token=***&x=1");
  assert.equal(addressText("custom", "https://127.0.0.1@api.example/v1/"), "https://***@api.example/v1");
  assert.equal(addressText("custom", "https://user:word@api.example/v1?a=b#c"), "https://***@api.example/v1?a=b#c");
  assert.equal(addressText("custom", "http:/api.example/v1"), "http://api.example/v1");
  assert.equal(addressText("custom", "192.168.1.20:8000/v1"), "192.168.1.20:8000/v1");
  assert.equal(addressText("ollama", "ollama.example"), "http://ollama.example:11434");
  assert.equal(addressInSentence("custom", "https://api.example/v1"), "\u2066https://api.example/v1\u2069");
});

test("only the text about a base URL names New chat, in every language", () => {
  const folder = new URL("../../locales/", import.meta.url);
  const languages = readdirSync(folder);
  assert.equal(languages.length, 12);
  for (const language of languages) {
    const { panel } = JSON.parse(readFileSync(new URL(`${language}/main.json`, folder), "utf8")).comfyuiMcpPanel;
    assert.ok(panel.confirm_address_skipped_agent.includes(panel.new_chat), language);
    assert.ok(!panel.confirm_address_skipped.includes(panel.new_chat), language);
  }
});

test("the Bridge URL of the settings is used once it is confirmed", () => {
  const confirmedAddresses = browser().answers();
  let saved = REMOTE;
  const env = { SETTING_BRIDGE: "s", DEFAULT_BRIDGE_URL, resolvedDefaultBridgeUrl, confirmedAddresses, getSetting: () => saved };
  const { load, forBackend } = new Function(...Object.keys(env), `
    ${shipped("function usableBridgeUrl() {")}
    ${shipped("function loadBridgeUrl() {")}
    ${shipped("function configuredBridgeUrlFor(backend) {")}
    return { load: loadBridgeUrl, forBackend: configuredBridgeUrlFor };`)(...Object.values(env));
  assert.deepEqual([load(), forBackend("codex")], [DEFAULT_BRIDGE_URL, DEFAULT_BRIDGE_URL]);
  confirmedAddresses.confirm("bridge", REMOTE);
  assert.deepEqual([load(), forBackend("codex")], [REMOTE, REMOTE]);
  saved = "ws://127.0.0.1:9300";
  assert.equal(load(), saved, "on this computer");
  saved = "wss://agent.example/x/";
  confirmedAddresses.confirm("bridge", saved);
  assert.equal(load(), saved, "with the slash at the end");
});

test("an address that waits for an answer isn't overwritten by the panel", () => {
  const confirmedAddresses = browser().answers();
  let saved = REMOTE;
  const env = {
    SETTING_BRIDGE: "s", STORAGE_KEY_BRIDGE: "l", confirmedAddresses,
    window: { localStorage: { setItem() {} } },
    getSetting: () => saved, setSetting: (_id, value) => { saved = value; },
  };
  const save = new Function(...Object.keys(env), `${shipped("function saveBridgeUrl(url")}; return saveBridgeUrl;`)(...Object.values(env));
  save(DEFAULT_BRIDGE_URL);
  assert.equal(saved, REMOTE);
  save(DEFAULT_BRIDGE_URL, { byPerson: true });
  assert.equal(saved, DEFAULT_BRIDGE_URL);
});

test("another ComfyUI is named to the agent once it is confirmed", () => {
  const confirmedAddresses = browser().answers();
  const page = "http://192.168.1.5:8188";
  let saved = "https://comfy.example";
  const env = {
    SETTING_BRIDGE: "b", SETTING_OLLAMA_BASE_URL: "o", SETTING_CUSTOM_BASE_URL: "c", SETTING_REMOTE_URL: "r",
    confirmedAddresses, fullAddress, getSetting: (id) => (id === "r" ? saved : ""), window: { location: { origin: page } },
  };
  const { url, waits } = new Function(...Object.keys(env), `
    ${["function remoteUrlSetting() {", "const ADDRESS_SETTINGS = {", "function savedAddress(purpose) {", "function pageComfyOrigin() {", "function comfyuiUrlForAgent() {"].map(shipped).join("\n")}
    return { url: comfyuiUrlForAgent, waits: () => confirmedAddresses.waiting("comfyui", savedAddress("comfyui")) };`)(...Object.values(env));
  assert.deepEqual([url(), waits()], [page, true]);
  confirmedAddresses.confirm("comfyui", saved);
  assert.deepEqual([url(), waits()], [saved, false]);
  for (const [value, used] of [["", page], [`${page}/`, page], ["http://127.0.0.1:8189", "http://127.0.0.1:8189"], [["https://other.example"], page]]) {
    saved = value;
    assert.deepEqual([url(), waits()], [used, false], String(value));
  }
});

test("set_config leaves out a base URL until it is confirmed, and sends the rest", () => {
  const confirmedAddresses = browser().answers();
  const settings = { pref: "a, b", api: "openai", ollama: "https://ollama.example/v1", custom: "https://custom.example/v1", model: "m", ctx: "auto", cctx: "32768" };
  const sent = [];
  const env = {
    client: { isConnected: () => true, sendFrame: (frame) => sent.push(frame) },
    confirmedAddresses,
    getSetting: (id) => settings[id],
    savedAddress: (purpose) => settings[purpose],
    SETTING_CUSTOM_NUM_CTX: "cctx", SETTING_PREFERRED_MODELS: "pref", SETTING_OLLAMA_API: "api",
    SETTING_OLLAMA_BASE_URL: "ollama", SETTING_OLLAMA_NUM_CTX: "ctx", SETTING_CUSTOM_BASE_URL: "custom", SETTING_MODEL: { custom: "model" },
  };
  const send = new Function(...Object.keys(env), `${shipped("function sendAgentModelConfig(")}; return sendAgentModelConfig;`)(...Object.values(env));
  const last = (force) => { send(force); return sent.at(-1); };

  for (const force of [false, true]) {
    const frame = last(force);
    assert.deepEqual(frame.preferred_models, ["a", "b"]);
    assert.equal("api" in frame.ollama, false, "it belongs to the address");
    assert.equal("base_url" in frame.ollama, false);
    assert.deepEqual(frame.custom, { model: "m", num_ctx: "32768" });
  }
  confirmedAddresses.confirm("custom", settings.custom);
  assert.equal(last(false).custom.base_url, settings.custom);
  assert.equal(last(false).custom.address_confirmed, true);
  assert.equal("address_confirmed" in last(false).ollama, false, "only beside the address it is about");
  assert.equal("base_url" in last(false).ollama, false);
  confirmedAddresses.confirm("ollama", settings.ollama);
  assert.equal(last(false).ollama.base_url, settings.ollama);
  assert.equal(last(false).ollama.api, "openai");
  assert.equal(last(false).ollama.address_confirmed, true);

  Object.assign(settings, { ollama: "http://127.0.0.1:1234/v1", custom: "" });
  const cleared = last(true);
  assert.equal(cleared.ollama.base_url, settings.ollama, "on this computer");
  assert.equal(cleared.custom.base_url, "", "an emptied setting still clears the agent's");
  assert.equal(JSON.stringify(cleared).includes("address_confirmed"), false, "neither was asked about");
});
