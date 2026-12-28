/**
 * MockBridge — a scriptable, agent-free fake of the panel orchestrator ("bridge").
 *
 * The real Agent panel connects to a bridge WebSocket that fronts a Claude/Codex
 * agent. Those backends need auth, cost money, and are non-deterministic, so the
 * Tier 1 suite points the panel at THIS instead. It speaks exactly the frame
 * shapes the panel's `createBridgeClient` expects (see
 * web/js/comfyui-mcp-panel.js ~line 3412 onward).
 *
 * Frames the panel RECEIVES (server -> client) that we emit:
 *   - { type: "models", models: [{value,displayName,description?}], current?, backend? }
 *       The HANDSHAKE — receiving this is the ONLY thing that flips the panel's
 *       status pill to "connected".
 *   - { type: "commands", commands: [...] }                slash-command catalog
 *   - { type: "agent_status", context_pct?, cost_usd?, model? }
 *   - { type: "ack", kind: "ready"|"working"|"seen"|..., mid? }
 *   - { type: "say", text, id?, streamed? }                committed reply
 *   - { type: "stream", phase: "think"|"text"|"end", id, delta? }  live deltas
 *   - { type: "turn", state: "working"|"done" }            turn lifecycle
 *
 * Frames the panel SENDS (client -> server) that we parse:
 *   - { type: "hello", tab_id, title, resume? }            on connect
 *   - { type: "user_message", text, context?, images?, mid? }
 *   - { type: "title" | "set_options" | "interrupt" | ... }  control frames
 *   - { rid, ok, result|error }                            command replies
 *   - { type: "civitai_request", cid, op, ... }            the CivitAI tab; answered
 *       { civitai_request_ack, cid } and { civitai_request_result, cid, ok, ... } once a
 *       spec called onCivitai(). Without that it is ignored, as an older bridge does.
 */
import type { AddressInfo } from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'

export interface MockModel {
  value: string
  displayName: string
  description?: string
  supportedEffortLevels?: string[]
}

export interface MockBridgeOptions {
  /** TCP port to bind. Default 0 = let the OS pick a free port (recommended for
   *  parallel tests — read the real port via `mockBridge.url`). */
  port?: number
  /** Model catalog sent on the handshake. */
  models?: MockModel[]
  /** Backend id reported on the handshake (for example "claude", "codex", or "grok"). */
  backend?: string
  /** Slash-command catalog sent on the handshake. */
  commands?: unknown[]
  /** Optional greeting `say` painted as an agent bubble right after handshake. */
  greeting?: string | null
  /** Auto-emit `ack { kind:"ready" }` after the handshake (default true). */
  ackReady?: boolean
  /** Auto-emit `ack { kind:"working", mid }` on every received user_message so
   *  the panel's 7s delivery timer is cancelled (default true). */
  autoAckWorking?: boolean
  /** Auto-respond to graph command requests ({rid,cmd}) with a generic ok reply
   *  so the panel never hangs awaiting a tool result (default true). */
  autoReplyCommands?: boolean
}

export interface UserMessage {
  text: string
  mid?: string
  context?: unknown
  images?: unknown[]
  raw: Record<string, unknown>
}

const DEFAULT_MODELS: MockModel[] = [
  { value: 'claude-mock-sonnet', displayName: 'Mock Sonnet', description: 'test' },
  { value: 'claude-mock-opus', displayName: 'Mock Opus', supportedEffortLevels: ['low', 'high'] }
]

type UserMessageCb = (msg: UserMessage) => void
type FrameCb = (frame: Record<string, unknown>) => void

export interface CivitaiFrame extends Record<string, unknown> {
  op: string
  call?: string
  input?: any
  attempt?: string
  address?: string
}
/** The fields of the result, or { code } for a refusal. */
type CivitaiCb = (frame: CivitaiFrame) => Record<string, unknown> | Promise<Record<string, unknown>>

export class MockBridge {
  private wss: WebSocketServer | null = null
  private readonly opts: Required<Omit<MockBridgeOptions, 'greeting'>> & {
    greeting: string | null
  }
  private readonly sockets = new Set<WebSocket>()
  private connectionsAccepted = 0
  private readonly userMessageCbs = new Set<UserMessageCb>()
  private readonly frameCbs = new Set<FrameCb>()
  private civitaiCb: CivitaiCb | null = null
  private readonly userMessages: UserMessage[] = []
  private readonly userMessageWaiters: Array<(m: UserMessage) => void> = []
  /** Commands that change WHICH workflow is active, so a cached identity for the
   *  outgoing one must not survive them. All are exempt from the workflow fence,
   *  so they need no stamp of their own. */
  private static readonly WORKFLOW_REPOINTING_COMMANDS = new Set([
    'workflow_new',
    'workflow_open',
    'workflow_close'
  ])
  private streamSeq = 0
  /** #793 — the active canvas's workflow-instance uuid, learned once per page
   *  and reused. Cleared by `forgetWorkflowUuid()` when a spec deliberately
   *  changes which workflow is active. */
  private workflowUuid: string | null = null
  /** In-flight identity lookup, so two commands racing the first send do not
   *  each probe (codex). */
  private workflowUuidInFlight: Promise<string | null> | null = null

  constructor(options: MockBridgeOptions = {}) {
    this.opts = {
      port: options.port ?? 0,
      models: options.models ?? DEFAULT_MODELS,
      backend: options.backend ?? 'claude',
      commands: options.commands ?? [
        { cmd: '/compact', description: 'Compact the conversation' }
      ],
      greeting: options.greeting ?? 'Panel agent ready.',
      ackReady: options.ackReady ?? true,
      autoAckWorking: options.autoAckWorking ?? true,
      autoReplyCommands: options.autoReplyCommands ?? true
    }
  }

  /** Start listening. Resolves once the server is bound. */
  async start(): Promise<this> {
    if (this.wss) return this
    await new Promise<void>((resolve, reject) => {
      const wss = new WebSocketServer({ port: this.opts.port, host: '127.0.0.1' })
      wss.on('listening', () => resolve())
      wss.on('error', reject)
      wss.on('connection', (sock) => this.handleConnection(sock))
      this.wss = wss
    })
    return this
  }

  /** The ws:// URL the panel should connect to (host:port actually bound). */
  get url(): string {
    const addr = this.wss?.address() as AddressInfo | null
    if (!addr) throw new Error('MockBridge not started')
    return `ws://127.0.0.1:${addr.port}`
  }

  get port(): number {
    const addr = this.wss?.address() as AddressInfo | null
    if (!addr) throw new Error('MockBridge not started')
    return addr.port
  }

  /** How many WebSocket connections this bridge has ACCEPTED since `start()`.
   *
   *  #654 turns on a distinction the status pill cannot make: a tab that
   *  RE-ADVERTISED on its live socket vs. one whose socket dropped and dialled
   *  back. Both end at "connected" with a fresh hello on the wire, and only the
   *  first is what a ComfyUI restart under a surviving orchestrator produces. */
  get connectionsOpened(): number {
    return this.connectionsAccepted
  }

  private handleConnection(sock: WebSocket) {
    this.connectionsAccepted += 1
    this.sockets.add(sock)
    sock.on('close', () => this.sockets.delete(sock))
    sock.on('message', (data) => {
      let frame: Record<string, unknown>
      try {
        frame = JSON.parse(data.toString())
      } catch {
        return
      }
      for (const cb of this.frameCbs) cb(frame)

      if (frame.type === 'hello') {
        this.sendHandshake(sock)
        return
      }
      if (frame.type === 'civitai_request') {
        if (this.civitaiCb) void this.answerCivitai(frame as CivitaiFrame, this.civitaiCb, sock)
        return
      }
      if (frame.type === 'user_message') {
        const msg: UserMessage = {
          text: typeof frame.text === 'string' ? frame.text : '',
          mid: typeof frame.mid === 'string' ? frame.mid : undefined,
          context: frame.context,
          images: Array.isArray(frame.images) ? frame.images : undefined,
          raw: frame
        }
        this.userMessages.push(msg)
        if (this.opts.autoAckWorking && msg.mid) this.ack(msg.mid, 'working')
        for (const cb of this.userMessageCbs) cb(msg)
        const waiter = this.userMessageWaiters.shift()
        if (waiter) waiter(msg)
        return
      }
      // Graph command request: { rid, cmd, ... } -> reply { rid, ok, result }.
      if (
        this.opts.autoReplyCommands &&
        typeof frame.rid === 'string' &&
        typeof frame.cmd === 'string'
      ) {
        this.send({ rid: frame.rid, ok: true, result: { mock: true } }, sock)
      }
    })
  }

  private async answerCivitai(frame: CivitaiFrame, answer: CivitaiCb, sock: WebSocket) {
    const { cid } = frame
    this.send({ type: 'civitai_request_ack', cid }, sock)
    const result = await answer(frame)
    this.send({ type: 'civitai_request_result', cid, ok: !result.code, ...result }, sock)
  }

  /** The full HELLO handshake the panel expects: models (flips to "connected"),
   *  the command catalog, an agent_status, and optionally a greeting + ready ack. */
  private sendHandshake(sock: WebSocket) {
    this.send(
      {
        type: 'models',
        models: this.opts.models,
        current: this.opts.models[0]?.value,
        backend: this.opts.backend
      },
      sock
    )
    this.send({ type: 'commands', commands: this.opts.commands }, sock)
    this.send({ type: 'agent_status', context_pct: 0.01, cost_usd: 0 }, sock)
    if (this.opts.ackReady) this.send({ type: 'ack', kind: 'ready' }, sock)
    if (this.opts.greeting) {
      this.send({ type: 'say', text: this.opts.greeting }, sock)
    }
  }

  /** Register a callback invoked for every parsed user_message frame. */
  onUserMessage(cb: UserMessageCb): () => void {
    this.userMessageCbs.add(cb)
    return () => this.userMessageCbs.delete(cb)
  }

  /** Register a callback invoked for EVERY parsed inbound frame (debug/control). */
  onFrame(cb: FrameCb): () => void {
    this.frameCbs.add(cb)
    return () => this.frameCbs.delete(cb)
  }

  /** Take the CivitAI tab's sign-in and private calls, or with null be an older bridge. */
  onCivitai(answer: CivitaiCb | null): void {
    this.civitaiCb = answer
  }

  /** Resolve with the NEXT user_message the panel sends. */
  waitForUserMessage(timeoutMs = 10_000): Promise<UserMessage> {
    return new Promise<UserMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.userMessageWaiters.indexOf(wrapped)
        if (i >= 0) this.userMessageWaiters.splice(i, 1)
        reject(new Error('MockBridge.waitForUserMessage timed out'))
      }, timeoutMs)
      const wrapped = (m: UserMessage) => {
        clearTimeout(timer)
        resolve(m)
      }
      this.userMessageWaiters.push(wrapped)
    })
  }

  /** Number of user_messages received so far. */
  get receivedCount(): number {
    return this.userMessages.length
  }

  /** Low-level: send a raw frame to one socket, or broadcast to all. */
  send(frame: Record<string, unknown>, sock?: WebSocket): void {
    const payload = JSON.stringify(frame)
    const targets = sock ? [sock] : [...this.sockets]
    for (const s of targets) {
      if (s.readyState === WebSocket.OPEN) s.send(payload)
    }
  }

  /** Mark the turn as in-flight: { type:"turn", state:"working" }. */
  emitWorking(): void {
    this.send({ type: 'turn', state: 'working' })
  }

  /** Alias for emitWorking() — start a turn. */
  startTurn(): void {
    this.emitWorking()
  }

  /** Mark the turn finished: { type:"turn", state:"done" }. */
  turnDone(): void {
    this.send({ type: 'turn', state: 'done' })
  }

  /** Structured ack ({ type:"ack", kind, mid }). */
  ack(mid: string, kind: 'working' | 'seen' | 'ready' = 'working'): void {
    this.send({ type: 'ack', kind, mid })
  }

  /** "seen" ack — the agent dequeued this message (drains a pending bubble). */
  markSeen(mid: string): void {
    this.ack(mid, 'seen')
  }

  /** Commit a non-streamed agent reply. */
  say(text: string, opts: { id?: string; streamed?: boolean } = {}): void {
    this.send({
      type: 'say',
      text,
      ...(opts.id ? { id: opts.id } : {}),
      ...(opts.streamed ? { streamed: true } : {})
    })
  }

  /**
   * Emit a full streamed reply, exactly as the real orchestrator does:
   *   stream(text delta) -> say(streamed) -> stream(end) -> turn(done)
   * Returns the message id used (auto-generated if not supplied).
   */
  replyStreamed(text: string, opts: { id?: string } = {}): string {
    const id = opts.id ?? `mock-${Date.now().toString(36)}-${++this.streamSeq}`
    this.send({ type: 'stream', phase: 'text', id, delta: text })
    this.send({ type: 'say', text, id, streamed: true })
    this.send({ type: 'stream', phase: 'end', id })
    this.send({ type: 'turn', state: 'done' })
    return id
  }

  /**
   * Drive a graph command the way the real orchestrator does: send
   * { rid, cmd, ...args } to the panel and resolve with the panel's reply frame
   * ({ rid, ok, result } | { rid, ok:false, error }). Used by the connect-matcher
   * suite to exercise GRAPH_TOOL_EXECUTORS against the live LiteGraph graph.
   */
  /**
   * Send one command frame and resolve with the panel's reply. Internal: does
   * NOT stamp, so the identity probe below can use it without recursing.
   */
  private sendCommand(
    cmd: string,
    args: Record<string, unknown> = {},
    timeoutMs = 10_000
  ): Promise<{ rid: string; ok: boolean; result?: any; error?: string }> {
    const rid = `cmd-${Date.now().toString(36)}-${++this.streamSeq}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off()
        reject(new Error(`MockBridge.command("${cmd}") timed out`))
      }, timeoutMs)
      const off = this.onFrame((frame) => {
        if (frame.rid === rid && (frame.ok !== undefined || frame.error !== undefined)) {
          clearTimeout(timer)
          off()
          resolve(frame as { rid: string; ok: boolean; result?: any; error?: string })
        }
      })
      this.send({ rid, cmd, ...args })
    })
  }

  /**
   * The active canvas's workflow-instance uuid, learned from the panel itself.
   *
   * #793 — `workflow_list` is the right source and the only one that always
   * works: it reports `active.workflow_uuid`, and it is deliberately EXEMPT
   * from the very fence we are trying to satisfy (#759/#932 — it is the
   * orchestrator's own recovery probe, so fencing it would make the repair
   * require the fence to be already correct). That is why the harness can read
   * identity even from a wedged session, and why this needs no new panel API.
   *
   * Cached: the uuid is per workflow INSTANCE, so re-reading it before every
   * command would double the frame count for no gain. A spec that switches or
   * creates a workflow calls `forgetWorkflowUuid()`.
   */
  async activeWorkflowUuid(): Promise<string | null> {
    if (this.workflowUuid) return this.workflowUuid
    // SINGLE-FLIGHT (codex): `command()` is async before it sends, so two
    // commands issued together both reach here with an empty cache. Sharing the
    // probe keeps it to one round trip and, more importantly, keeps them from
    // resolving against two different reads.
    if (!this.workflowUuidInFlight) {
      this.workflowUuidInFlight = this.sendCommand('workflow_list', {})
        .then((reply) => {
          const uuid = (reply as any)?.result?.active?.workflow_uuid
          this.workflowUuid = typeof uuid === 'string' && uuid ? uuid : null
          return this.workflowUuid
        })
        .finally(() => {
          this.workflowUuidInFlight = null
        })
    }
    return this.workflowUuidInFlight
  }

  /** Drop the cached uuid — call after a spec switches or creates a workflow.
   *  Rarely needed by hand: the commands that re-point the active workflow
   *  invalidate it themselves (see WORKFLOW_REPOINTING_COMMANDS). */
  forgetWorkflowUuid(): void {
    this.workflowUuid = null
    this.workflowUuidInFlight = null
  }

  /**
   * Drive a graph command the way the real orchestrator does: send
   * { rid, cmd, workflow_uuid, ...args } to the panel and resolve with the
   * panel's reply frame ({ rid, ok, result } | { rid, ok:false, error }).
   *
   * #793 — THE STAMP IS WHY THIS SUITE WORKS. The panel advertises the
   * workflow-stamp capability, so the #718 fence refuses any active-canvas
   * MUTATION that arrives without one — correctly: an unstamped mutation is
   * indistinguishable from one issued for a workflow the user has since
   * switched away from. The harness never learned to stamp, so every
   * graph-mutating spec was refused before it reached its executor and the
   * suite silently stopped covering the thing it exists to cover.
   *
   * A caller that passes `workflow_uuid` explicitly keeps it verbatim — a spec
   * testing the FENCE ITSELF needs to send a stale one, or none (pass
   * `workflow_uuid: undefined`), and must not have this quietly repair it.
   */
  async command(
    cmd: string,
    args: Record<string, unknown> = {},
    timeoutMs = 10_000
  ): Promise<{ rid: string; ok: boolean; result?: any; error?: string }> {
    if (Object.prototype.hasOwnProperty.call(args, 'workflow_uuid')) {
      const { workflow_uuid: explicit, ...rest } = args
      return this.sendCommand(cmd, explicit == null ? rest : args, timeoutMs)
    }
    // A command that RE-POINTS the active workflow invalidates the cache before
    // it runs, not after (codex): otherwise it stamps itself with the identity of
    // the workflow it is about to leave, and the next command inherits a uuid for
    // a canvas that is no longer active. These are all fence-exempt, so sending
    // them unstamped is exactly what the orchestrator does.
    if (MockBridge.WORKFLOW_REPOINTING_COMMANDS.has(cmd)) {
      this.forgetWorkflowUuid()
      const reply = await this.sendCommand(cmd, args, timeoutMs)
      this.forgetWorkflowUuid()
      return reply
    }
    const uuid = await this.activeWorkflowUuid()
    return this.sendCommand(cmd, uuid ? { ...args, workflow_uuid: uuid } : args, timeoutMs)
  }
  /** Simulate a transient transport drop while the bridge keeps listening. */
  disconnectClients(): void {
    for (const socket of this.sockets) socket.terminate()
  }

  /** Close all sockets and the server. */
  async close(): Promise<void> {
    for (const s of this.sockets) {
      try {
        s.close()
      } catch {
        // already closing
      }
    }
    this.sockets.clear()
    const wss = this.wss
    this.wss = null
    if (!wss) return
    await new Promise<void>((resolve) => wss.close(() => resolve()))
  }
}
