// Which composer keystrokes must not reach ComfyUI's own keybindings.
//
// ComfyUI's frontend handles shortcuts with a bubble-phase `keydown` listener on
// `window` (GraphView.vue → keybindingService.keybindHandler). It ignores a
// keystroke typed into a text field only when that keystroke has NO modifier
// (`KeyComboImpl.isReservedByTextInput`), so a modified one typed in the chat
// composer still runs its command:
//
//   Ctrl/Cmd+Enter        → Comfy.QueuePrompt       (queue the workflow)
//   Ctrl/Cmd+Shift+Enter  → Comfy.QueuePromptFront  (queue it at the front)
//
// People who send chat messages with Ctrl+Enter out of habit therefore got a
// render they never asked for with every message, and from their side it looked
// like the agent had started it (comfyui-mcp-panel#2325). Same class of leak as
// the composer paste reaching core's paste-to-canvas handler (#384, fixed #446).
//
// Enter is the composer's own key under every modifier: plain Enter sends,
// Shift+Enter is a newline, and the modified forms are "send" by habit. None of
// them is ever a request to queue the graph. Other shortcuts are left alone on
// purpose — Ctrl+S while the caret is in the chat still saves the workflow.

/** Should this composer keydown be kept from bubbling to ComfyUI's keybindings? */
export function composerOwnsKey(ev) {
  return ev?.key === "Enter";
}
