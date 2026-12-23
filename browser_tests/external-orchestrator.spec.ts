import { test, expect } from './fixtures/panelTest'

// Use Connect, not PanelPage.connect(), which exercises Advanced → Reconnect.
// Settings can arrive after the first render, while onChange is deliberately
// disarmed. Neither a launcher nor a different live bridge should win that race.
for (const typed of [false, true]) {
  const source = typed ? 'a new Advanced edit ahead of the saved URL' : 'the saved URL during startup'
  test(`Connect uses ${source} without starting an orchestrator`, async ({
    page, panel, mockBridge,
  }) => {
    const unexpected: string[] = []
    await page.routeWebSocket(/^wss?:\/\/(?:localhost|127\.0\.0\.1):(?:9199|9180|9101|19199)(?:\/|$)/, (ws) => {
      unexpected.push(ws.url())
      return ws.close()
    })
    for (const path of ['connect', 'launcher/start']) {
      await page.route(`**/comfyui_mcp_panel/${path}*`, (route) => {
        unexpected.push(route.request().url())
        return route.fulfill({ status: 503, json: { ok: false } })
      })
    }
    await page.route('**/comfyui_mcp_panel/bridge_url*', (route) =>
      route.fulfill({ json: { local_url: 'ws://127.0.0.1:9180' } })
    )
    let greeted = false
    mockBridge.onFrame((frame) => { if (frame.type === 'hello') greeted = true })
    // The panel ignores settings events for its first 2.5 s. On a slow machine this
    // test's change came later than that, so the panel dialled the saved URL at once
    // and there was no Connect button to press. Hold that moment until after the press.
    await page.addInitScript(() => {
      const w = window as unknown as { startupSettled: () => void }
      const held: (() => void)[] = []
      let settled = false
      const later = window.setTimeout.bind(window)
      window.setTimeout = ((fn: TimerHandler, ms?: number, ...args: unknown[]) =>
        ms === 2500 && !settled && typeof fn === 'function'
          ? later(() => { if (settled) fn(...args); else held.push(() => fn(...args)) }, ms)
          : later(fn, ms, ...args)) as typeof window.setTimeout
      w.startupSettled = () => { settled = true; held.splice(0).forEach((fn) => fn()) }
    })
    await panel.goto()
    await page.evaluate(() => localStorage.removeItem('comfyui-mcp.panel.autoConnect'))
    await panel.openSidebar()
    await page.evaluate(async (url) => {
      type App = { ui: { settings: { setSettingValue: (id: string, value: string) => unknown } } }
      const w = window as unknown as { comfyAPI?: { app?: { app?: App } }, app?: App }
      const app = w.comfyAPI?.app?.app ?? w.app
      if (!app) throw new Error('ComfyUI settings unavailable')
      await app.ui.settings.setSettingValue('comfyui-mcp.bridgeUrl.single', url)
    }, typed ? 'ws://127.0.0.1:19199' : mockBridge.url)
    await panel.openConnectionSettings()
    if (typed) {
      await panel.connectionPopover.locator('button[aria-controls$="-advanced"]').click()
      await panel.bridgeUrlInput.fill(mockBridge.url)
    }
    await panel.connectButton.click()
    await page.evaluate(() => (window as unknown as { startupSettled: () => void }).startupSettled())
    await expect.poll(() => greeted || unexpected.length > 0, { timeout: 10000 }).toBe(true)
    expect(unexpected).toEqual([])
    await panel.waitForStatus('connected')
    await expect(panel.statusDot).toHaveClass(/\bconnected\b/)
    await expect(panel.bridgeUrlInput).toHaveValue(mockBridge.url)
    expect(mockBridge.connectionsOpened).toBe(1)
    expect(unexpected).toEqual([])
  })
}
