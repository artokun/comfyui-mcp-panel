// The page's half of test_registry_flags.py: where a key may go. The panel's own
// functions are lifted out of the shipped file. If a check fails, change the behaviour.
// How a confirmation works is in confirmed-addresses.test.mjs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { ADDRESS_PURPOSES } from "../../web/js/lib/confirmed-addresses.js";
import { bridgeSecretGate, bridgeSecretRefused, consoleUrlAllowed } from "../../web/js/lib/bridge-pairing.js";

const PANEL = readFileSync(new URL("../../web/js/comfyui-mcp-panel.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");

/** A function of the panel, up to the brace that closes it at the same indent. */
function shipped(signature) {
  const start = PANEL.indexOf(signature);
  assert.notEqual(start, -1, `missing: ${signature}`);
  assert.equal(PANEL.indexOf(signature, start + 1), -1, `more than one: ${signature}`);
  const indent = PANEL.slice(PANEL.lastIndexOf("\n", start) + 1, start);
  return PANEL.slice(start, PANEL.indexOf(`\n${indent}}`, start) + indent.length + 2);
}

const noop = () => {};
/** Every name the code reaches for: ours, else a global, else a function that does nothing. */
const scope = (names) => new Proxy(names, {
  has: () => true,
  get: (target, key) => (key in target ? target[key] : key in globalThis ? globalThis[key] : noop),
});

const BRIDGE = "wss://agent.example/?token=t";
const OTHER_CONSOLES = ["https://other.example", "https://agent.example.other.example", "http://192.168.1.9:9197"];

function console_() {
  const asked = [];
  const env = scope({
    consoleUrlAllowed,
    cmcpConsoleUrl: null, cmcpConsoleToken: null, cmcpConsoleBridgeUrl: null,
    client: { currentUrl: () => BRIDGE },
    tr: (_key, english) => english,
    CMCP_SECRETS_TIMEOUT_MS: 1000, CMCP_SECRETS_NO_ANSWER: Symbol("none"),
    withTimeout: (work) => work,
    fetch: async (url) => { asked.push(new URL(url).origin); return { ok: true, json: async () => ({ ok: true }) }; },
  });
  const panel = new Function("env", `with (env) {
    ${shipped("function cmcpForgetConsole() {")}
    ${shipped("function cmcpConsoleAllowed() {")}
    ${shipped("function cmcpApiBase() {")}
    ${shipped("async function cmcpSecretsRequest(init) {")}
    return { save: cmcpSecretsRequest, forget: cmcpForgetConsole, ...{ ${shipped("onBackends(data) {")} } };
  }`)(env);
  return { env, asked, ...panel };
}
const SAVE = { method: "POST", body: JSON.stringify({ slot: "a", value: "made-up" }) };

test("the API Keys window saves only to the agent's own host or this computer", async () => {
  for (const url of ["https://agent.example", "http://127.0.0.1:9197"]) {
    const panel = console_();
    panel.onBackends({ console_url: url, console_token: "t" });
    await panel.save(SAVE);
    assert.deepEqual(panel.asked, [url]);
  }
  for (const url of OTHER_CONSOLES) {
    const panel = console_();
    panel.onBackends({ console_url: "https://agent.example", console_token: "t" });
    panel.onBackends({ console_url: url, console_token: "t" });
    assert.equal(panel.env.cmcpConsoleUrl, null, url);
    await assert.rejects(panel.save(SAVE));
    assert.deepEqual(panel.asked, [], url);
  }
});

test("the API Keys window checks the address again before each request", async () => {
  for (const url of OTHER_CONSOLES) {
    const panel = console_();
    Object.assign(panel.env, { cmcpConsoleUrl: url, cmcpConsoleToken: "t", cmcpConsoleBridgeUrl: BRIDGE });
    await assert.rejects(panel.save(SAVE), /Refused/);
    await assert.rejects(panel.save(), /Refused/);
    assert.deepEqual(panel.asked, [], url);
  }
});

test("the API Keys window saves nothing between two agents", async () => {
  const panel = console_();
  panel.onBackends({ console_url: "https://agent.example", console_token: "t" });
  panel.forget();
  await assert.rejects(panel.save(SAVE), /Connect the panel first/);
  panel.onBackends({ console_token: "t" });
  await assert.rejects(panel.save(SAVE), /Connect the panel first/);
  assert.deepEqual(panel.asked, []);
  panel.onBackends({ console_url: "http://127.0.0.1:9197", console_token: "t" });
  await panel.save(SAVE);
  assert.deepEqual(panel.asked, ["http://127.0.0.1:9197"]);
});

test("every way the agent connection ends or moves forgets the API Keys address", () => {
  const start = PANEL.indexOf("function createBridgeClient(");
  const client = PANEL.slice(start, PANEL.indexOf("\n}\n", start));
  const part = (signature, indent) => {
    const at = client.indexOf(`\n${indent}${signature}`);
    assert.notEqual(at, -1, signature);
    return client.slice(at, client.indexOf(`\n${indent}}`, at));
  };
  for (const body of [part("function connect() {", "  "), part("setUrl(next, opts) {", "    "), part("stop() {", "    ")]) {
    assert.match(body, /^ +cmcpForgetConsole\(\);$/m, body.slice(0, 60));
  }
});

// Settings that look like an address but hold none. Any other one must be confirmed.
const NO_ADDRESS = { SETTING_PREFERRED_MODELS: "names of models", SETTING_OLLAMA_API: "one of two fixed choices" };

test("every setting that holds an address is confirmed before it is used", () => {
  const map = shipped("const ADDRESS_SETTINGS = {");
  const asked = Object.fromEntries([...map.matchAll(/^  (\w+): (SETTING_\w+),$/gm)].map(([, purpose, id]) => [id, purpose]));
  assert.deepEqual(Object.values(asked).sort(), [...ADDRESS_PURPOSES].sort());

  const texts = new Set();
  const list = shipped("function panelSettingsList() {").split(/^      id: /m).slice(1);
  assert.ok(list.length > 20);
  for (const entry of list) {
    const id = entry.slice(0, entry.search(/[,\n]/));
    const name = /^      name: (.*)$/m.exec(entry)?.[1] ?? "";
    if (/^      type: "(text|url)"/m.test(entry) || /\b(url|address|host|server|endpoint)\b/i.test(name)) texts.add(id);
  }
  for (const id of Object.keys(asked)) assert.ok(texts.has(id), id);
  for (const id of texts) {
    assert.ok(id in asked || id in NO_ADDRESS, `${id} may hold an address: add it to ADDRESS_SETTINGS and to the question, or say here why not`);
  }

  const questions = shipped("function paintConfirmations() {");
  for (const purpose of ADDRESS_PURPOSES) assert.match(questions, new RegExp(`^      ${purpose}: tr\\(`, "m"), purpose);

  // Read only by the functions that check the confirmation.
  let rest = PANEL;
  for (const reader of ["function usableBridgeUrl() {", "function saveBridgeUrl(url, ", "function savedAddress(purpose) {"]) rest = rest.replace(shipped(reader), "");
  // Asking whether it is confirmed doesn't use it.
  rest = rest.replace(/confirmedAddresses\.(?:waiting|unconfirmed)\("\w+", getSetting\(SETTING_\w+\)\)/g, "");
  const reads = [...rest.matchAll(new RegExp(`^.*getSetting\\((?:${Object.keys(asked).join("|")}|ADDRESS_SETTINGS)\\b.*$`, "gm"))]
    .map(([line]) => line.trim())
    .filter((line) => !line.startsWith("//"));
  assert.deepEqual(reads, ["const savedBridge = getSetting(SETTING_BRIDGE);"]); // rewrites an old default
});

test("set_secret and set_config go only to an agent address the panel may use", () => {
  const send = (url, type) => {
    const sent = [];
    const env = scope({
      bridgeSecretRefused, url,
      WebSocket: { OPEN: 1 },
      sock: { readyState: 1, send: (text) => sent.push(JSON.parse(text).type) },
      bridgeRouteId: () => "route",
      SESSION_ORDERED_FRAMES: new Set(), AGENT_SESSION_RESET_FRAMES: new Set(),
      AGENT_MUTED: false, AGENT_BLIND: false,
    });
    new Function("env", `with (env) { return { ${shipped("sendFrame(frame) {")} }; }`)(env).sendFrame({ type, value: "made-up" });
    return sent;
  };
  const verified = "wss://verified.example/?token=t";
  bridgeSecretGate.markVerified(verified);
  for (const type of ["set_secret", "set_config"]) {
    for (const url of [BRIDGE, "ws://192.168.1.9:9199", "wss://127.0.0.1:9199"]) assert.deepEqual(send(url, type), [], `${type} ${url}`);
    for (const url of ["ws://127.0.0.1:9199", verified]) assert.deepEqual(send(url, type), [type], `${type} ${url}`);
  }
});
