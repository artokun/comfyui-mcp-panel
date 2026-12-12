/**
 * Pure helpers for reconciling the ComfyUI frontend's LOAD-TIME snapshots against
 * the live graph — extracted from comfyui-mcp-panel.js so they can be unit-tested
 * without a browser. No DOM / no ComfyUI globals: every input is passed in.
 *
 * Two stale-state classes are handled:
 *   1. Missing-asset candidates (`missingModel`/`missingMedia` Pinia stores) are
 *      populated ONCE at workflow load and never re-evaluated, so a file the user
 *      or agent has since fixed (set_widget) or that has since appeared on disk
 *      (download + restart) keeps getting reported missing. (#196/#223/#203/#185/#181)
 *   2. Widgets deserialized as positional `UNKNOWN`/`UNKNOWN_n` placeholders when
 *      the class def wasn't matched at load, even though the live def names them. (#199)
 */

import { authoritativeComboValues, parseAnnotatedFilepath } from "./input-asset.js";
import { isFrontendVirtualNode } from "./frontend-virtual-nodes.js";

// mcp#1940 — `authoritativeComboValues` moved to the LEAF module input-asset.js so
// `serverDeclaresEmptyComboOptions` (which lives there) can share the one canonical
// reader without this file and that one importing each other. Re-exported here because
// this is where it was published and callers import it from this path.
export { authoritativeComboValues };

const UNKNOWN_WIDGET_RE = /^UNKNOWN(_\d+)?$/;

// A canonical RFC-4122-shaped UUID, as ComfyUI mints for subgraph ids. The strict
// NodeLocatorId parse validates the first segment against this so a malformed or
// non-UUID first segment falls through to fail-open (keep reporting the miss),
// matching the frontend's own parseNodeLocatorId.
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * Look a node up by a single id segment. ComfyUI supports arbitrary STRING node
 * ids (UUID-like), so we must NOT coerce to Number blindly (that would turn a
 * UUID into NaN and never match). Try the raw segment first; only fall back to a
 * numeric lookup for an all-digits segment, since some LiteGraph builds key
 * `_nodes_by_id` by number.
 */
function getNodeBySegment(graph, seg) {
  if (!graph?.getNodeById) return null;
  let node = graph.getNodeById(seg) ?? null;
  if (!node && /^\d+$/.test(seg)) node = graph.getNodeById(Number(seg)) ?? null;
  return node;
}

/**
 * Find a subgraph by its UUID anywhere in the graph hierarchy — mirrors the
 * ComfyUI frontend's own `findSubgraphByUuid`. Prefers the root graph's O(1)
 * `subgraphs` registry (a `uuid → Subgraph` Map on real LiteGraph builds), and
 * falls back to a recursive walk matching each nested `subgraph.id`. Returns the
 * subgraph or null.
 */
export function findSubgraphByUuid(graph, uuid, _seen = new WeakSet()) {
  if (!graph || uuid == null || _seen.has(graph)) return null;
  _seen.add(graph);
  const reg = graph.subgraphs;
  if (reg && typeof reg.get === "function") {
    const hit = reg.get(uuid);
    if (hit) return hit;
  }
  for (const node of graph._nodes ?? graph.nodes ?? []) {
    const sub = node?.subgraph;
    if (!sub || _seen.has(sub)) continue;
    if (String(sub.id) === String(uuid)) return sub;
    const found = findSubgraphByUuid(sub, uuid, _seen);
    if (found) return found;
  }
  return null;
}

/**
 * Resolve a store candidate's node id — a ComfyUI **NodeLocatorId** — against the
 * ROOT graph. Two real shapes exist (see @/types/nodeIdentification):
 *   - a plain local id ("42" / a UUID-like string) → a node in the root graph;
 *   - "<subgraphUuid>:<localNodeId>" → a node inside a subgraph, where the FIRST
 *     segment is that subgraph's globally-unique UUID (registered on the root
 *     graph), NOT a host node id.
 *
 * The prior implementation walked one hop per ':' segment treating each segment
 * as a node id (`rootGraph.getNodeById(uuid)`), which never resolves a real
 * subgraph locator — so the missing-asset live cross-check failed OPEN and kept
 * reporting a subgraph asset as missing long after a widget/checkpoint/LoadImage
 * fix (#235 #247 #257 #352 #364). We now resolve the subgraph by UUID and read
 * the local node inside it. A purely-NUMERIC multi-segment id (legacy group-node
 * execution id, e.g. "6051:1913") keeps the old node-hop path for compatibility.
 *
 * Parsing is STRICT to preserve fail-open safety: a NodeLocatorId is EXACTLY two
 * segments (`<subgraphUUID>:<localNodeId>`) with a well-formed UUID first. Any
 * other subgraph-ish shape (3+ segments, an empty segment, a malformed UUID) is
 * unrecognized and returns null rather than guessing a node from first/last
 * segments — guessing could resolve the wrong node and SUPPRESS a genuine miss.
 * Returns the node or null (null → cross-check fails open, i.e. keeps reporting).
 */
export function findNodeByScopedId(rootGraph, scopedId) {
  const raw = String(scopedId ?? "");
  if (!raw) return null;
  // NOTE: split WITHOUT dropping empty segments, so "<uuid>::6077" (empty middle)
  // stays 3 parts and is rejected below rather than collapsing to a false 2-part.
  const parts = raw.split(":");
  if (parts.length === 1) return getNodeBySegment(rootGraph, parts[0]);

  const first = parts[0];
  // An all-digits first segment is a legacy group-node execution id; keep the
  // per-segment node-hop behaviour (any depth). Empty segments never match.
  if (/^\d+$/.test(first)) {
    let graph = rootGraph;
    for (let i = 0; i < parts.length; i++) {
      const node = getNodeBySegment(graph, parts[i]);
      if (!node) return null;
      if (i === parts.length - 1) return node;
      graph = node.subgraph ?? null;
      if (!graph) return null;
    }
    return null;
  }

  // A real NodeLocatorId is EXACTLY "<subgraphUUID>:<localNodeId>" — two
  // segments, a well-formed UUID first, a non-empty local id. Anything else
  // (extra segments, empty middle/local id, malformed UUID) is unrecognized:
  // return null so the cross-check fails OPEN and keeps reporting the miss.
  if (parts.length !== 2 || !UUID_RE.test(first) || parts[1] === "") return null;
  const sub = findSubgraphByUuid(rootGraph, first);
  if (!sub) return null;
  return getNodeBySegment(sub, parts[1]);
}

/**
 * Resolve a store locator only when its node is part of the graph currently
 * being reported. A nested node id is local to its subgraph, so attaching a
 * `<subgraphUuid>:<localId>` reason directly by string leaves the visible node
 * looking source-free and can incorrectly classify its red outline as stale.
 *
 * Identity (rather than just a matching local id) matters here: different
 * subgraphs may both contain node `7`. Returning null for a node outside the
 * visible graph deliberately leaves the caller's original locator untouched,
 * avoiding a false attribution in the wrong scope.
 */
export function findVisibleNodeByScopedId(rootGraph, visibleNodes, scopedId) {
  const node = findNodeByScopedId(rootGraph, scopedId);
  return node && Array.isArray(visibleNodes) && visibleNodes.includes(node) ? node : null;
}

/**
 * True when `scopedId` is a RECOGNIZED locator shape — exactly the shapes
 * `findNodeByScopedId` knows how to resolve:
 *   - a single non-empty segment (plain local id / UUID-like);
 *   - an all-numeric first segment with 2+ segments (legacy group-node exec id);
 *   - EXACTLY "<subgraphUUID>:<localNodeId>" (well-formed UUID first, non-empty
 *     local id).
 * Any other shape (extra segments, empty segment, malformed UUID) is UNrecognized.
 *
 * This lets callers distinguish "the locator is understood but the node is not in
 * the active graph" (⇒ the candidate belongs to another workflow tab / was
 * removed ⇒ safe to drop for the active workflow — #316) from "the locator itself
 * is ambiguous" (⇒ must fail OPEN and keep reporting). Kept in lockstep with
 * `findNodeByScopedId`'s parse so the two never disagree.
 */
export function locatorIsRecognized(scopedId) {
  const raw = String(scopedId ?? "");
  if (!raw) return false;
  const parts = raw.split(":");
  if (parts.length === 1) return true;
  const first = parts[0];
  if (/^\d+$/.test(first)) return parts.every((p) => p !== "");
  return parts.length === 2 && UUID_RE.test(first) && parts[1] !== "";
}

function widgetsHoldFile(node, file) {
  return Array.isArray(node?.widgets) && node.widgets.some((w) => w?.value === file);
}

/** True when `node` is reachable from `graph`, including nested subgraphs. */
function graphContainsNode(graph, node, _seen = new WeakSet()) {
  if (!graph || !node || _seen.has(graph)) return false;
  _seen.add(graph);
  for (const n of graph._nodes ?? graph.nodes ?? []) {
    if (n === node) return true;
    if (n?.subgraph && graphContainsNode(n.subgraph, node, _seen)) return true;
  }
  return false;
}

/**
 * Keep a candidate only if some widget on the node STILL literally holds that
 * filename. Fails OPEN (returns true / "still referenced") on any unexpected
 * shape, so the worst case is over-reporting and a real miss is never swallowed.
 *
 * Promoted native-subgraph rails are AUTHORITATIVE (#366/#1181): the inner
 * widget may hold an on-disk fallback (or empty) while the HOST still names
 * the missing file. The load-time store blames the inner locator, and treating
 * "inner no longer holds the filename" as a user fix is how panel_get_errors
 * reported clean while the turn-start scan still named four MiniMaxH3 paths
 * promoted through host 1512 (#984 recurrence). A host/inner counterpart that
 * still holds the file keeps the candidate.
 */
export function assetCandidateStillReferenced(rootGraph, nodeId, file) {
  try {
    if (nodeId == null || !file) return true;
    const node = findNodeByScopedId(rootGraph, nodeId);
    if (!node) return true;
    if (widgetsHoldFile(node, file)) return true;
    for (const g of collectAllGraphs(rootGraph)) {
      for (const n of g._nodes ?? []) {
        if (n === node || !widgetsHoldFile(n, file)) continue;
        if (n.subgraph && graphContainsNode(n.subgraph, node)) return true;
        if (node.subgraph && graphContainsNode(node.subgraph, n)) return true;
      }
    }
    if (Array.isArray(node.widgets) && node.widgets.length) return false;
    return true;
  } catch {
    return true;
  }
}

/**
 * True when the candidate's filename IS an accepted value on the live node widget
 * combo — i.e. the server already knows the file and the store entry is stale.
 * Fails CLOSED (returns false / "keep it") on any unexpected shape, so a genuinely
 * missing model is never silently swallowed.
 *
 * The store's `widgetName` can blame the WRONG widget: a save corrupted by a
 * node-signature change (widget-shift) records the filename under an unrelated
 * widget like `control_after_generate`, whose combo can never contain a filename.
 * After the agent/user repairs the node, the file lives in a DIFFERENT widget
 * (e.g. `upscale_model_name`) — the same widget that keeps the candidate alive
 * via assetCandidateStillReferenced's node-wide scan. So once the named-widget
 * check fails, every widget whose CURRENT value literally holds the file is
 * consulted too: kept by a node-WIDE check must mean clearable by a node-wide
 * check, or a fully-fixed node reports a phantom missing model until reload
 * (#569). The widened clear path stays fail-closed — it reads only combos the
 * caller has gated as TRUSTED (fresh /object_info), and a genuinely-absent file
 * is never offered by a fresh combo, so no genuine miss can be suppressed.
 *
 * Annotated values (`file.png [input]`/`[output]`/`[temp]`, #743) are classified
 * with parseAnnotatedFilepath BEFORE any combo probing: an `[output]`/`[temp]`
 * value resolves against a root the input combo NEVER enumerates, so the combo
 * has no verdict on it at all — it fails CLOSED here and is left to the #743
 * /view server probe. Only an UNANNOTATED value (exact raw membership) or an
 * `[input]`-annotated one (its stripped bare name) may be combo-cleared: both
 * resolve against the very input root the combo enumerates.
 */
export function assetCandidateResolvesLive(rootGraph, nodeId, file, widgetName) {
  try {
    if (nodeId == null || !file) return false;
    const node = findNodeByScopedId(rootGraph, nodeId);
    if (!node || !Array.isArray(node.widgets)) return false;
    // Annotation classification comes FIRST (codex P1): a value that parses as
    // [output]/[temp]-annotated resolves as its STRIPPED name in the output/temp
    // root via folder_paths.annotated_filepath. A combo entry that literally
    // ends with "[output]"/"[temp]" is just a weird input-root filename — even
    // an EXACT-looking hit proves nothing about the annotated value, so it must
    // never clear the candidate. Those stay flagged for the #743 /view probe.
    const parsed = parseAnnotatedFilepath(file);
    if (parsed.annotated && parsed.type !== "input") return false;
    // EXACT membership only. A subfolder-registered model (Impact Subpack's
    // `segm/yolov8m-seg.pt`, #407) is listed by /object_info with the SAME separator
    // the widget value carries, so an exact match resolves it once the combo is
    // trusted (the get_errors authoritative refresh) — no separator normalization,
    // which on POSIX could equate a literal-backslash filename with a distinct
    // forward-slash one and SUPPRESS a genuine miss. For an unannotated value
    // parsed.name === file (the raw exact match); for an [input]-annotated one
    // the stripped bare name is adjudicable because it resolves against the very
    // input root the combo enumerates — and the RAW annotated string is NOT
    // checked: a literal `foo.png [input]` combo entry is a weird filename, not
    // proof that `foo.png` exists.
    const comboHasFile = (w) => {
      if (!w) return false;
      const raw = w.options?.values;
      const list = typeof raw === "function" ? raw(w, node) : raw;
      return Array.isArray(list) && list.includes(parsed.name);
    };
    const named = widgetName
      ? node.widgets.find((x) => x?.name === widgetName)
      : node.widgets.find((x) => Array.isArray(x?.options?.values));
    if (comboHasFile(named)) return true;
    // Widget-shift repair (#569): the blamed widget's own combo can never hold
    // the file, so also consult the widgets whose CURRENT value literally carries
    // it — exactly the widgets assetCandidateStillReferenced's node-wide scan
    // keeps this candidate alive for. A widget still referencing a genuinely
    // missing file is NOT offered by its fresh combo, so it still flags.
    for (const w of node.widgets) {
      if (w === named) continue;
      if (w?.value === file && comboHasFile(w)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * True when a LiteGraph `has_errors` red flag on `nodeId` is NO LONGER justified —
 * neither the live missing-asset collector nor the last validation map still blames
 * that node — so the stale red outline may be cleared (#418). After panel_set_widget
 * repoints a widget from a missing asset to a valid one, `assetCandidateStillReferenced`
 * already drops the missing candidate, but LiteGraph's boolean `has_errors` is sticky
 * and keeps painting the node red with an empty `reasons: []`. Callers clear the flag
 * only when this returns true.
 *
 * `missingItems` is the flat list of `{ node_id }` from collectMissingAssets (models +
 * media). Validation errors come from `nodeErrorsMaps` — an ARRAY of independent
 * `{ [id]: { errors: [...] } }` maps (e.g. `app.lastNodeErrors` AND the execution-error
 * Pinia store, which can each blame a node the other does not). They are checked with
 * OR semantics — a live error in ANY map keeps the flag — deliberately NOT shallow-
 * merged: a merge would let one map's EMPTY `{id:{errors:[]}}` overwrite another map's
 * live entry and wrongly clear a genuine error (codex round-2 P0). `nodeErrorsMap`
 * (singular) is still accepted for one-map callers/tests. `resolvesToNode(scopedId)` is
 * an optional predicate that returns true when a candidate's (possibly SCOPED/nested)
 * node id resolves to the SAME live node whose flag is being tested — needed because a
 * nested candidate id never string-equals the inner node's local id. Fails toward KEEPING
 * the flag (returns false) on any doubt, so a genuinely-errored node is never de-flagged.
 */
export function nodeRedFlagIsStale(
  nodeId,
  { missingItems = [], nodeErrorsMap = null, nodeErrorsMaps = null, resolvesToNode = null } = {},
) {
  try {
    if (nodeId == null) return false;
    const id = String(nodeId);
    const stillMissing = (Array.isArray(missingItems) ? missingItems : []).some((it) => {
      if (it?.node_id == null) return false;
      // Direct id match is enough for a root node; a NESTED candidate is keyed by a
      // SCOPED locator ("6105:6077" / "<subgraphUUID>:6077") that never string-equals
      // the inner node's own local id, so `resolvesToNode` (which resolves the locator
      // and compares object identity) must catch it — otherwise a still-missing nested
      // asset would slip past and wrongly clear the flag (codex round-3 P0).
      if (String(it.node_id) === id) return true;
      return typeof resolvesToNode === "function" ? resolvesToNode(it.node_id) === true : false;
    });
    if (stillMissing) return false;
    const maps = Array.isArray(nodeErrorsMaps)
      ? nodeErrorsMaps
      : nodeErrorsMap
        ? [nodeErrorsMap]
        : [];
    const stillInvalid = maps.some((mp) => {
      const errs = mp?.[id]?.errors;
      return Array.isArray(errs) && errs.length > 0;
    });
    return !stillInvalid;
  } catch {
    return false;
  }
}

/**
 * Conservatively union independent frontend validation maps. ComfyUI can clear
 * `app.lastNodeErrors` while the execution-error store still holds the live
 * rejection, so choosing the app map with `??` can falsely report a clean
 * graph. Entries for the same node retain errors from both sources; malformed
 * entries are preserved rather than used as evidence that no error exists.
 */
export function combineNodeErrorMaps(nodeErrorsMaps) {
  const combined = {};
  const maps = Array.isArray(nodeErrorsMaps) ? nodeErrorsMaps : [];
  for (const map of maps) {
    if (!map || typeof map !== "object" || Array.isArray(map)) continue;
    for (const [id, entry] of Object.entries(map)) {
      if (!Object.hasOwn(combined, id)) {
        combined[id] = entry;
        continue;
      }
      const previous = combined[id];
      if (previous === entry) continue;
      const previousObject = previous && typeof previous === "object" && !Array.isArray(previous);
      const entryObject = entry && typeof entry === "object" && !Array.isArray(entry);
      if (!previousObject || !entryObject) {
        // An unexpected entry shape cannot prove the earlier source is clear.
        // Keep the first one; the map remains non-empty and thus conservative.
        continue;
      }
      const previousErrors = Array.isArray(previous.errors) ? previous.errors : [];
      const entryErrors = Array.isArray(entry.errors) ? entry.errors : [];
      const errors = [...previousErrors];
      for (const error of entryErrors) {
        if (!errors.includes(error)) errors.push(error);
      }
      combined[id] = {
        ...previous,
        ...entry,
        ...(Array.isArray(previous.errors) || Array.isArray(entry.errors) ? { errors } : {}),
      };
    }
  }
  return Object.keys(combined).length ? combined : null;
}

/** Read a link record out of a LiteGraph link store (Map in newer builds, object in older). */
function lookupLink(links, linkId) {
  if (links == null || linkId == null) return null;
  return typeof links.get === "function" ? links.get(linkId) ?? null : links[linkId] ?? null;
}

/**
 * True when this live node is one the prompt compiler would name as a link source.
 *
 * The frontend's serializer states the rule exactly (quoted in frontend-virtual-nodes.js):
 *
 *     if (e.isVirtualNode || e.mode === NEVER || e.mode === BYPASS) continue;
 *
 * so a Reroute, a Get/Set bus node, a subgraph container (also `isVirtualNode`), a MUTED
 * node or a BYPASSED one never appears in the prompt — the type the input actually
 * receives comes from further upstream, and this node's own output type is not evidence
 * about it. Positive proof only: an unresolvable node answers false, i.e. keep the error.
 */
function originIsNamedInPrompt(originNode) {
  if (!originNode || typeof originNode !== "object") return false;
  if (isFrontendVirtualNode(originNode)) return false;
  const mode = originNode.mode;
  // 2 = NEVER (mute), 4 = BYPASS. `undefined`/0 is an ordinary always-execute node.
  if (mode === 2 || mode === 4) return false;
  return true;
}

/**
 * True when the live graph proves a `return_type_mismatch` has been REPAIRED.
 *
 * ## Why this asks about types and not about the link the error names
 *
 * The obvious reading of `extra_info.linked_node` is "the error is about this link; if the
 * input is fed by something else now, the error is stale". Four review rounds killed that
 * reading, each for a different reason, and they share one cause: **`linked_node` is a
 * coordinate in the COMPILED prompt and the panel only has the RAW graph.** The compiler
 * flattens subgraphs, renames dynamic slots, and resolves through every virtual, muted and
 * bypassed node, so "the link changed" and "the graph was repaired" are simply different
 * questions. Worse, the final round showed the reading is not even sound when the link
 * genuinely did change: moving an input from output 0 to output 1 of the SAME node repairs
 * nothing when both outputs are `IMAGE`, yet the named link is now different.
 *
 * So the question this asks is the one that actually determines the verdict, and it is
 * entirely local: **does the input's own type now exactly equal the type of the output
 * feeding it?** If it does, ComfyUI cannot produce this mismatch from this graph — the
 * repair is proven, whatever route the link took to get there. If it does not, the error
 * is kept, and that covers every case the earlier reading got wrong for free:
 *
 *   - fed by a different node that still produces `IMAGE` — types still disagree → kept;
 *   - moved to another same-typed output of the same node → kept (the round-6 case);
 *   - fed through a reroute / bypass whose own output type is not the effective one →
 *     `originIsNamedInPrompt` refuses to read it → kept;
 *   - now unconnected → there is no source type to prove anything with → kept. (This also
 *     retires an earlier judgement call: a disconnected input used to be treated as a
 *     repair, which reported clean on a graph that may still be broken.)
 *
 * EXACT equality only. ComfyUI's own `validate_node_input` understands wildcards and
 * comma-separated unions, and re-implementing it here would be a second compiler to get
 * wrong; an identical string is the one case that needs no interpretation. A `*` on either
 * side, an unreadable type, or a missing slot all answer false — the error is kept.
 */
function nodeErrorMismatchRepaired(node, error) {
  // ONLY `return_type_mismatch`. Exactly two error types in execution.py carry a
  // `linked_node`, and they file it under DIFFERENT nodes:
  //
  //   return_type_mismatch          → `errors.append(error)` — recorded on the node being
  //                                   validated, so `input_name` IS an input of that node.
  //                                   This function's whole premise.
  //   exception_during_inner_validation
  //                                 → `validated[o_id] = (False, reasons, o_id)` — recorded
  //                                   on the UPSTREAM node, while `input_name` names an
  //                                   input of the DOWNSTREAM one. Read with the premise
  //                                   above it finds a same-named input on the wrong node.
  //
  // A whitelist rather than a blocklist, so an error type this panel has never seen — a
  // newer ComfyUI's, or a custom validator's — is never judged by semantics borrowed from
  // a different one.
  if (error?.type !== "return_type_mismatch") return false;
  const inputName = error?.extra_info?.input_name;
  if (typeof inputName !== "string" || !inputName) return false;

  const inputs = Array.isArray(node?.inputs) ? node.inputs : null;
  if (!inputs) return false;
  // A slot the live node does not have (renamed by a dynamic pack's position-based
  // re-slotting, #1873) leaves the error unjudgeable — never repaired by absence.
  const input = inputs.find((i) => i?.name === inputName);
  if (!input) return false;
  const inputType = readableSlotType(input);
  if (!inputType) return false;
  // The socket types read below are the FRONTEND's, from the node def this tab loaded.
  // A pack update plus a reconnect can move the server ahead of them, and then an
  // apparently-matching frontend type says nothing about what the server will accept
  // (codex gate round 7). The error itself carries the server's own word on it:
  // `extra_info.input_config` is execution.py's `info = (input_type, extra_info)`, so
  // element 0 is the input type the SERVER validated against. Requiring the live socket
  // to still agree with it turns "the frontend believes X" into "the frontend and the
  // server agreed on X at queue time", which is what the proof below needs.
  //
  // Absent or non-string (a combo input's `input_type` is the option LIST, not a name)
  // means there is nothing to corroborate against, so no proof is available — keep.
  const serverInputType = error.extra_info.input_config?.[0];
  if (typeof serverInputType !== "string" || serverInputType !== inputType) return false;
  if (input.link == null) return false; // nothing feeds it ⇒ no source type ⇒ no proof

  const links = node?.graph?.links;
  if (links == null) return false;
  const link = lookupLink(links, input.link);
  if (link == null) return false;
  const originId = link.origin_id ?? link[1];
  if (originId == null) return false;
  const originSlot = link.origin_slot ?? link[2];
  if (!Number.isInteger(originSlot)) return false;

  const source = node?.graph?.getNodeById?.(originId) ?? null;
  if (!originIsNamedInPrompt(source)) return false;
  const outputType = readableSlotType(source?.outputs?.[originSlot]);
  if (!outputType) return false;

  return outputType === inputType;
}

/**
 * #2192 (recurrence) — has a `value_not_in_list` rejection been repaired on the live node?
 *
 * execution.py files it on the node being validated, with `input_name`, the
 * `received_value` it rejected, and `input_config[0]` = the option LIST the server
 * validated against at queue time. Repaired means, on positive evidence only:
 *   - the named widget still exists on the live node and is not fed by a link;
 *   - its value is no longer the rejected one; and
 *   - its value IS in the server's own list from that rejection.
 * Every other shape keeps the error.
 */
function nodeErrorValueRepaired(node, error) {
  if (error?.type !== "value_not_in_list") return false;
  const info = error?.extra_info;
  const inputName = info?.input_name;
  if (typeof inputName !== "string" || !inputName) return false;
  const serverList = info?.input_config?.[0];
  if (!Array.isArray(serverList) || !serverList.length) return false;
  if (!Object.prototype.hasOwnProperty.call(info, "received_value")) return false;
  const widgets = Array.isArray(node?.widgets) ? node.widgets : null;
  if (!widgets) return false;
  const widget = widgets.find((w) => w?.name === inputName);
  if (!widget) return false;
  const input = Array.isArray(node?.inputs) ? node.inputs.find((i) => i?.name === inputName) : null;
  if (input && input.link != null) return false; // a linked value is not the widget's
  const live = widget.value;
  if (live == null || typeof live === "object") return false;
  if (live === info.received_value) return false;
  return serverList.some((option) => option === live);
}

/**
 * #2192 (recurrence) — nodes the panel itself removed, per graph object.
 *
 * `classifyContradictedNodeError` deliberately does not read "the id does not
 * resolve" as evidence (the graph is empty mid-load, or not readable). A removal
 * the panel performed IS evidence. It is recorded against the graph the node was
 * removed from, under its local id, with the class types it had. A later
 * unresolved error entry is dropped only when its locator maps to that same graph
 * and local id AND its `class_type` matches the removed node's. A node that
 * resolves again (undo) clears its record.
 */
const removedNodesByGraph = new WeakMap();

function classTypesOf(node) {
  return [node?.comfyClass, node?.type].filter((t) => typeof t === "string" && t);
}

export function noteNodeRemoved(graph, node) {
  if (!graph || (typeof graph !== "object" && typeof graph !== "function") || node?.id == null) return;
  const types = classTypesOf(node);
  if (!types.length) return;
  let removed = removedNodesByGraph.get(graph);
  if (!removed) {
    removed = new Map();
    removedNodesByGraph.set(graph, removed);
  }
  removed.set(String(node.id), types);
}

/** The graph object and local id a NodeLocatorId names, or null. Mirrors findNodeByScopedId. */
function locatorParent(rootGraph, scopedId) {
  const raw = String(scopedId ?? "");
  if (!raw) return null;
  const parts = raw.split(":");
  if (parts.length === 1) return { graph: rootGraph, localId: parts[0] };
  if (parts.some((p) => p === "")) return null;
  if (/^\d+$/.test(parts[0])) {
    let graph = rootGraph;
    for (let i = 0; i < parts.length - 1; i++) {
      const host = getNodeBySegment(graph, parts[i]);
      graph = host?.subgraph ?? null;
      if (!graph) return null;
    }
    return { graph, localId: parts[parts.length - 1] };
  }
  if (parts.length !== 2 || !UUID_RE.test(parts[0])) return null;
  const sub = findSubgraphByUuid(rootGraph, parts[0]);
  return sub ? { graph: sub, localId: parts[1] } : null;
}

function removalRecord(rootGraph, scopedId) {
  const parent = locatorParent(rootGraph, scopedId);
  if (!parent?.graph) return null;
  const removed = removedNodesByGraph.get(parent.graph);
  const types = removed?.get(String(parent.localId));
  return types ? { removed, localId: String(parent.localId), types } : null;
}

/** A slot's declared type, or "" when it is absent, non-string, or the `*` wildcard. */
function readableSlotType(slot) {
  const type = slot?.type;
  if (typeof type !== "string") return "";
  const trimmed = type.trim();
  return !trimmed || trimmed === "*" ? "" : trimmed;
}

/**
 * Drop validation-map entries that the LIVE graph CONTRADICTS (#2192).
 *
 * `node_errors` is the raw union of `app.lastNodeErrors` and the execution-error
 * store — a snapshot of the LAST queue rejection, which the frontend only replaces on
 * the NEXT queue attempt. Every other source `graph_get_errors` reports is correlated
 * against the live graph before it ships: missing assets through `isStaleAssetCandidate`
 * (still-referenced + active-graph scope, #316), the runtime failure by node id AND
 * class type (#1448) with scoped-locator resolution (#1685). The validation map never
 * was, so a `return_type_mismatch` naming a link the user has since repaired is echoed
 * verbatim forever. It does not even reach the per-node join, because its key is a
 * SCOPED locator ("249:252") that never string-equals a visible node's own id — which
 * is how `errored_count: 0` came to ship beside a populated, contradicting `node_errors`.
 *
 * TWO checks, both requiring a RESOLVED live node and POSITIVE contradicting evidence:
 *
 *   1. the live node's class is not the entry's `class_type` — ComfyUI reuses ids across
 *      workflows (#1448, applied to validation errors);
 *   2. per error, `nodeErrorMismatchRepaired` above — the input the error names now
 *      receives exactly the type it declares, so this mismatch cannot be produced from
 *      this graph. Sibling errors on the same entry are untouched; an entry whose errors
 *      ALL prove repaired is removed.
 *
 * An id that does NOT resolve is left alone — see the note on
 * `classifyContradictedNodeError` for why that is load-bearing rather than lenient.
 *
 * Nothing here expires an entry by age, by a save, or by a re-read — only by
 * contradiction. Every unexpected shape, unresolvable locator or unreadable link fails
 * OPEN (keeps the error), so a genuine rejection is never swallowed.
 *
 * Returns `{ nodeErrors, dropped }`. `nodeErrors` is null when nothing survives, so the
 * caller's `clean` verdict and its note are computed on the CORRECTED map; `dropped`
 * carries one record per removed entry for in-band disclosure.
 */
export function pruneContradictedNodeErrors(rootGraph, nodeErrors) {
  const dropped = [];
  if (!nodeErrors || typeof nodeErrors !== "object" || Array.isArray(nodeErrors)) {
    return { nodeErrors: nodeErrors ?? null, dropped };
  }
  // Redundant since neither remaining check can fire without a resolved node, and kept
  // deliberately: it states at the entry point that no graph means no verdict, so a
  // future check that reads absence cannot be added without meeting this line first.
  if (!rootGraph) return { nodeErrors, dropped };
  const kept = {};
  for (const [id, entry] of Object.entries(nodeErrors)) {
    let verdict = null;
    try {
      verdict = classifyContradictedNodeError(rootGraph, id, entry);
    } catch {
      verdict = null; // any throw ⇒ report the entry verbatim
    }
    if (!verdict) {
      kept[id] = entry;
      continue;
    }
    if (verdict.entry) kept[id] = verdict.entry;
    dropped.push({
      node_id: id,
      ...(typeof entry?.class_type === "string" && entry.class_type
        ? { class_type: entry.class_type }
        : {}),
      contradicted_by: verdict.reason,
      // THE ERRORS THEMSELVES, in full. This is what stops a judgement here from
      // destroying anything: an entry is not deleted, it is moved out of "errors the
      // graph has right now" into "recorded at the last queue attempt, and the live
      // graph disagrees". Every judgement rests on the FRONTEND's view of the graph,
      // and a node def the tab loaded can fall behind the server's (a pack update plus
      // a reconnect); carrying the payload makes the worst case of a wrong judgement a
      // mislabelled error the caller can still read in full, rather than a lost one.
      //
      // Precisely: nothing is dropped SILENTLY. The caller's list of these is capped
      // like every sibling list in that payload, and a cut is reported with the true
      // total (`stale_node_errors_truncated` + its hint) — an honest cut, not a
      // guarantee of unbounded delivery.
      ...(verdict.errors?.length ? { errors: verdict.errors } : {}),
    });
  }
  return { nodeErrors: Object.keys(kept).length ? kept : null, dropped };
}

/**
 * Adjudicate each INDEPENDENT validation map on its own, then union the survivors.
 *
 * Order matters, and getting it backwards loses live errors (codex gate P1, reproduced).
 * `combineNodeErrorMaps` merges same-id entries with `{...previous, ...entry}`, so the
 * LAST map's `class_type` governs the merged entry while its `errors` array holds BOTH
 * maps' errors. Pruning after that merge let one source's label decide the other
 * source's fate: with a live `{2:{class_type:"Current",errors:[…]}}` in `app.lastNodeErrors`
 * and a retained `{2:{class_type:"OldWorkflowType",errors:[…]}}` in the execution store,
 * the class-type check saw a type the live node does not have and dropped the whole
 * entry — `node_errors: null`, `errored_count: 0`, with a real error suppressed.
 *
 * Pruning FIRST keeps every entry paired with the `class_type` its own source recorded,
 * which is the only label that says anything about its own errors. A stale store entry is
 * then dropped alone and the live app entry survives untouched.
 *
 * `dropped` is deduplicated on (node id, reason): the same stale entry retained by both
 * stores is one withheld fact, not two. A node can legitimately appear in BOTH the
 * returned map and `dropped` — one of its recorded errors was contradicted and another
 * was not — which is reported rather than hidden.
 */
export function pruneContradictedNodeErrorMaps(rootGraph, nodeErrorsMaps) {
  const maps = Array.isArray(nodeErrorsMaps) ? nodeErrorsMaps : [nodeErrorsMaps];
  const pruned = [];
  const dropped = [];
  const seen = new Map();
  for (const map of maps) {
    const result = pruneContradictedNodeErrors(rootGraph, map);
    pruned.push(result.nodeErrors);
    for (const record of result.dropped) {
      // JSON-encoded pair, not a delimiter join: both halves are free-form strings and
      // any separator character could occur inside one of them.
      const key = JSON.stringify([record.node_id, record.contradicted_by]);
      const existing = seen.get(key);
      if (!existing) {
        seen.set(key, record);
        dropped.push(record);
        continue;
      }
      // Same node and same reason — one withheld FACT — but the two stores can hold
      // DIFFERENT errors that reduce to it. Skipping the second record here would
      // discard them, breaking the non-loss guarantee inside the very step meant to
      // tidy the list (codex gate round 9). Union instead, by identity, exactly as
      // `combineNodeErrorMaps` does: a duplicate is noise, a dropped error is a defect.
      const merged = Array.isArray(existing.errors) ? [...existing.errors] : [];
      for (const error of record.errors ?? []) {
        if (!merged.includes(error)) merged.push(error);
      }
      if (merged.length) existing.errors = merged;
    }
  }
  return { nodeErrors: combineNodeErrorMaps(pruned), dropped };
}

/**
 * Null when the entry must be reported as-is; otherwise `{ reason, entry }` where
 * `entry` is the surviving remnant (null when the whole entry goes). Split out so both
 * checks read in falsification order and each one's fail-open path is visible.
 *
 * NOTE ON WHAT IS DELIBERATELY *NOT* CHECKED. An earlier revision also dropped an entry
 * whose recognized locator resolved to NO node, on the #316 reasoning that these stores
 * survive a workflow-tab switch. That check produced two separate P1s in review, both the
 * same mistake: a node that does not resolve is not a node that does not EXIST. It fails
 * to resolve when the root graph is null (validationBanner's `getGraphCtx()` probe is
 * try/catch-wrapped and yields null by design), and equally when the graph is momentarily
 * EMPTY — ComfyUI clears and repopulates `_nodes` while loading a workflow, so a real
 * rejection would be dropped and the banner would go silent mid-load.
 *
 * The check is gone rather than hardened, because no amount of hardening changes its
 * shape: it is the only one that reads ABSENCE as evidence, and it was never what this
 * issue needed — a stale cross-tab entry is over-reporting, which is the safe direction
 * and the pre-existing behaviour. Both surviving checks require a RESOLVED live node and
 * positive contradicting data, so an unresolvable id now simply leaves its entry alone.
 */
function classifyContradictedNodeError(rootGraph, id, entry) {
  const node = findNodeByScopedId(rootGraph, id);
  const removal = removalRecord(rootGraph, id);
  if (node == null) {
    // Absence of a node is absence of evidence — never a verdict. See the note above.
    // The one exception is POSITIVE evidence: the panel removed this very node (same
    // graph object, same local id, same class) — #2192's 744/745 recurrence.
    const claimed = typeof entry?.class_type === "string" ? entry.class_type : "";
    if (removal && claimed && removal.types.includes(claimed)) {
      return {
        reason: `node ${id} (${claimed}) was removed from the graph after this error was recorded`,
        entry: null,
        errors: Array.isArray(entry?.errors) ? entry.errors : [],
      };
    }
    return null;
  }
  // The node is back (undo, or the same id re-added): its removal is no longer evidence.
  if (removal) removal.removed.delete(removal.localId);
  // `class_type` comes from `node.comfyClass`, NOT `node.type` — the frontend's prompt
  // compiler writes `class_type: e.comfyClass` (verified in the 1.49.6 bundle), and the
  // two have genuinely different sources at registration: `registerNodeType(n.id, i)`
  // sets the type while `i.comfyClass = t.name` sets the class. Comparing against `type`
  // alone dropped live errors on any node where they diverge (codex gate round 2).
  // Matching EITHER counts as agreement, which is the fail-open direction.
  const claimedType = typeof entry?.class_type === "string" ? entry.class_type : "";
  const liveTypes = [node?.comfyClass, node?.type].filter((t) => typeof t === "string" && t);
  if (claimedType && liveTypes.length && !liveTypes.includes(claimedType)) {
    return {
      reason: `node ${id} is a ${liveTypes[0]} now, not the ${claimedType} this error is about`,
      entry: null,
      errors: Array.isArray(entry?.errors) ? entry.errors : [],
    };
  }
  const errors = Array.isArray(entry?.errors) ? entry.errors : null;
  if (!errors || !errors.length) return null;
  const typeRepaired = (e) => nodeErrorMismatchRepaired(node, e);
  const valueRepaired = (e) => nodeErrorValueRepaired(node, e);
  const survivors = errors.filter((e) => !typeRepaired(e) && !valueRepaired(e));
  if (survivors.length === errors.length) return null;
  const falsified = errors.filter((e) => typeRepaired(e) || valueRepaired(e));
  const namesOf = (pred) => [...new Set(falsified.filter(pred).map((e) => e?.extra_info?.input_name))].join(", ");
  const typeInputs = namesOf(typeRepaired);
  const valueInputs = namesOf((e) => !typeRepaired(e) && valueRepaired(e));
  const reason = [
    typeInputs ? `${typeInputs} on node ${id} now receives the type it declares` : "",
    valueInputs ? `${valueInputs} on node ${id} now holds a value from the list the server validated against` : "",
  ].filter(Boolean).join("; ");
  return { reason, entry: survivors.length ? { ...entry, errors: survivors } : null, errors: falsified };
}

/**
 * Return visual LiteGraph red outlines that have no current source-confirmed
 * explanation. A saved workflow can retain `has_errors` from an older run even
 * though both error sources have since been cleared. Those outlines are useful
 * diagnostic hints, but must not inflate `graph_get_errors.errored_count`.
 *
 * This intentionally only classifies when BOTH raw execution sources are
 * absent. If either source exists, keep the old conservative behavior: an
 * unexplained outline remains an error rather than being silently downgraded.
 * `reasons` may be the command's Map or a plain id-keyed object for tests.
 */
export function collectUnexplainedRedOutlines(
  nodes,
  reasons,
  { nodeErrors = null, lastExecFailure = null } = {},
) {
  if (nodeErrors || lastExecFailure || !Array.isArray(nodes)) return [];
  const reasonsFor = (nodeId) => {
    const key = String(nodeId);
    return reasons instanceof Map ? reasons.get(key) : reasons?.[key];
  };
  return nodes.filter((node) => node?.has_errors && !(reasonsFor(node.id)?.length));
}

/**
 * Return the direct graph neighbours connected to `node`. Native
 * `convertToSubgraph()` rewires precisely these surviving root-graph nodes to
 * the new wrapper, but does not re-adjudicate LiteGraph's sticky `has_errors`
 * bit (#516). Supports both live `LLink` records and serialized link tuples;
 * malformed graph shapes simply produce no candidates.
 */
export function collectLinkedNeighborNodeIds(node, links) {
  const out = new Set();
  try {
    const lookup = (id) => {
      if (id == null || !links) return null;
      return typeof links.get === "function" ? links.get(id) ?? null : links[id] ?? null;
    };
    const originId = (link) => link?.origin_id ?? link?.[1];
    const targetId = (link) => link?.target_id ?? link?.[3];
    for (const input of node?.inputs ?? []) {
      const id = originId(lookup(input?.link));
      if (id != null) out.add(id);
    }
    for (const output of node?.outputs ?? []) {
      for (const linkId of output?.links ?? []) {
        const id = targetId(lookup(linkId));
        if (id != null) out.add(id);
      }
    }
  } catch {
    // Best effort only: a malformed graph must never make a conversion fail.
  }
  return out;
}

/**
 * A missing-asset store candidate is stale (should NOT be reported) when either
 * no widget still references the file (the value was changed to a fix) OR the
 * file resolves against the node's live combo options (it appeared on disk).
 * Anything else keeps it reported — genuine misses always survive.
 *
 * The combo-membership check is ONLY trusted when `trustCombo` is true — i.e.
 * after a CONFIRMED successful node-def/combo refresh. A combo populated at page
 * load can be STALE (still listing a since-deleted file); trusting it then would
 * SUPPRESS a genuine `isMissing:true` candidate, which we must never do. Without
 * a confirmed refresh we fall back to over-reporting via the still-referenced
 * check alone.
 *
 * `scopeToActiveGraph` (default true) additionally drops a candidate whose
 * RECOGNIZED locator resolves to NO node in `rootGraph` — the missing-asset Pinia
 * stores are not cleared when the user switches workflow tabs, so a candidate from
 * a previously-open tab (or a since-deleted node) otherwise leaks into the active
 * workflow's errors (#316). This is guarded by `locatorIsRecognized`: an ambiguous
 * / unparseable locator is NEVER dropped this way and still fails OPEN via the
 * still-referenced check, so a genuine miss is never swallowed.
 */
export function isStaleAssetCandidate(
  rootGraph,
  candidate,
  { trustCombo = false, scopeToActiveGraph = true } = {},
) {
  const nodeId = candidate?.nodeId;
  const file = candidate?.name;
  const widgetName = candidate?.widgetName;
  // Cross-tab / removed-node scope check: a recognized locator that finds no node
  // in the active graph cannot be a red node in the active workflow → drop it.
  if (
    scopeToActiveGraph &&
    nodeId != null &&
    locatorIsRecognized(nodeId) &&
    findNodeByScopedId(rootGraph, nodeId) == null
  ) {
    return true;
  }
  if (!assetCandidateStillReferenced(rootGraph, nodeId, file)) return true;
  if (trustCombo && assetCandidateResolvesLive(rootGraph, nodeId, file, widgetName)) return true;
  return false;
}

/**
 * Correct the missing-model `directory` for an Impact-Subpack UltralyticsDetectorProvider
 * model so it points at the RIGHT bbox/segm subfolder (#487).
 *
 * `UltralyticsDetectorProvider.model_name` draws its combo from TWO separately-registered
 * folders — `ultralytics/bbox` and `ultralytics/segm` — and the combo VALUE authoritatively
 * carries the subfolder as a prefix (`bbox/…` or `segm/…`). ComfyUI's missing-model store,
 * however, reports a SINGLE default directory for the input (observed: `ultralytics/bbox`)
 * regardless of the value's prefix, so a missing `segm/…` model is mis-reported as belonging
 * in `models/ultralytics/bbox`; downloading there leaves the node red because the loader
 * resolves `segm/…` through `models/ultralytics/segm`.
 *
 * Given the store's `directory` and the missing `file` (the combo value), return the CORRECTED
 * directory: when the directory is an ultralytics folder (`ultralytics`, `ultralytics/bbox`,
 * or `ultralytics/segm`) AND the file carries a `bbox/`/`segm/` prefix, force the subfolder to
 * match that prefix. Every other case — a non-ultralytics directory (checkpoints, loras, …),
 * a null directory, or a file with no recognizable prefix — is passed through UNCHANGED, so
 * non-ultralytics missing-asset resolution never regresses. Pure + fully defensive.
 */
export function resolveMissingModelDirectory(directory, file) {
  try {
    if (directory == null) return directory;
    const dir = String(directory).replace(/\\/g, "/").replace(/\/+$/, "");
    // Only touch the known ultralytics folders so nothing else can be rewritten.
    if (!/^ultralytics(\/(bbox|segm))?$/i.test(dir)) return directory;
    const m = /^\s*(bbox|segm)\//i.exec(String(file ?? "").replace(/\\/g, "/"));
    if (!m) return directory;
    return `ultralytics/${m[1].toLowerCase()}`;
  } catch {
    return directory;
  }
}

/**
 * Blame each LIVE node whose type is one of the uninstalled `missingNodeTypes`. The
 * missing-nodes store only yields type NAMES; on their own they never land on a node,
 * so a red "node type not installed" node — INCLUDING a bypassed/muted one that
 * LiteGraph may not flag `has_errors` — otherwise vanishes from graph_get_errors,
 * which then reports a falsely-clean state that contradicts the sidebar's own
 * load-time MISSING ASSETS warning (#399). This maps the type names back onto the
 * actual node ids so each such node surfaces with a `missing_node_type` reason.
 * Iterates EVERY node regardless of mode (bypass/mute never filtered). Returns
 * `[{ nodeId, type }, ...]`. Fully defensive — a malformed node/list yields fewer
 * (never throws).
 */
export function collectMissingNodeTypeReasons(nodes, missingNodeTypes) {
  const out = [];
  try {
    if (!Array.isArray(nodes) || !nodes.length) return out;
    const set = new Set(Array.isArray(missingNodeTypes) ? missingNodeTypes : []);
    if (!set.size) return out;
    for (const n of nodes) {
      const t = n?.type ?? n?.comfyClass;
      if (t != null && set.has(t)) out.push({ nodeId: n.id, type: t });
    }
  } catch {
    /* best-effort — partial mapping is better than none */
  }
  return out;
}

/**
 * True when a `graph_get_errors` RESULT payload represents a genuinely CLEAN graph —
 * no per-node validation errors, no execution failure, no errored nodes, AND no
 * missing-asset surface of ANY kind (models / media / node-types / node-count /
 * stale placeholders left after a class registered — #1332). Every
 * consumer that summarizes the result — the command-summary label, banners, etc. —
 * must derive "errors vs none" from THIS, so a missing-asset-ONLY result (e.g. a red or
 * BYPASSED uninstalled node, #399/#356) is never labelled "none" while its own payload
 * carries a populated missing_* / errored_count field. Fully defensive: an absent or
 * non-object result is treated as clean.
 */
export function graphErrorsResultIsClean(result) {
  if (!result || typeof result !== "object") return true;
  const len = (v) => (Array.isArray(v) ? v.length : 0);
  return (
    !result.node_errors &&
    !result.last_execution_error &&
    !(Number(result.errored_count) > 0) &&
    !len(result.missing_models) &&
    !len(result.missing_media) &&
    !len(result.missing_node_types) &&
    !(Number(result.missing_node_count) > 0) &&
    !len(result.stale_placeholders) &&
    !result.requires_reload &&
    // #984 — the #745 LIVE scan was added to the payload after this helper was
    // written and never folded in, so a result carrying `unavailable_widget_values`
    // was still labelled "Checked errors — none". Every entry there is a widget
    // value the server does not offer (a file it does not have, or a value outside
    // the options it publishes) — the node fails on it at queue time either way.
    !len(result.unavailable_widget_values)
  );
}

// #984 — a field separator for the overlap-join keys below. Written as an ESCAPE, never
// as a literal control byte: a raw 0x1f in shipped source trips the repo's own guard
// (and the Registry's scanners), which is exactly how this was caught.
/**
 * #984 — an INJECTIVE key for the overlap join below.
 *
 * A delimiter is not enough, whichever byte it is. `"\x1f"` only moves the control
 * character from the source file to runtime, and a POSIX filename may legally contain
 * it: `(node "1", file "x\x1fy")` and `(node "1", widget "x", value "y")` then produce
 * the same key, and a real live-scan finding is discarded as a phantom duplicate
 * (codex round 2). `JSON.stringify` of an array of strings escapes every field, so
 * distinct tuples cannot collide. The leading tag keeps the two key SHAPES apart too.
 *
 * Suppressing a finding is precisely the failure this issue is about, so the join
 * fails toward counting: anything it cannot key is reported rather than merged.
 */
const joinKey = (tag, ...parts) => JSON.stringify([tag, ...parts.map((p) => String(p))]);

/**
 * #984 — the counts a `graph_get_errors` summary label should show, with the OVERLAP
 * between the two detection halves removed.
 *
 * The load-time stores and the #745 live scan frequently find the SAME defect: an
 * absent model file is both a `missing_models` entry and an `unavailable_widget_values`
 * entry (measured — three absent UNET files appeared in both). Adding the lists gives
 * six findings for three problems. Two corroborating signals are not two defects.
 *
 * So `unavailable` counts only what the load-time surfaces did NOT already report, on
 * the (node, widget, value) it names. `missing_node_types`/`missing_node_count` have no
 * widget-level identity and cannot overlap, so they stay in `missingAssets` untouched.
 *
 * KNOWN, deliberate limit: node ids are compared as written. `"7"` and `7` merge, but a
 * subgraph locator `"<uuid>:7"` on one side and a bare `7` on the other do NOT — the
 * two producers do not canonicalize locators between them, and guessing an equivalence
 * would merge findings on genuinely different nodes. Splitting over-reports; merging
 * hides. This splits.
 *
 * `unchecked` is reported SEPARATELY and is never a finding: the scan leaves something
 * unjudged on nearly every call, and counting that as an error would make a quiet label
 * unreachable on a healthy canvas. It exists so a caller can decline to say "none" when
 * the check was not complete — no positive findings is not the same as a clean result.
 */
export function graphErrorsFindingCounts(result) {
  const arr = (v) => (Array.isArray(v) ? v : []);
  const r = result && typeof result === "object" ? result : {};
  const models = arr(r.missing_models);
  const media = arr(r.missing_media);
  // How precisely a store entry identifies its finding decides what it may absorb
  // (codex round 2 — the first version added the widget-less key ALWAYS, so a store
  // miss on `unet_name` swallowed a distinct live finding for `config_name` on the
  // same node carrying the same filename, which can be two different faults).
  //
  //   named   — the store told us the widget: absorbs only that widget
  //   unnamed — the store could not: absorbs any widget on that node, since there is
  //             no identity to distinguish them by
  //   anyFile — every store entry by (node, file), consulted ONLY when the LIVE entry
  //             is the one that cannot name a widget
  const named = new Set();
  const unnamed = new Set();
  const anyFile = new Set();
  for (const m of [...models, ...media]) {
    const node = m?.node_id ?? null;
    const file = m?.file ?? null;
    if (node == null || file == null) continue;
    anyFile.add(joinKey("nf", node, file));
    if (m?.widget != null) named.add(joinKey("nwf", node, m.widget, file));
    else unnamed.add(joinKey("nf", node, file));
  }
  const unavailable = arr(r.unavailable_widget_values).filter((u) => {
    const node = u?.id ?? null;
    const value = u?.value ?? null;
    if (node == null || value == null) return true; // no identity to join on → count it
    if (u?.widget == null) return !anyFile.has(joinKey("nf", node, value));
    if (unnamed.has(joinKey("nf", node, value))) return false;
    return !named.has(joinKey("nwf", node, u.widget, value));
  }).length;
  return {
    erroredNodes: Number(r.errored_count) || 0,
    missingAssets:
      models.length +
      media.length +
      arr(r.missing_node_types).length +
      (Number(r.missing_node_count) || 0) +
      arr(r.stale_placeholders).length,
    unavailable,
    // #1357 — DISTINCT nodes, not entries. This feeds a pill that literally reads
    // "{count} nodes could not be checked", and since #1357 one node can put
    // several entries in that list: a widget value the server's combo has no
    // authority over is reported per VALUE, so three nested LoadImage paths on one
    // node used to render as "3 nodes". The list itself still carries every entry
    // with its own reason; only the node COUNT is counted as nodes.
    unchecked: new Set(
      arr(r.unchecked_nodes).map((u, i) => (u?.id == null ? `#${i}` : `id:${String(u.id)}`)),
    ).size,
  };
}

// Input types that ComfyUI renders as a WIDGET rather than a connection socket.
// A combo (the type spec is an array of option values) is also a widget.
const WIDGET_INPUT_TYPES = new Set(["INT", "FLOAT", "STRING", "BOOLEAN", "COMBO"]);

/**
 * True when an object_info input SPEC (`[type, config?]`) is rendered as a widget
 * — i.e. it maps to a positional entry in the node's `widgets` array. Connection
 * inputs (MODEL, CLIP, LATENT, IMAGE, …) and any input forced to a socket
 * (`config.forceInput` / `config.widget === false`) are NOT widgets and must be
 * excluded when counting/ordering widgets (codex WS-3 round-2 finding #3).
 */
export function isWidgetInputSpec(spec) {
  const arr = Array.isArray(spec) ? spec : [spec];
  const type = arr[0];
  const config = arr[1];
  if (config && typeof config === "object") {
    if (config.forceInput) return false;
    if (config.widget === false) return false;
  }
  if (Array.isArray(type)) return true; // combo: option list as the type
  return WIDGET_INPUT_TYPES.has(String(type ?? "").toUpperCase());
}

/**
 * Ordered WIDGET-input names for a node definition (`node.constructor.nodeData`):
 * required inputs then optional, honoring `input_order` when present, and
 * EXCLUDING connection-only inputs so the count lines up with the node's
 * positional `widgets` array. LTXICLoRALoaderModelOnly = connection `model` +
 * widgets `lora_name`,`strength_model` → ["lora_name","strength_model"].
 */
export function orderedWidgetInputNames(nodeData) {
  const input = nodeData?.input;
  if (!input) return [];
  const req = input.required && typeof input.required === "object" ? input.required : {};
  const opt = input.optional && typeof input.optional === "object" ? input.optional : {};
  const order = nodeData?.input_order;
  const reqNames =
    order && Array.isArray(order.required) ? order.required : Object.keys(req);
  const optNames =
    order && Array.isArray(order.optional) ? order.optional : Object.keys(opt);
  const ordered = [...reqNames, ...optNames];
  return ordered.filter((name) => {
    const spec = name in req ? req[name] : name in opt ? opt[name] : undefined;
    return spec !== undefined && isWidgetInputSpec(spec);
  });
}

/**
 * Repair positional `UNKNOWN`/`UNKNOWN_n` widget placeholders in place by mapping
 * them to the node's definition widget-input order — but ONLY in the unambiguous
 * case where the def's widget-input count equals the widget count, so a mismatch
 * never mis-assigns. Fails open (leaves names untouched) otherwise.
 *
 * `freshDef` lets a post-restart refresh pass the CURRENT def straight in: an
 * already-loaded node keeps its old constructor after registerNodesFromDefs (each
 * registration makes a new class), so `node.constructor.nodeData` alone is stale
 * or absent for exactly the nodes that need repairing. Falls back to the
 * constructor's nodeData when no fresh def is supplied.
 * Returns true if it renamed at least one widget.
 */
export function reconcileUnknownWidgetNames(node, freshDef) {
  try {
    const widgets = node?.widgets;
    if (!Array.isArray(widgets) || !widgets.length) return false;
    if (!widgets.some((w) => UNKNOWN_WIDGET_RE.test(w?.name ?? ""))) return false;
    const ordered = orderedWidgetInputNames(freshDef ?? node.constructor?.nodeData);
    if (ordered.length !== widgets.length) return false;
    let changed = false;
    widgets.forEach((w, i) => {
      if (w && UNKNOWN_WIDGET_RE.test(w.name ?? "") && ordered[i]) {
        w.name = ordered[i];
        changed = true;
      }
    });
    return changed;
  } catch {
    return false;
  }
}

/**
 * Every graph reachable from a root graph, including nested subgraphs (one entry
 * per `.subgraph` on any node). Used to sweep ALL live node instances after a
 * def refresh, not just the root canvas.
 */
export function collectAllGraphs(rootGraph) {
  const out = [];
  const seen = new Set();
  const stack = [rootGraph];
  while (stack.length) {
    const g = stack.pop();
    if (!g || seen.has(g)) continue;
    seen.add(g);
    out.push(g);
    for (const node of g._nodes ?? []) {
      if (node?.subgraph) stack.push(node.subgraph);
    }
  }
  return out;
}

/**
 * Node ids reachable from `rootGraph`, including nested subgraphs. Empty when
 * the graph is unreadable — callers that need fail-closed treat that as "no
 * live ids", never as "everything is in scope".
 */
export function liveGraphNodeIdSet(rootGraph) {
  const ids = new Set();
  try {
    for (const g of collectAllGraphs(rootGraph)) {
      for (const n of g?._nodes ?? []) {
        if (n?.id != null) ids.add(String(n.id));
      }
    }
  } catch {
    /* unreadable graph → empty set */
  }
  return ids;
}

function idsMissingFromLiveSet(ids, liveIds) {
  if (!liveIds || typeof liveIds.has !== "function") return true;
  try {
    for (const id of ids ?? []) {
      if (id == null) continue;
      if (!liveIds.has(String(id))) return true;
    }
  } catch {
    return true;
  }
  return false;
}

/**
 * #2263 — true when `panel_get_errors`' live combo scan no longer describes the
 * bound graph. ComfyUI can load a new workflow into the SAME graph object, so
 * `graphReadBindingChanged` (instance identity) stays false while `scanNodes`
 * still names the previous tab's ids (5599 / 5603 after a switch to a 17-node
 * graph). Returning those ids is the defect; refuse so the caller retries.
 *
 * Nested subgraph ids of the CURRENT root stay in-scope (`collectAllGraphs`).
 * An unreadable live root fails closed (stale).
 */
export function graphGetErrorsLiveScanStale({ scannedNodes, liveRootGraph, liveScan } = {}) {
  if (!liveRootGraph) return true;
  const liveIds = liveGraphNodeIdSet(liveRootGraph);
  const scanned = [];
  try {
    for (const n of Array.isArray(scannedNodes) ? scannedNodes : []) {
      if (!graphContainsNode(liveRootGraph, n)) return true;
      if (n?.id != null) scanned.push(n.id);
    }
  } catch {
    return true;
  }
  if (idsMissingFromLiveSet(scanned, liveIds)) return true;
  const findings = [];
  try {
    for (const list of [liveScan?.unavailable, liveScan?.unknown]) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (item?.id != null) findings.push(item.id);
      }
    }
  } catch {
    return true;
  }
  return idsMissingFromLiveSet(findings, liveIds);
}

/**
 * #2263 — the missing-node-type Pinia store is a load-time snapshot and is not
 * cleared on a tab switch (#316's model/media scoping does not cover it). Keep
 * only types that still appear on the live graph. A readable empty canvas clears
 * previous records; unreadable node collections retain them.
 */
export function recordedMissingTypesOnLiveGraph(recordedTypes, nodes) {
  const recorded = Array.isArray(recordedTypes) ? recordedTypes : [];
  if (!recorded.length) return recorded;
  if (!Array.isArray(nodes)) return recorded;
  if (!nodes.length) return [];
  const liveTypes = new Set();
  try {
    for (const n of nodes) {
      const t = n?.type ?? n?.comfyClass;
      if (t != null) liveTypes.add(t);
    }
  } catch {
    return recorded;
  }
  if (!liveTypes.size) return recorded;
  return recorded.filter((t) => liveTypes.has(t));
}

/**
 * After a node-def refresh, re-apply the fresh definitions to ALREADY-LOADED node
 * instances (finding #3): registerNodesFromDefs mints a NEW class per type, so
 * existing instances keep their old/generic constructor and would otherwise never
 * see the updated schema. For each live node we (a) stamp the fresh def onto its
 * type-specific constructor's `nodeData` so schema reads are current, and (b)
 * reconcile any UNKNOWN widget placeholders using the fresh def directly (works
 * even when the instance sits on a generic fallback constructor with no nodeData).
 * `defsByType` is the `class_type → def` map from api.getNodeDefs(). Returns the
 * number of nodes whose UNKNOWN widgets were repaired. Fully defensive.
 */
/**
 * Update a SINGLE node's COMBO widget option lists in place from an already-fetched
 * /object_info payload (`class_type -> def`), WITHOUT a second network round-trip
 * (#458 P2). The stale-combo set_widget retry re-validates a just-staged value (a
 * downloaded model / uploaded image / staged output) against the AUTHORITATIVE list;
 * that list is already in the /object_info the fresh-backend type gate just fetched,
 * so we reuse it here instead of calling ComfyUI's refreshComboInNodes() (which
 * re-fetches /object_info internally). ComfyUI's /object_info encodes a combo as an
 * input spec whose first element is the array of options: `input[.required|.optional]
 * [name] = [[opt, ...], {config}]`. Only ARRAY-backed combos are refreshed; a dynamic
 * `options.values` FUNCTION is left untouched (it computes its own list). Returns the
 * number of widgets whose option list was refreshed. Fully defensive.
 *
 * `defTypeKey` overrides which /object_info class_type the def is looked up under —
 * REQUIRED for a nested/promoted write, where the widget being mutated lives on an
 * intermediate VIRTUAL SubgraphNode (absent from /object_info) but its authoritative
 * options come from the ULTIMATE CONCRETE backend type (#458 nested combo-refresh).
 * The concrete type must be resolved through the promotion chain, never the virtual
 * intermediate `node.type`. Defaults to the node's own type for direct writes.
 *
 * `widgetNameMap` (optional { nodeWidgetName -> defWidgetName }) bridges a RENAMED
 * promotion: a nested promotion can rename the widget at each level, so the widget
 * being mutated (`nodeWidgetName`) may not match the concrete def's input name — the
 * map supplies the concrete-def key to look its options up under (#458×#366). Widgets
 * not in the map fall back to their own name.
 */

/**
 * Whether this input is a COMBO whose list this file could not derive — a remote V2, a
 * dynamic V3, or a shape published after this was written. Asked only when
 * `authoritativeComboValues` already returned null.
 *
 * TWO independent signals, because neither sees the whole set. A remote V2 arrives before
 * its list does, so the live widget's `options.values` is `undefined` and only the SPEC
 * betrays it; a shape this file has never heard of may not say "COMBO" anywhere, and only
 * the live widget — already presenting an array of options — betrays that.
 */
function isUnrebuiltComboWidget(spec, widget) {
  const declaredCombo = Array.isArray(spec) && typeof spec[0] === "string" && /COMBO/.test(spec[0]);
  return declaredCombo || Array.isArray(widget?.options?.values);
}

export function refreshComboOptionsFromDefs(node, defsByType, defTypeKey, widgetNameMap, mergedInputs, stats = null) {
  let refreshed = 0;
  if (!node || !defsByType) return refreshed;
  try {
    const type = defTypeKey ?? node.type ?? node.comfyClass;
    const def = type ? defsByType[type] : null;
    if (!def) return refreshed;
    // #1193 — the merged map may be supplied by a caller sweeping MANY nodes, so a graph of
    // N nodes of the same type spreads its inputs once rather than N times. This function is
    // O(inputs) per call and #1193 measured the register/reapply phase at 3.97s of a 9s run;
    // rebuilding combos there must not add a fresh spread per node.
    const inputs = mergedInputs ?? { ...(def.input?.required ?? {}), ...(def.input?.optional ?? {}) };
    for (const w of node.widgets ?? []) {
      if (w?.name == null) continue;
      const defKey = (widgetNameMap && widgetNameMap[w.name]) ?? w.name;
      const spec = inputs[defKey];
      if (!spec) continue;
      // Never clobber a dynamic (function) option source — it derives its own list, and
      // `assetCandidateResolvesLive` invokes it, so nothing here is stale for want of a
      // rebuild. Not counted as skipped for the same reason.
      if (typeof w.options?.values === "function") continue;
      const values = authoritativeComboValues(spec);
      if (values === null) {
        // NOT SILENTLY. A combo whose list this file cannot derive is the case #1193's
        // disclosure must not claim: the caller decides whether the lists are current
        // from this count, and a skip that went unrecorded read as "nothing to do".
        if (stats && isUnrebuiltComboWidget(spec, w)) {
          stats.combosSkipped = (stats.combosSkipped ?? 0) + 1;
        }
        continue;
      }
      if (!w.options || typeof w.options !== "object") w.options = {};
      w.options.values = values.slice();
      refreshed++;
    }
  } catch {
    /* best-effort — a malformed def just means the retry falls back to failing closed */
  }
  return refreshed;
}

/** Merged `{...required, ...optional}` per TYPE, built at most once per sweep (#1193). */
function mergedInputsFor(def, cache, type) {
  if (cache.has(type)) return cache.get(type);
  const merged = { ...(def.input?.required ?? {}), ...(def.input?.optional ?? {}) };
  cache.set(type, merged);
  return merged;
}

/**
 * Is this input spec a combo whose authoritative option list came back EMPTY?
 *
 * An empty published list is the backend saying "this widget has no valid values" — a real
 * answer (#507/#1133: a server with zero checkpoints), not a panel failure. It is worth
 * DISCLOSING and never worth refusing over.
 *
 * mcp#1940 — read through `authoritativeComboValues`, never off `spec[0]`. This tested
 * `Array.isArray(spec[0])`, which holds only for the V1 shape `[[opt, ...], config?]`; a V2
 * `["COMBO", { options: [] }]` leaves the type string "COMBO" at `spec[0]` and was silently
 * skipped, so a graph carrying one (CustomCombo, HypernetworkLoader, …) disclosed nothing.
 * That is the same per-call-site adoption gap this reader was introduced to close in the
 * WRITE path — found here by review of that fix, one module away from it.
 *
 * Unread still never counts as empty: a remote V2 whose list has not landed, and a dynamic
 * V3, both yield null and are not disclosed.
 */
function isEmptyComboSpec(spec) {
  const values = authoritativeComboValues(spec);
  return Array.isArray(values) && values.length === 0;
}

/**
 * #1172 — the combos whose AUTHORITATIVE list is empty, for the types actually on the graph.
 *
 * Computed from the `/object_info` payload the caller already holds, deliberately NOT by
 * re-reading widgets after `app.refreshComboInNodes()` resolves. #1193 wants to stop waiting
 * on that call; a disclosure that depended on it would tie this answer to the one await it is
 * trying to drop, and would report nothing at all if the call were ever abandoned mid-flight.
 *
 * Scoped to types PRESENT on the graph. The backend may publish dozens of empty combos for
 * packs the user is not using, and reporting those would bury the one node that matters —
 * the same "say only what was observed to matter" rule `describeUploadFailure` follows.
 *
 * @returns {Array<{type: string, widget: string}>} sorted, de-duplicated
 */
export function emptyComboListsOnGraph(rootGraph, defsByType) {
  const found = new Map();
  if (!defsByType) return [];
  try {
    const cache = new Map();
    for (const graph of collectAllGraphs(rootGraph)) {
      for (const node of graph._nodes ?? []) {
        const type = node?.type ?? node?.comfyClass;
        const def = type ? defsByType[type] : null;
        if (!def) continue;
        const inputs = mergedInputsFor(def, cache, type);
        for (const [widget, spec] of Object.entries(inputs)) {
          if (!isEmptyComboSpec(spec)) continue;
          found.set(`${type}::${widget}`, { type, widget });
        }
      }
    }
  } catch {
    /* best-effort — a malformed def means we disclose less, never that we refuse */
  }
  return [...found.values()].sort((a, b) => a.type.localeCompare(b.type) || a.widget.localeCompare(b.widget));
}

/**
 * #1172 — what to tell the agent when the backend's own list came back empty.
 *
 * WHAT THIS DELIBERATELY DOES NOT DO: name a cause, or predict what another command will do.
 * The same rule `describeUploadFailure` states for #756, and a first version of this note
 * broke it twice. It said "the backend is not finding it: check that server's model paths,
 * then restart ComfyUI" — an INFERENCE. An empty list is equally a node whose combo the
 * CLIENT populates, a pack that publishes an empty enum deliberately, or a server with
 * genuinely zero of that asset. And it said "setting one of these widgets will be refused",
 * which is simply FALSE: `set-widget.js` treats an authoritative empty list as unknowable
 * and PERFORMS the write, reporting `empty_option_list: true` (#507/#1133). That sentence
 * would have talked an agent out of a write that succeeds.
 *
 * So it reports the observation and the one thing that genuinely follows from it — that a
 * second refresh returns the same payload, because the refresh is not what is empty.
 */
export function emptyComboNote(empties) {
  if (!Array.isArray(empties) || !empties.length) return "";
  const shown = empties.slice(0, 6).map((e) => `${e.type}.${e.widget}`).join(", ");
  const more = empties.length > 6 ? `, and ${empties.length - 6} more` : "";
  return (
    `${empties.length} combo widget${empties.length === 1 ? "" : "s"} on this graph ` +
    `${empties.length === 1 ? "has" : "have"} an EMPTY list of valid values in the definitions ` +
    `the backend just published: ${shown}${more}. The refresh itself succeeded — this empty ` +
    `list is what /object_info answered. Why the list is empty ` +
    `is NOT established here: it may be an asset the server has none of, a combo this node ` +
    `populates client-side, or a pack that publishes an empty list deliberately. A write to ` +
    `one of these is still permitted and reports empty_option_list, but nothing can verify ` +
    `the value against a list the backend did not provide.`
  );
}

/**
 * Whether a sweep's stats amount to "every live combo list on this graph is now the one
 * `/object_info` just published". #1193's disclosure and the shared combo-trust flag both
 * ask this, so they cannot drift apart by asking it differently.
 *
 * THREE ways to be false, and the third is the one that bit: no stats at all (the sweep
 * never ran — no payload, no graph), `completed` false (it stopped part way), or
 * `combosSkipped` non-zero (it finished, and left combo lists it could not derive exactly
 * as stale as it found them). Reading only `completed` granted the claim over a graph of
 * V2 combos that were never touched — and on ComfyUI 0.33 V2 is 467 of 529 combo inputs,
 * so that was the normal case, not an edge one.
 */
export function comboRebuildCovered(stats) {
  if (!stats || stats.completed !== true) return false;
  return (stats.combosSkipped ?? 0) === 0;
}

/**
 * Stamp fresh defs onto live node INSTANCES, rebuild their combo option lists, and repair
 * UNKNOWN widget names. Returns the number of nodes whose widget names were repaired.
 *
 * `stats`, when given, is filled in with what this sweep OBSERVABLY did — `nodesSwept`,
 * `combosRebuilt`, `combosSkipped` (combo widgets whose authoritative list this file could
 * not derive: a remote V2, a dynamic V3, a shape published after this was written), and
 * `completed` (set only after every graph was walked to the end).
 *
 * #1193 reads it, and reads BOTH: a caller may treat the live combo lists as rebuilt from
 * `defsByType` only when the sweep it ran actually finished AND skipped nothing. Those are
 * separate facts — a finished sweep that skipped a combo has left that widget's list
 * exactly as stale as it found it — so they are reported separately rather than folded
 * into one boolean the caller cannot take apart.
 */
export function reapplyDefsToLiveNodes(rootGraph, defsByType, stats = null) {
  let repaired = 0;
  if (!defsByType) return repaired;
  try {
    // #1193 — one merged input map per TYPE for the whole sweep, not one per node. This
    // removes the per-node spread; it does NOT make the sweep free. Rebuilding still walks
    // every widget and copies each authoritative array, which is work the sweep did not do
    // before. Stated rather than claimed safe: it has not been measured against #1193's
    // 3.97s register/reapply figure.
    const mergedCache = new Map();
    for (const graph of collectAllGraphs(rootGraph)) {
      for (const node of graph._nodes ?? []) {
        const type = node?.type ?? node?.comfyClass;
        const def = type ? defsByType[type] : null;
        if (!def) continue;
        // #1172 — REBUILD THE COMBO OPTION ARRAYS HERE.
        //
        // This sweep stamped `ctor.nodeData` and reconciled UNKNOWN widget names but never
        // touched `options.values`, even though `refreshComboOptionsFromDefs` — which does
        // exactly that — sits thirty lines above and was called only from the set_widget
        // path. Rebuilding was delegated entirely to `app.refreshComboInNodes()`, whose
        // per-node effect the panel never observes and never verifies, so a newly added
        // CheckpointLoaderSimple kept an empty `ckpt_name` list while `refresh_nodes`
        // answered `refreshed: true`. Doing it here also makes the panel's combo state
        // correct independently of whether that frontend call is waited on at all, which is
        // a partial answer to #1193.
        //
        // It is safe to run alongside the frontend call: `refreshComboOptionsFromDefs`
        // skips a dynamic (function) option source and writes the same values
        // `/object_info` just published.
        const rebuilt = refreshComboOptionsFromDefs(
          node,
          defsByType,
          type,
          undefined,
          mergedInputsFor(def, mergedCache, type),
          // #1193 — the same object, so a combo this file could not rebuild is counted
          // into `combosSkipped` at the widget that was skipped rather than inferred
          // later from a total.
          stats,
        );
        if (stats) {
          stats.nodesSwept = (stats.nodesSwept ?? 0) + 1;
          stats.combosRebuilt = (stats.combosRebuilt ?? 0) + rebuilt;
        }
        // Stamp only onto a TYPE-SPECIFIC constructor (already carries nodeData
        // for this type) — never onto a shared generic/unknown fallback class,
        // which would corrupt every other unknown node.
        const ctor = node.constructor;
        if (ctor && ctor.nodeData) {
          try {
            ctor.nodeData = def;
          } catch {
            /* frozen / non-writable — skip */
          }
        }
        if (reconcileUnknownWidgetNames(node, def)) repaired++;
      }
    }
    // #1193 — the LAST statement inside the try, so `completed` means every graph was
    // walked to the end. The sweep is best-effort and swallows its own throw below; a
    // caller that treats a PARTIAL sweep as authoritative would be trusting combo lists
    // that were never rebuilt. Set here, the flag cannot say "yes" for a sweep that
    // stopped early — and stays absent, which is neither yes nor no, when it did.
    if (stats) stats.completed = true;
  } catch {
    /* best-effort sweep */
  }
  return repaired;
}
