// A registry-installed pack failed to update with
//
//   ERROR: An error occurred while updating 'comfyui-h3-prompt-creator':
//   Path not found: /mnt/data/comfyui/custom_nodes/comfyui-h3-prompt-creator
//   (res.result=False, res.action=update-git)
//
// while that folder existed. The cause is the request, not the Manager.
//
// ComfyUI-Manager does not read an update's version as a target. Its own model
// says so — `UpdatePackParams.node_ver: "Current version of the node package"`,
// and its update-all fills it with `active_nodes[k][0]` — and `unified_update`
// dispatches on it (comfyui_manager/glob/manager_core.py, tag 4.6; the released
// 3.40 `glob/manager_core.py` is the same):
//
//   if version_spec == 'nightly':  repo_update(active_nodes[id][1])          # update-git
//   elif version_spec == 'unknown': repo_update(unknown_active_nodes[id][1]) # update-git
//   else:                           cnr_switch_version(id)                   # registry
//
//   def repo_update(self, repo_path, ...):
//       result = ManagedResult('update-git')
//       if not os.path.exists(os.path.join(repo_path, '.git')):
//           return result.fail(f'Path not found: {repo_path}')
//
// The panel sent the caller's `version: "nightly"` there. For a registry zip
// (a `.tracking` file, no `.git`) that selects the git branch, whose first act
// is to look for `<pack dir>/.git` and report the PACK DIR as not found.
//
// These tests model that dispatch (FakeManager below) and drive the shipped
// graph_update_node against it. Nothing here talks to a real Manager: updating
// a pack mutates an installed package, and the dispatch is small enough to
// model exactly.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  assertBatchOk,
  classifyUpdateOutcome,
  dialectRetryTarget,
  installedPackKind,
  isManagerRouteMissing,
  isManagerUnreachable,
  isMethodNotAllowed,
  legacyUpdateBody,
  parseInstalled,
  resolveInstalledUpdateId,
  resolveInstalledUpdateTarget,
  taskFailureReason,
  updateVersionForInstalled,
} from "../../web/js/lib/manager-install.js";
import { isGenericManagerUpdateError } from "../../web/js/lib/manager-update-traceback.js";

const PANEL_JS = fileURLToPath(new URL("../../web/js/comfyui-mcp-panel.js", import.meta.url));

// The installed list as `identify_node_pack_from_path` builds it:
//   registry zip → (module, cnr version, cnr id, None)
//   git checkout → (module, commit hash, cnr id | '', github id)
const REGISTRY_PACK = "comfyui-h3-prompt-creator";
const NIGHTLY_PACK = "ComfyUI-WanVideoWrapper";
const UNLISTED_PACK = "my-private-nodes";
const INSTALLED = {
  [REGISTRY_PACK]: { ver: "1.0.3", cnr_id: REGISTRY_PACK, aux_id: null, enabled: true },
  [NIGHTLY_PACK]: {
    ver: "9f1c2a7d5b3e4f60718293a4b5c6d7e8f9012345",
    cnr_id: "comfyui-wanvideowrapper",
    aux_id: "kijai/ComfyUI-WanVideoWrapper",
    enabled: true,
  },
  [UNLISTED_PACK]: {
    ver: "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567",
    cnr_id: "",
    aux_id: "someone/my-private-nodes",
    enabled: true,
  },
};

/** What is on the fake disk: Manager's active key → folder + whether it has `.git`. */
const DISK = {
  [REGISTRY_PACK]: { dir: `/mnt/data/comfyui/custom_nodes/${REGISTRY_PACK}`, git: false },
  "comfyui-wanvideowrapper": { dir: `/mnt/data/comfyui/custom_nodes/${NIGHTLY_PACK}`, git: true },
};

/** `unified_update`'s dispatch and `repo_update`'s guard, and nothing else. */
function unifiedUpdate(nodeName, nodeVer) {
  const pack = DISK[nodeName];
  if (nodeVer === "nightly" || nodeVer === "unknown") {
    if (!pack.git) {
      return { result: false, action: "update-git", msg: `Path not found: ${pack.dir}` };
    }
    return { result: true, action: "update-git" };
  }
  return { result: true, action: "switch-cnr" };
}

function taskItem(ui_id, res) {
  return res.result
    ? { ui_id, kind: "update", result: "success", status: { status_str: "success", completed: true, messages: [] } }
    : { ui_id, kind: "update", result: "error", status: { status_str: "error", completed: true, messages: [res.msg] } };
}

/** The three update routes, each recording what arrived and how Manager would
 *  dispatch it. `dialect` picks which routes this backend serves. */
function fakeManager() {
  const requests = [];
  let last = null;
  const run = (route, nodeName, nodeVer) => {
    last = unifiedUpdate(nodeName, nodeVer);
    requests.push({ route, nodeName, nodeVer, action: last.action, result: last.result });
  };
  return {
    requests,
    managerV2: async (route, { body } = {}) => {
      if (route === "manager/queue/task") run(route, body.params.node_name, body.params.node_ver);
      if (route === "manager/queue/batch") {
        for (const item of body.update) run(route, item.id, item.version);
      }
      return {};
    },
    managerCall: async (route, { body } = {}) => {
      if (route === "manager/queue/update") run(route, body.id, body.version);
      return {};
    },
    waitForUpdateResult: async (ui_id) => ({
      item: taskItem(ui_id, last),
      status: { total_count: 1, done_count: 1, is_processing: false },
    }),
  };
}

function buildGraphUpdateNode({ dialect, manager }) {
  const src = readFileSync(PANEL_JS, "utf8");
  const method = src.match(
    /async graph_update_node\(\{ id, version, channel, mode \}\) \{[\s\S]*?\n  \},\r?\n/,
  );
  assert.ok(method, "graph_update_node not found in the shipped source");
  const deps = {
    resolveManagerUpdateTarget: async (requested) => resolveInstalledUpdateTarget(requested, INSTALLED),
    updateVersionForInstalled,
    detectManagerDialect: async () => dialect,
    crypto: { randomUUID: () => "u-route" },
    api: { clientId: "c-route" },
    legacyUpdateBody,
    managerCall: manager.managerCall,
    managerV2: manager.managerV2,
    isMethodNotAllowed,
    assertBatchOk,
    isManagerUnreachable,
    isManagerRouteMissing,
    dialectRetryTarget,
    noteManagerDialectDowngrade: () => {},
    reProbeManagerDialect: async () => dialect,
    waitForUpdateResult: manager.waitForUpdateResult,
    classifyUpdateOutcome,
    taskFailureReason,
    isGenericManagerUpdateError,
    readUpdateTraceback: async () => null,
  };
  const factory = new Function(
    ...Object.keys(deps),
    `const handlers = { ${method[0]} };\nreturn handlers.graph_update_node;`,
  );
  return factory(...Object.values(deps));
}

// ---------------------------------------------------------------------------
// The model itself: the reported failure is what the dispatch produces
// ---------------------------------------------------------------------------

test("the modelled Manager reproduces the report: nightly on a registry zip is update-git / Path not found", () => {
  const res = unifiedUpdate(REGISTRY_PACK, "nightly");
  assert.equal(res.action, "update-git");
  assert.equal(res.result, false);
  assert.equal(res.msg, `Path not found: /mnt/data/comfyui/custom_nodes/${REGISTRY_PACK}`);
});

// ---------------------------------------------------------------------------
// Reading the install kind off the installed list
// ---------------------------------------------------------------------------

test("installedPackKind: release version + registry id + no repository is a registry zip", () => {
  const [entry] = parseInstalled({ [REGISTRY_PACK]: INSTALLED[REGISTRY_PACK] });
  assert.equal(installedPackKind(entry), "registry");
});

test("installedPackKind: an aux_id means Manager read a git remote, listed in the registry or not", () => {
  const nodes = parseInstalled(INSTALLED);
  assert.equal(installedPackKind(nodes.find((n) => n.module === NIGHTLY_PACK)), "git");
  assert.equal(installedPackKind(nodes.find((n) => n.module === UNLISTED_PACK)), "git");
});

test("installedPackKind: a missing or contradicting field is 'unknown', never 'registry'", () => {
  const kind = (v) => installedPackKind(parseInstalled({ pack: v })[0]);
  // No version at all (older list shapes).
  assert.equal(kind({ cnr_id: "pack" }), "unknown");
  // Manager's own words for a git checkout, without the aux_id that usually comes with them.
  assert.equal(kind({ ver: "nightly", cnr_id: "pack" }), "unknown");
  assert.equal(kind({ ver: "unknown", cnr_id: "pack" }), "unknown");
  // A commit hash is not a release version.
  assert.equal(kind({ ver: "9f1c2a7d5b3e4f60718293a4b5c6d7e8f9012345", cnr_id: "pack" }), "unknown");
  // No registry id.
  assert.equal(kind({ ver: "1.0.0", cnr_id: "" }), "unknown");
  // Manager flags a folder with neither `.git` nor `.tracking`.
  assert.equal(kind({ ver: "1.0.0", cnr_id: "pack", invalid_installation: true }), "unknown");
  // The legacy array shape carries no version.
  assert.equal(installedPackKind(parseInstalled([{ title: "pack", cnr_id: "pack" }])[0]), "unknown");
  assert.equal(installedPackKind(parseInstalled(["pack"])[0]), "unknown");
  assert.equal(installedPackKind(null), "unknown");
});

test("resolveInstalledUpdateTarget carries the Manager id and the install kind", () => {
  assert.deepEqual(resolveInstalledUpdateTarget(REGISTRY_PACK, INSTALLED), {
    id: REGISTRY_PACK,
    installKind: "registry",
    installedVersion: "1.0.3",
  });
  assert.deepEqual(resolveInstalledUpdateTarget(NIGHTLY_PACK, INSTALLED), {
    id: "comfyui-wanvideowrapper",
    installKind: "git",
    registryId: "comfyui-wanvideowrapper",
  });
  // Manager knows no registry id for this one.
  assert.deepEqual(resolveInstalledUpdateTarget(UNLISTED_PACK, INSTALLED), {
    id: "my-private-nodes",
    installKind: "git",
  });
  assert.equal(resolveInstalledUpdateTarget("not-installed", INSTALLED), null);
});

test("resolveInstalledUpdateId still answers with the id alone", () => {
  assert.equal(resolveInstalledUpdateId(REGISTRY_PACK, INSTALLED), REGISTRY_PACK);
  assert.equal(resolveInstalledUpdateId(NIGHTLY_PACK, INSTALLED), "comfyui-wanvideowrapper");
  assert.equal(resolveInstalledUpdateId("not-installed", INSTALLED), null);
});

// ---------------------------------------------------------------------------
// The version word the request may carry
// ---------------------------------------------------------------------------

test("updateVersionForInstalled: nightly on a registry zip goes down the registry branch, and says so", () => {
  const target = resolveInstalledUpdateTarget(REGISTRY_PACK, INSTALLED);
  const route = updateVersionForInstalled("nightly", target);
  assert.equal(route.version, "latest");
  assert.equal(route.rerouted, true);
  assert.match(route.note, /Comfy Registry install \(v1\.0\.3\)/);
  assert.match(route.note, /NOT as the requested "nightly"/);
  assert.match(route.note, /panel_install_node with version "nightly"/);
});

test("updateVersionForInstalled: nothing else is re-routed", () => {
  const registry = resolveInstalledUpdateTarget(REGISTRY_PACK, INSTALLED);
  const git = resolveInstalledUpdateTarget(NIGHTLY_PACK, INSTALLED);
  // A git checkout asked for nightly is a git pull — exactly what was asked.
  assert.deepEqual(updateVersionForInstalled("nightly", git), { version: "nightly", rerouted: false });
  // "latest" (and the default) already select the registry branch.
  assert.deepEqual(updateVersionForInstalled("latest", registry), { version: "latest", rerouted: false });
  assert.deepEqual(updateVersionForInstalled(undefined, registry), { version: "latest", rerouted: false });
  // Manager looks "nightly" up among the registry's packs, where this one is not.
  const unlisted = resolveInstalledUpdateTarget(UNLISTED_PACK, INSTALLED);
  assert.deepEqual(updateVersionForInstalled("latest", unlisted), { version: "latest", rerouted: false });
  // No evidence about the install → the caller's word stands.
  assert.deepEqual(updateVersionForInstalled("nightly", { id: "pack", installKind: "unknown" }), {
    version: "nightly",
    rerouted: false,
  });
  assert.deepEqual(updateVersionForInstalled("nightly", undefined), { version: "nightly", rerouted: false });
});

test("updateVersionForInstalled: latest on a git checkout is a git pull, and says so", () => {
  const git = resolveInstalledUpdateTarget(NIGHTLY_PACK, INSTALLED);
  for (const requested of ["latest", undefined]) {
    const route = updateVersionForInstalled(requested, git);
    assert.equal(route.version, "nightly");
    assert.equal(route.rerouted, true);
    assert.match(route.note, /is a git checkout, so its update is a git pull/);
  }
});

// ---------------------------------------------------------------------------
// SHIPPED PATH — the real graph_update_node, on every dialect
// ---------------------------------------------------------------------------

for (const [dialect, route] of [
  ["v2", "manager/queue/task"],
  ["v2-batch", "manager/queue/batch"],
  ["legacy", "manager/queue/update"],
]) {
  test(`${dialect}: 'nightly' on a registry-installed pack is updated through the registry, not update-git`, async () => {
    const manager = fakeManager();
    const update = buildGraphUpdateNode({ dialect, manager });

    const result = await update({ id: REGISTRY_PACK, version: "nightly" });

    assert.equal(manager.requests.length, 1);
    assert.deepEqual(manager.requests[0], {
      route,
      nodeName: REGISTRY_PACK,
      nodeVer: "latest",
      action: "switch-cnr",
      result: true,
    });
    assert.equal(result.queued, true);
    assert.equal(result.version, "latest");
    assert.equal(result.requested_version, "nightly");
    assert.equal(result.install_kind, "registry");
    assert.match(result.note, /NOTE: "comfyui-h3-prompt-creator" is a Comfy Registry install/);
    assert.match(result.note, /NOT as the requested "nightly"/);
  });

  test(`${dialect}: the default update of a git checkout is a git update (the panel's own Update button)`, async () => {
    const manager = fakeManager();
    const update = buildGraphUpdateNode({ dialect, manager });

    const result = await update({ id: NIGHTLY_PACK });

    assert.deepEqual(manager.requests, [{
      route,
      nodeName: "comfyui-wanvideowrapper",
      nodeVer: "nightly",
      action: "update-git",
      result: true,
    }]);
    assert.equal(result.version, "nightly");
    assert.equal(result.requested_version, "latest");
    assert.equal(result.install_kind, "git");
  });

  test(`${dialect}: 'nightly' on a git checkout is still a git update`, async () => {
    const manager = fakeManager();
    const update = buildGraphUpdateNode({ dialect, manager });

    const result = await update({ id: NIGHTLY_PACK, version: "nightly" });

    assert.deepEqual(manager.requests[0], {
      route,
      nodeName: "comfyui-wanvideowrapper",
      nodeVer: "nightly",
      action: "update-git",
      result: true,
    });
    assert.equal(result.version, "nightly");
    assert.equal("requested_version" in result, false);
    assert.equal("install_kind" in result, false);
    assert.doesNotMatch(result.note, /Comfy Registry install/);
  });
}

test("v2: the registry update is verified by the task and the result carries the disclosure", async () => {
  const manager = fakeManager();
  const update = buildGraphUpdateNode({ dialect: "v2", manager });
  const result = await update({ id: REGISTRY_PACK, version: "nightly" });
  assert.equal(result.updated, true);
  assert.equal(result.verified, true);
  assert.match(result.note, /^Update applied and VERIFIED/);
  assert.match(result.note, /NOTE: "comfyui-h3-prompt-creator" is a Comfy Registry install \(v1\.0\.3\)/);
});

test("v2: the default version on a registry pack is unchanged and carries no note", async () => {
  const manager = fakeManager();
  const update = buildGraphUpdateNode({ dialect: "v2", manager });
  const result = await update({ id: REGISTRY_PACK });
  assert.equal(manager.requests[0].nodeVer, "latest");
  assert.equal(manager.requests[0].action, "switch-cnr");
  assert.equal(result.updated, true);
  assert.equal("requested_version" in result, false);
  assert.doesNotMatch(result.note, /NOTE:/);
});
