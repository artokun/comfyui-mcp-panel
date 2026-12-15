import { expect, test } from './fixtures/panelTest'
import { routeWorktreeSource } from './fixtures/worktreeSource'

test.use({ panelAutostartMcp: true })

test.beforeEach(async ({ context }) => {
  // Serve the panel and its imported modules from the same checkout.
  await routeWorktreeSource(context)
})

test('panel-open autostart asks the companion once and connects after MCP appears', async ({
  page,
  panel,
  mockBridge,
}) => {
  let bridgeRunning = false
  let startCalls = 0

  // These handlers are registered after the fixture's hermetic defaults and
  // therefore narrow this one spec to the autostart behavior under test.
  // A pinned custom URL bypasses launcher startup. Advertise this test's
  // ephemeral bridge only once the mock launcher has actually started it.
  await page.route('**/comfyui_mcp_panel/status*', (route) =>
    route.fulfill({ json: { running: bridgeRunning, bridge_url: bridgeRunning ? mockBridge.url : undefined } })
  )
  await page.route('**/comfyui_mcp_panel/launcher/start*', (route) => {
    startCalls += 1
    bridgeRunning = true
    return route.fulfill({ json: { ok: true, installed: true, running: true, started: true } })
  })
  await page.route('**/comfyui_mcp_panel/launcher/handshake*', (route) =>
    route.fulfill({ json: { ok: true, minimized: false } })
  )
  await panel.goto()
  // goto() seeds the historical sticky-connect key for older specs. Remove it
  // so this connection can only come from the new panel-open autostart path.
  await page.evaluate(() => localStorage.removeItem('comfyui-mcp.panel.autoConnect'))
  await panel.openSidebar()

  await expect.poll(() => startCalls).toBe(1)
  await expect.poll(() => panel.status()).toBe('connected')
})
