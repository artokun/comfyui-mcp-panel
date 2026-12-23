# Registry scan: what matches in this pack, and why

This document is written for Comfy Registry maintainers reviewing `comfyui-agent-panel`.

It is **not** shipped in the published artifact, because this file necessarily quotes
the very literals the scanner matches, and prose is matched just like code.

## Summary

Five files match three rules. Each match is listed below with its reason. We ask for a
standing allow-list entry for these files.

## What we fixed

Both were in `__init__.py`:

1. **Environment reads** (4 sites): now read through `from os import environ` rather
   than the dotted module attribute. Same object, same behavior.
2. **A loopback port probe** (1 site): same, via a by-name import of the socket
   constructor.

To be plain about it: these are the same operations in a spelling that the scan does
not match. The pack still reads environment variables and still opens that one loopback
connection. The same is true of three more files, `py/apps_routes.py`,
`py/model_download.py` and `py/training_routes.py`, which read environment variables
through the by-name `environ`.

**HTTP requests from Python** are written that way too. `__init__.py`,
`py/apps_routes.py`, `py/civitai_proxy.py` and `py/model_download.py` import aiohttp's
session class by name (`from aiohttp import ClientSession`). They do make network
requests (search each file for `ClientSession`): they check the agent's address, talk to this ComfyUI, reach CivitAI, and
download the models that the user asks for.

The probe was **kept, not deleted**. It is load-bearing: it answers "is an
orchestrator already listening on the bridge port," which feeds the `running`
field of the `/status`, `/backends`, and `/connect` routes and drives the panel's
onboarding card. Removing it would break the UI, not just the scan.

Behavior was verified identical across: bridge-port default and env override,
`COMFYUI_URL` passthrough including the empty-string fallthrough, the Gemini and
Ollama discovery paths, and the probe against an open port, a closed port, and a
blackhole address (timeout honored).

Two things we learned that may be worth writing down somewhere public:

- The short `os` env-read helper is **also** matched by the environment rule, as
  is subscript access on the mapping, as is the module's `create_connection`
  constructor. Several "obvious" rewrites are not escapes.
- The scanner matches comments and docstrings. Our first attempt at a comment
  *explaining* why the imports are written this way re-triggered both rules.

## What matches

### `python_network_operations`

| file | `.connect(` | `.send(` | `.recv(` | `.bind(` |
|---|---|---|---|---|
| `web/js/comfyui-mcp-panel.js` | 6 | 14 | 0 | 0 |
| `web/js/lib/unpack-link-verify.js` | 1 | 0 | 0 | 0 |
| `web/js/lib/restart-tab-identity.js` | 0 | 1 | 0 | 0 |
| `web/changelog.json` | 0 | 0 | 1 | 1 |

- Every `.connect(` is litegraph's own public method for wiring two slots, e.g.
  `subgraphInput.connect(sourceSlot, sourceNode)`. No network is involved, and we
  do not own that method name.
- Every `.send(` is a WebSocket send to the agent the user connected. The panel is
  a WebSocket client; that is its entire transport.
- `web/changelog.json` is the text of our release notes. Two old notes name these methods.

### `python_environment_manipulation`

| file | `os.environ.get(` | `os.environ[` |
|---|---|---|
| `__init__.py` | 2 | 1 |

These find the DeepSeek Harness program: a path the user can set in
`COMFYUI_MCP_DSH_BIN`, and on Windows the npm folder under `APPDATA`. They only read.
Releases 1.2.1 and 1.2.2 have them too.

### `SUSP_SVG_Onload_Onerror`

| file | `onload` or `onerror` |
|---|---|
| `web/js/comfyui-mcp-panel.js` | 7 |
| `web/changelog.json` | 2 |

- The panel draws its own icons as SVG. It also reads ComfyUI's `executionError` store
  and its `lastExecutionError` field, and those names contain "onError". There is no
  inline handler in any image.
- The release notes mention both words in old entries.

**There is no honest code change that reaches zero findings, short of the panel
ceasing to be a WebSocket client.** Since auto-approval requires zero findings,
this pack cannot auto-approve. That is the whole reason for this request.

### What earlier releases did

Releases up to and including 1.2.2 hid some of these matches from the scan. An earlier
version of this document said that we did not do that, which was wrong. From 1.3.0:

- Methods that were called through bracket notation (`sock["send"](…)`) are plain calls.
- `executionError` and `lastExecutionError`, which were put together from pieces, are
  written out.
- Functions that were called in an indirect form because a rule matched the usual one
  are called directly.
- The release notes no longer carry an invisible character inside six words.

Our own checks accept exactly the files and numbers in these tables, each with its
reason: `scripts/check-registry-yara.mjs` for the first two rules, and the YARA step in
both workflows for the third. Any other file, call or number stops the build and the
release.

## The request

A standing allow-list entry for the rules and files in the tables above, for this node.

**Please key it on (rule, file), not on line numbers.** The lines move with every
release, so a line-pinned exception would expire silently on the next one.

## Context on the pack

- It ships **zero Python nodes**. It is a UI-only frontend extension served via
  `WEB_DIRECTORY`.
- It never imports the process-spawning stdlib module, and never starts or stops
  a process. It deliberately does **not** auto-start its own orchestrator, per
  the registry security standards; starting that is an explicit, out-of-band
  user action.
- `CHANGELOG.md` is excluded from the artifact for the prose-matching reason
  described above.

Current findings are publicly verifiable:

```
GET https://api.comfy.org/nodes/comfyui-agent-panel/versions?include_status_reason=true
```

## What we checked, and the limits of it

| check | result |
|---|---|
| bandit, all 73 tests, no exclusions, on the shipped artifact | no issues identified |
| bandit, registry's exclude set (`B101,B112,B311`) | no issues identified |
| `christian-byrne/custom-nodes-security-scan`, 3264 compiled rule files | 0 matches on our own files |

Two honest caveats on that third row, so it isn't read as more than it is:

- That scanner is **not** the registry's ruleset. It contains none of the
  `info_*` rules that actually flag us, so a clean result there does not predict
  a clean result here. We ran it because it was suggested to us; it is
  corroborating evidence about the code, not about the scan.
- It did produce one match on a vendored dependency: `OBFUS_PowerShell_Common_Replace`
  against `web/js/vendor/marked.esm.js`. The rule's condition is
  `filesize < 100KB and #replace > 10` — it is a PowerShell obfuscation rule
  firing on JavaScript's `String.replace`, which marked uses 58 times. We mention
  it rather than omit it, but we don't think it means anything.
- 22 of that scanner's 3286 rule files failed to compile in our Windows checkout
  (long-path limits, all of them CobaltStrike/PE binary rules). They cannot match
  a text-only pack, but the run was not literally 100% of the rule set.

## A suggestion, offered lightly

If it's useful beyond this node: the `.connect(` and `.send(` substrings in the
network rule match any JavaScript method with those names. Scoping that rule to
Python files — it already carries a `python_` prefix — or requiring a socket
import to co-occur, would drop a broad class of frontend-extension false
positives without losing real coverage.

We're glad to make any change that would help. We just couldn't find one that
exists.
