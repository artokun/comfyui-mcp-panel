# DeepSeek Harness in the Agent Panel

DSH runs on the machine hosting the **comfyui-mcp orchestrator**. Update
both the panel and the orchestrator to versions that include DSH. Your
existing provider remains available.

## Connect

1. Follow the [MCP host setup](https://github.com/artokun/comfyui-mcp/blob/main/NATIVE-DSH.md).
   The host needs the official [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
   CLI, a compatible Node version and a configured **acp** profile. For
   npm installs use `npm install -g @deepseek-ai/dsh` on that host.
2. Sign in or configure the provider through DSH. Check the profile with
   `dsh --profile acp --help`. A CLI detected by ComfyUI may belong to
   another machine or account.
3. In the ComfyUI-MCP tab choose **DSH** in the provider picker, connect, and
   select a model. You can save the default model under DSH in Settings.
   The model's available reasoning levels depend on the active provider.

Selecting DSH can start the configured CLI and its plugins. Model discovery
may leave an empty session in the DSH profile. The selected provider may
receive conversation history, tool results, and images. Its usage charges
and data policies apply. Review command details before granting a one-time
permission. **Reject** leaves the command denied.

## Working in a conversation

- Expand **Execution details** to see an intermediate message. The answer
  after a tool runs remains visible separately.
- When DSH reports usage the context ring shows used tokens and capacity
  for the current conversation. Hover over it for the full counts.
- Large images stay in ComfyUI. The model receives a file reference and,
  when supported, a bounded preview. If the preview cannot be sent, the
  file remains usable in the graph. A text-only model cannot inspect pixels.
- A model change can resume the same conversation with different image
  capabilities. Switching providers starts a separate conversation.
- If a request is interrupted, check the queue and history for its prompt
  ID before submitting it again. The adapter does not replay a possibly
  accepted generation. After a disconnect the next message attempts to
  restore the same DSH session.
