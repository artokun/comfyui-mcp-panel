// What the empty chat offers, chosen from the graph that is open.

/** "empty" | "broken" (a node type isn't installed) | "ready" */
export function startKind(graph, registered) {
  const nodes = graph?.nodes ?? graph?._nodes ?? [];
  if (!nodes.length) return "empty";
  // Without the registry nothing can be called missing.
  if (registered && nodes.some((n) => n?.type && !(n.type in registered))) return "broken";
  return "ready";
}

/** The backend's one-line "I'm up" greeting. It says nothing the header's
 *  connection dot doesn't, so it must not replace the start screen. The backend
 *  translates it and leaves only the 🟢 and its own name fixed. A longer greeting,
 *  or one with ⚠, tells the reader something and still shows. */
export function isReadyGreeting(text) {
  const line = String(text ?? "").trim();
  return line.startsWith("🟢") && line.includes("comfyui-mcp") && line.length <= 140 && !/[\n⚠]/u.test(line);
}
