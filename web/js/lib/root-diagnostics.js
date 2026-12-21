// Frontend #25380 addresses each diagnostic store by its owning root graph.
// Keep legacy stores intact, including their mutable Pinia methods.
export function diagnosticsForRoot(id, store, app) {
  if (!store) return null;
  const rootId = (app?.rootGraph ?? app?.graph?.rootGraph ?? app?.graph)?.id;
  const read = (method) => {
    if (rootId == null || rootId === "" || typeof store[method] !== "function") return null;
    try {
      return store[method](rootId) ?? null;
    } catch {
      // Keep the scoped projection on read failure. A global websocket event
      // may be from a different workflow, even when node IDs are identical.
      return null;
    }
  };
  if (id === "missingModel" && typeof store.missingModelCandidatesFor === "function") {
    return { missingModelCandidates: read("missingModelCandidatesFor") };
  }
  if (id === "missingMedia" && typeof store.missingMediaCandidatesFor === "function") {
    return { missingMediaCandidates: read("missingMediaCandidatesFor") };
  }
  if (id === "missingNodesError" && typeof store.missingNodesErrorFor === "function") {
    const raw = read("missingNodesErrorFor");
    const nodes = Array.isArray(raw?.nodeTypes) ? raw.nodeTypes : [];
    const visible = read("hasMissingNodes") ?? (nodes.length > 0);
    return {
      hasMissingNodes: visible,
      missingNodeCount: visible ? nodes.length : 0,
      missingNodesError: visible ? raw : null,
    };
  }
  if (id === "executionError" &&
      (typeof store.nodeErrorsFor === "function" || typeof store.executionErrorFor === "function")) {
    return {
      rootScopedDiagnostics: true,
      lastNodeErrors: read("nodeErrorsFor"),
      lastExecutionError: read("executionErrorFor"),
    };
  }
  return store;
}
