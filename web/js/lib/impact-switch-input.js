// A restored ImpactSwitch can have [input1: *, select: INT, sel_mode,
// input2, ...]. Its dynamic input callback reads inputs[1] as the next
// data type, then calls source.connect(slot, source.id, "input1"). With a
// string id this throws after the original wire was removed. Even if the
// self-connect is rejected, the hook can splice input1 out from under
// LiteGraph, leaving the pending replacement on the INT selector instead.
//
// Keep the existing first data socket stable for exactly this synchronous
// edit. LiteGraph still owns both ends, link bookkeeping and validation.
// Forward notifications for every other wire, including the switch outputs.
export function withStableSwitchInput(node, index, edit) {
  if (index !== 0 || (node?.type !== "ImpactSwitch" && node?.comfyClass !== "ImpactSwitch")) {
    return edit();
  }
  const inputs = node.inputs;
  const previous = node.onConnectionsChange;
  if (inputs?.[0]?.name !== "input1" || inputs[0].type !== "*" ||
      inputs[1]?.name !== "select" || !inputs.some((s) => s?.name === "input2") ||
      typeof previous !== "function") {
    return edit();
  }
  const own = Object.getOwnPropertyDescriptor(node, "onConnectionsChange");
  function onChange(direction, slot, connected, link) {
    if (this === node && direction === 1 && slot === 0 &&
        link?.target_slot === 0 && String(link.target_id) === String(node.id)) return;
    return previous.apply(this, arguments);
  }
  Object.defineProperty(node, "onConnectionsChange", {
    configurable: true, writable: true, value: onChange
  });
  try {
    return edit();
  } finally {
    if (own) Object.defineProperty(node, "onConnectionsChange", own);
    else delete node.onConnectionsChange;
  }
}
