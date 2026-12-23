/**
 * PanelPage — page object for the ComfyUI Agent Panel sidebar extension.
 *
 * Mirrors comfyui_frontend's ComfyPage: it owns the panel's selectors and the
 * user-flow helpers (open the sidebar, point at a bridge, connect, send a
 * message, read replies). Selectors are centralized here so a class rename in
 * web/js/comfyui-mcp-panel.js only needs fixing in one place.
 *
 * Selector reference (from web/js/comfyui-mcp-panel.js):
 *   - sidebar tab id .............. "comfyui-mcp.agent"  (data-testid or class
 *                                    "comfyui-mcp.agent-tab-button")
 *   - panel root .................. .cmcp-root
 *   - status button .............. .cmcp-status
 *   - state word ................. .cmcp-status-text (visually hidden when connected)
 *   - status dot .................. .cmcp-dot      (+ .connected / .connecting)
 *   - connection popover .......... .cmcp-conn-pop
 *   - bridge URL input ............ .cmcp-input    (inside .cmcp-advanced)
 *   - Reconnect button ............ .cmcp-btn with text "Reconnect"
 *   - composer input (textarea) ... .cmcp-composer-input
 *   - send button ................. button[type=submit] in .cmcp-composer
 *   - agent reply bubble .......... .cmcp-bubble.agent
 *   - user bubble ................. .cmcp-bubble.user
 *   - pending tray ................ .cmcp-tray  /  .cmcp-pending-item
 *
 * localStorage keys (read by the panel at build time):
 *   - comfyui-mcp.panel.bridgeUrl    bridge ws URL
 *   - comfyui-mcp.panel.autoConnect  sticky auto-connect ("1" to enable)
 *   - comfyui-mcp.panel.backend      selected backend ("claude"|"codex")
 */
import type { Locator, Page } from '@playwright/test'
import { expect } from '@playwright/test'

const SIDEBAR_TAB_ID = 'comfyui-mcp.agent'

export type PanelStatus = 'connected' | 'connecting' | 'disconnected' | string

export class PanelPage {
  readonly root: Locator
  readonly statusPill: Locator
  readonly statusText: Locator
  readonly statusDot: Locator
  readonly connectionPopover: Locator
  readonly bridgeUrlInput: Locator
  readonly reconnectButton: Locator
  readonly connectButton: Locator
  readonly disconnectButton: Locator
  readonly composerInput: Locator
  readonly sendButton: Locator
  readonly agentBubbles: Locator
  readonly userBubbles: Locator
  readonly streamingBubble: Locator
  readonly pendingTray: Locator
  readonly pendingItems: Locator

  constructor(public readonly page: Page) {
    this.root = page.locator('.cmcp-root')
    this.statusPill = this.root.locator('.cmcp-status')
    this.statusText = this.root.locator('.cmcp-status-text')
    this.statusDot = this.statusPill.locator('.cmcp-dot')
    this.connectionPopover = this.root.locator('.cmcp-conn-pop')
    this.bridgeUrlInput = this.connectionPopover.locator('.cmcp-advanced input.cmcp-input[id$="-url"]')
    this.reconnectButton = this.connectionPopover.getByRole('button', {
      name: 'Reconnect'
    })
    this.connectButton = this.connectionPopover.getByRole('button', {
      name: 'Connect',
      exact: true
    })
    this.disconnectButton = this.connectionPopover.getByRole('button', {
      name: 'Disconnect'
    })
    this.composerInput = this.root.locator('.cmcp-composer-input')
    this.sendButton = this.root.locator('.cmcp-composer button[type="submit"]')
    this.agentBubbles = this.root.locator('.cmcp-bubble.agent')
    this.userBubbles = this.root.locator('.cmcp-bubble.user')
    this.streamingBubble = this.root.locator('.cmcp-bubble.agent.streaming')
    this.pendingTray = this.root.locator('.cmcp-tray')
    this.pendingItems = this.root.locator('.cmcp-pending-item')
  }

  /**
   * Navigate to ComfyUI and wait for the frontend to be ready, then neutralize
   * sticky auto-connect so the panel never spawns a REAL orchestrator via the
   * /connect route — Tier 1 connects only to the MockBridge, explicitly.
   */
  async goto(): Promise<void> {
    await this.page.goto('/')
    await this.page.waitForFunction(
      () => {
        const w = window as unknown as {
          comfyAPI?: { app?: { app?: { extensionManager?: unknown } } }
          app?: { extensionManager?: unknown }
        }
        const app = w.comfyAPI?.app?.app || w.app
        return !!(app && app.extensionManager)
      },
      undefined,
      { timeout: 30_000 }
    )
    await this.page.evaluate(() => {
      try {
        localStorage.setItem('comfyui-mcp.panel.autoConnect', '0')
        localStorage.setItem('comfyui-mcp.panel.backend', 'claude')
      } catch {
        // private mode / storage disabled — tests set the URL another way
      }
    })
  }

  /**
   * Open the Agent sidebar tab. Tries the real user path (clicking the tab
   * button — the pi-comments icon), then falls back to the extension manager
   * API the panel itself uses (the tab id contains a dot, which makes the
   * generated CSS class awkward to target).
   */
  async openSidebar(): Promise<void> {
    if (await this.root.isVisible().catch(() => false)) return
    // The tab registers a beat after window.app is ready — wait for the button.
    const tabButton = this.page.locator(
      `[data-testid="${SIDEBAR_TAB_ID}-tab-button"], [class~="${SIDEBAR_TAB_ID}-tab-button"]`
    )
    await tabButton
      .first()
    // 8s, not 30s (#847): the per-test timeout is also 30_000, so a 30s wait here
    // consumes the entire budget and the programmatic fallback below can never
    // run — it is dead code by construction, and the spec dies with an opaque
    // 'Test timeout of 30000ms exceeded' instead of saying what never appeared.
      .waitFor({ state: 'visible', timeout: 8_000 })
      .catch(() => {})

    if (await tabButton.count()) {
      await tabButton.first().click().catch(() => {})
    } else {
      await this.activateSidebarProgrammatically()
    }

    // If the click didn't mount the panel, fall back to the extension manager.
    try {
      await this.root.waitFor({ state: 'visible', timeout: 8_000 })
    } catch {
      await this.activateSidebarProgrammatically()
      try {
        await this.root.waitFor({ state: 'visible', timeout: 8_000 })
      } catch (err) {
        // #847 — the panel not mounting AT ALL has one cause that costs hours to
        // find, because the symptom is a bare timeout: a spec that routes
        // `comfyui-mcp-panel.js` from the checked-out tree while ComfyUI still
        // serves its `./lib/*` imports from a DIFFERENT checkout. The panel then
        // fails to import and nothing renders. Common when running from a git
        // worktree. Say so rather than let the next person bisect it.
        throw new Error(
          'The Agent panel never mounted (.cmcp-root not visible). Check the browser ' +
            'console for a module-load error: if this spec routes the panel source from ' +
            'this checkout, ComfyUI must be serving the SAME commit — its custom_nodes ' +
            'copy provides the ./lib/* imports, and a version mismatch there fails the ' +
            'import silently. Original: ' + (err instanceof Error ? err.message : String(err))
        )
      }
    }
  }

  private async activateSidebarProgrammatically(): Promise<void> {
    await this.page.evaluate((tabId) => {
      const w = window as unknown as {
        comfyAPI?: { app?: { app?: Record<string, unknown> } }
        app?: Record<string, unknown>
      }
      const app = (w.comfyAPI?.app?.app || w.app) as
        | { extensionManager?: Record<string, unknown> }
        | undefined
      const em = app?.extensionManager as
        | {
            setActiveSidebarTab?: (id: string) => void
            toggleSidebarTab?: (id: string) => void
          }
        | undefined
      if (!em) return
      em.setActiveSidebarTab?.(tabId)
      em.toggleSidebarTab?.(tabId)
    }, SIDEBAR_TAB_ID)
  }

  /**
   * Point the panel at a bridge URL. The panel resolves its initial URL from
   * ComfyUI's SERVER-side setting (`comfyui-mcp.bridgeUrl.single`) and
   * deliberately ignores localStorage, so the only reliable agent-free path is
   * the UI one: connect() expands the Advanced section, fills the visible
   * Bridge URL field, and clicks Reconnect. This method just records the URL
   * for connect() to use.
   */
  private pendingBridgeUrl: string | null = null

  /**
   * Records the url ONLY — nothing is applied until `connect()` runs, which is
   * the sole consumer of `pendingBridgeUrl`. A spec that sets a url here and then
   * drives the connection some other way (e.g. clicking the real Connect button)
   * gets NO override: the panel dials its default `ws://127.0.0.1:9199`. On a dev
   * box with a real orchestrator there that still connects, so the spec passes
   * while talking to the developer's own orchestrator instead of the MockBridge —
   * exactly how external-orchestrator.spec.ts was green until :9180 went quiet
   * (#847). To configure the url outside `connect()`, write the SETTING
   * `comfyui-mcp.bridgeUrl.single` AFTER mount (panel setting registration
   * clobbers a pre-mount write, and loadBridgeUrl() ignores localStorage).
   */
  async setBridgeUrl(url: string): Promise<void> {
    this.pendingBridgeUrl = url
  }

  /**
   * Open the connection settings popover, apply the pending bridge URL via the
   * Advanced field, and click Reconnect — which calls the bridge client's
   * setUrl(urlInput.value) -> connect(). This is the agent-free connect path:
   * it does NOT POST /connect (which would start a real backend). Waits for the
   * handshake (status "connected").
   */
  async connect(): Promise<void> {
    await this.openConnectionSettings()
    if (this.pendingBridgeUrl !== null) {
      // The popover re-renders while it settles (backend chips / status text),
      // which detaches nodes mid-click and makes the expand-Advanced → fill →
      // click sequence racy. Set the URL and fire Reconnect atomically in one
      // JS task against the LIVE nodes — same input, same real click handler.
      await this.page.evaluate((u) => {
        const pop = document.querySelector('.cmcp-root .cmcp-conn-pop')
        // The pairing-code field also uses cmcp-input and appears first.
        // Filling it would silently dial the user's default orchestrator.
        const input = pop?.querySelector<HTMLInputElement>('.cmcp-advanced input.cmcp-input[id$="-url"]')
        const rec = Array.from(pop?.querySelectorAll('button') ?? []).find(
          (b) => b.textContent?.trim() === 'Reconnect'
        )
        if (!input || !rec) throw new Error('connection popover not ready')
        input.value = u
        rec.click()
      }, this.pendingBridgeUrl)
    } else {
      await this.reconnectButton.click()
    }
    await this.waitForStatus('connected')
    // The connection popover stays open after Connect (dropdown semantics from
    // #116/#117) and covers the toolbar — dismiss it so tests can click on.
    await this.page.keyboard.press('Escape')
    await this.connectionPopover.waitFor({ state: 'hidden' }).catch(() => {})
  }

  async openConnectionSettings(): Promise<void> {
    if (!(await this.connectionPopover.isVisible().catch(() => false))) {
      await this.statusPill.click()
    }
    await this.connectionPopover.waitFor({ state: 'visible' })
  }

  /** Current connection state word in the header. */
  async status(): Promise<PanelStatus> {
    return (await this.statusText.textContent() ?? '').trim().toLowerCase()
  }

  async waitForStatus(state: PanelStatus, timeout = 20_000): Promise<void> {
    // A substring match for 'connected' also accepts 'disconnected'.
    await expect(this.statusText).toHaveText(state, { timeout })
  }

  /** Type a message into the composer and submit it (Enter). */
  async sendMessage(text: string): Promise<void> {
    await this.composerInput.click()
    await this.composerInput.fill(text)
    await this.composerInput.press('Enter')
  }

  /** Text of the last agent reply bubble. */
  async lastAgentReply(): Promise<string> {
    const last = this.agentBubbles.last()
    await last.waitFor({ state: 'visible' })
    return (await last.innerText()).trim()
  }

  /** Number of messages currently waiting in the pending tray. */
  async pendingCount(): Promise<number> {
    if (!(await this.pendingTray.isVisible().catch(() => false))) return 0
    return this.pendingItems.count()
  }

  /** A user bubble for a specific message text (most recent match). */
  userBubble(text: string): Locator {
    return this.userBubbles.filter({ hasText: text }).last()
  }
}
