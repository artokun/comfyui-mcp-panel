// ImpactSwitch can splice an input out from under LiteGraph during the
// disconnect half of a replacement. The new wire then lands on "select"
// or overwrites the next branch. On a restored wildcard input1 the callback
// can also call source.connect(slot, source.id, "input1") with a string id
// and throw before LiteGraph gets a chance to attach the replacement.
//
// Keep the requested branch in place for this synchronous edit. The last
// empty socket must still call the extension to grow a new input. LiteGraph
// owns both ends, validation and the link store in either case.
const isBranch = (slot) => /^input[1-9]\d*$/.test(slot?.name ?? "");

export function withStableSwitchInput(node, index, edit) {
  if (node?.type !== "ImpactSwitch" && node?.comfyClass !== "ImpactSwitch") return edit();
  const inputs = node.inputs;
  const input = inputs?.[index];
  const previous = node.onConnectionsChange;
  if (!isBranch(input) || typeof previous !== "function") return edit();
  if (input.link == null && !inputs.slice(index + 1).some(isBranch)) return edit();

  const own = Object.getOwnPropertyDescriptor(node, "onConnectionsChange");
  function onChange(direction, slot, connected, link) {
    if (this === node && direction === 1 && slot === index &&
        link?.target_slot === index && String(link.target_id) === String(node.id)) return;
    return previous.apply(this, arguments);
  }
  Object.defineProperty(node, "onConnectionsChange", {
    configurable: own?.configurable ?? true, writable: true, value: onChange,
  });
  try {
    return edit();
  } finally {
    if (own) Object.defineProperty(node, "onConnectionsChange", own);
    else delete node.onConnectionsChange;
  }
}
