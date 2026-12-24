/**
 * Tier 1: Connect when no agent is running. It follows the desktop app's link, and
 * downloads the app when nothing answers. Headless Chromium ignores the link, so a
 * test that needs the app dispatches the blur the real one causes.
 */
import { createHmac } from 'node:crypto'
import { type AddressInfo, connect, createServer } from 'node:net'
import type { Locator, Page } from '@playwright/test'
import { MockBridge } from './fixtures/MockBridge'
import { fakeDesktop, seen } from './fixtures/fakeDesktop'
import { expect, test } from './fixtures/panelTest'
import { routeWorktreeSource } from './fixtures/worktreeSource'

const PORT = new URL(process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:8188').port
test.use({ launchOptions: { args: ['--host-resolver-rules=MAP comfy.test 127.0.0.1'] } })

test.beforeEach(async ({ context }) => {
  await routeWorktreeSource(context)
})

async function pressConnect(page: Page, panel: { openSidebar(): Promise<void> }) {
  await panel.openSidebar()
  await page.locator('.cmcp-root').getByRole('button', { name: 'Connect', exact: true }).first().click()
}

test('no app: downloads it, with a way to the other downloads', async ({ page, panel }) => {
  await fakeDesktop(page)
  await panel.goto()
  await pressConnect(page, panel)
  await expect(panel.root).toContainText('Downloading the ComfyUI MCP app', { timeout: 10_000 })
  const { links, opened } = await seen(page)
  expect(links).toEqual([`comfyui-mcp://start?url=${encodeURIComponent(new URL(page.url()).origin)}`])
  expect(opened).toHaveLength(1)
  expect(opened[0]).toContain('/releases/download/desktop-latest/ComfyUI-MCP-')
  await expect(panel.root.getByRole('link', { name: 'Other downloads' })).toHaveAttribute('href', /desktop-latest$/)
})

test('a blocked window never says it is downloading', async ({ page, panel }) => {
  await fakeDesktop(page, { popups: false })
  await panel.goto()
  await pressConnect(page, panel)
  await expect(panel.root.getByRole('link', { name: 'Go to the downloads' })).toBeVisible({ timeout: 10_000 })
  await expect(panel.root).not.toContainText('Downloading the ComfyUI MCP app')
})

test('app opened: the chat connects by itself once its agent answers', async ({ page, panel, mockBridge }) => {
  await fakeDesktop(page, { app: true })
  let up = false
  await page.route('**/comfyui_mcp_panel/bridge_url*', (route) =>
    route.fulfill({ json: { url: null, local_url: up ? mockBridge.url : null } })
  )
  await panel.goto()
  await pressConnect(page, panel)
  await expect(panel.root).toContainText('Finish in the ComfyUI MCP app')
  await expect(panel.root.getByRole('link', { name: "Don't have the app? Download it" })).toBeVisible()
  expect((await seen(page)).opened).toEqual([])
  up = true
  await expect.poll(() => panel.status(), { timeout: 15_000 }).toBe('connected')
  await expect(panel.root).not.toContainText('Finish in the ComfyUI MCP app')
})

/** ComfyUI keeps handing out an agent's address after that agent has ended. */
test.describe('the agent ended, ComfyUI kept running', () => {
  const GONE = 'ws://127.0.0.1:9199'
  async function comfySays(page: Page, state: { local: string | null; status: object }) {
    await page.route('**/comfyui_mcp_panel/bridge_url*', (route) =>
      route.fulfill({ json: { url: null, local_url: state.local } })
    )
    await page.route('**/comfyui_mcp_panel/status*', (route) => route.fulfill({ json: state.status }))
  }
  const notRunning = (panel: { root: Locator }) => panel.root.getByText("The agent isn't running.")

  test('one press on the sign-in card opens the app', async ({ page, panel }) => {
    await fakeDesktop(page, { app: true })
    await comfySays(page, { local: GONE, status: { running: false } })
    await page.route('**/comfyui_mcp_panel/backends*', (route) =>
      route.fulfill({ json: { any_ready: false, backends: [{ backend: 'claude', running: false, ready: false, cli: false }] } })
    )
    await panel.goto()
    await panel.openSidebar()
    await panel.root.locator('.cmcp-onboard').getByRole('button', { name: 'Connect', exact: true }).click()
    await expect(panel.root.getByText('Finish in the ComfyUI MCP app')).toBeInViewport({ timeout: 6000 })
    expect((await seen(page)).links).toHaveLength(1)
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT })
  })

  // On Windows each check takes about a second, and the browser queues them.
  for (const [when, pause] of [['right after a reload', 300], ['later', 5000]] as const) {
    test(`a slow ComfyUI: the press reacts at once and the app opens soon, ${when}`, async ({ page, panel }) => {
      await fakeDesktop(page, { app: true })
      await comfySays(page, { local: GONE, status: { running: false } })
      let asked = 0
      let last = Promise.resolve()
      await page.route('**/comfyui_mcp_panel/status*', async (route) => {
        asked++
        await (last = last.then(() => new Promise((resolve) => setTimeout(resolve, 900))))
        await route.fulfill({ json: { running: false } }).catch(() => {})
      })
      await panel.goto()
      await panel.openSidebar()
      await page.waitForTimeout(pause)
      asked = 0
      const took = await panel.root.getByRole('button', { name: 'Connect', exact: true }).first().evaluate(async (button) => {
        const shown = () => document.querySelector('.cmcp-root')!.textContent!.includes('Looking for the agent')
        const pressed = performance.now()
        ;(button as HTMLButtonElement).click()
        while (!shown()) await new Promise(requestAnimationFrame)
        const text = performance.now() - pressed
        const { links } = (window as unknown as { __seen: { links: string[] } }).__seen
        while (!links.length && performance.now() - pressed < 10_000) await new Promise((resolve) => setTimeout(resolve, 20))
        return { text, link: performance.now() - pressed }
      })
      if (process.env.TOOK) console.log(when, JSON.stringify(took), 'checks', asked)
      expect(took.text).toBeLessThan(100)
      expect(took.link).toBeLessThan(3000)
      expect(asked).toBeLessThanOrEqual(1)
      await expect(panel.root).not.toContainText('Looking for the agent')
      expect((await seen(page)).links).toHaveLength(1)
    })
  }

  test('one press without the app downloads it', async ({ page, panel }) => {
    await fakeDesktop(page)
    await comfySays(page, { local: GONE, status: { running: false } })
    await panel.goto()
    await pressConnect(page, panel)
    await expect(panel.root).toContainText('Downloading the ComfyUI MCP app', { timeout: 8000 })
    expect((await seen(page)).opened).toHaveLength(1)
  })

  test('the app closes while the page stays open, and comes back on another port', async ({ page, panel, mockBridge }) => {
    await fakeDesktop(page, { app: true })
    const state = { local: mockBridge.url as string | null, status: { running: true, bridge_url: mockBridge.url } as object }
    await comfySays(page, state)
    await panel.goto()
    await pressConnect(page, panel)
    await expect.poll(() => panel.status(), { timeout: 15_000 }).toBe('connected')

    state.status = { running: false }
    await mockBridge.close()
    await expect(notRunning(panel)).toBeVisible({ timeout: 15_000 })
    expect((await seen(page)).links).toEqual([])
    await panel.root.getByRole('button', { name: 'Connect', exact: true }).last().click()
    await expect(panel.root).toContainText('Finish in the ComfyUI MCP app', { timeout: 6000 })
    expect((await seen(page)).links).toHaveLength(1)

    const next = new MockBridge()
    await next.start()
    try {
      // The old address stays in ComfyUI until the new agent has told it the new one.
      state.status = { running: true, bridge_url: next.url }
      await expect.poll(() => panel.status(), { timeout: 15_000 }).toBe('connected')
      await expect(notRunning(panel)).toHaveCount(0)
    } finally {
      await next.close()
    }
  })

  test('a running agent on another port than the old address is used, with no app', async ({ page, panel, mockBridge }) => {
    await fakeDesktop(page, { app: true })
    await comfySays(page, { local: GONE, status: { running: true, bridge_url: mockBridge.url } })
    await panel.goto()
    await pressConnect(page, panel)
    await expect.poll(() => panel.status(), { timeout: 8000 }).toBe('connected')
    expect((await seen(page)).links).toEqual([])
  })

  test('after Disconnect, one press opens the app if the agent has ended', async ({ page, panel, mockBridge }) => {
    await fakeDesktop(page, { app: true })
    const state = { local: mockBridge.url as string | null, status: { running: true, bridge_url: mockBridge.url } as object }
    await comfySays(page, state)
    await panel.goto()
    await pressConnect(page, panel)
    await expect.poll(() => panel.status(), { timeout: 15_000 }).toBe('connected')
    await panel.openConnectionSettings()
    await panel.root.getByRole('button', { name: 'Disconnect', exact: true }).click()
    await mockBridge.close()
    Object.assign(state, { local: null, status: { running: false } })
    await panel.root.getByRole('button', { name: 'Connect', exact: true }).first().click()
    await expect(panel.root).toContainText('Finish in the ComfyUI MCP app', { timeout: 6000 })
    expect((await seen(page)).links).toHaveLength(1)
  })

  test('after Disconnect, an agent back on another port is used, with no app', async ({ page, panel, mockBridge }) => {
    await fakeDesktop(page, { app: true })
    const state = { local: mockBridge.url, status: { running: true, bridge_url: mockBridge.url } }
    await comfySays(page, state)
    await panel.goto()
    await panel.openSidebar() // connects by itself and fills in the address
    await expect.poll(() => panel.status(), { timeout: 15_000 }).toBe('connected')
    await panel.openConnectionSettings()
    await panel.root.getByRole('button', { name: 'Disconnect', exact: true }).click()
    const next = new MockBridge()
    await next.start()
    try {
      await mockBridge.close()
      state.status.bridge_url = next.url
      await panel.root.getByRole('button', { name: 'Connect', exact: true }).first().click()
      await expect.poll(() => panel.status(), { timeout: 8000 }).toBe('connected')
      expect((await seen(page)).links).toEqual([])
    } finally {
      await next.close()
    }
  })

  const savedAddress = (page: Page) => page.evaluate(() => localStorage.getItem('comfyui-mcp.panel.bridgeUrl'))

  /** An address the person saved earlier, in the browser and in ComfyUI's settings. Later
   *  changes are kept over a reload. */
  async function savedBefore(page: Page, url: string) {
    const mine: Record<string, unknown> = { 'comfyui-mcp.autostartMcp': false, 'comfyui-mcp.bridgeUrl.single': url }
    await page.addInitScript((u) => {
      if (sessionStorage.getItem('savedBefore')) return
      sessionStorage.setItem('savedBefore', '1')
      localStorage.setItem('comfyui-mcp.panel.bridgeUrl', u)
    }, url)
    await page.route(/\/api\/settings(\/[^/?]+)?$/, async (route) => {
      const id = new URL(route.request().url()).pathname.split('/api/settings/')[1]
      if (route.request().method() !== 'GET') {
        const body = JSON.parse(route.request().postData() ?? 'null')
        Object.assign(mine, id ? { [decodeURIComponent(id)]: body } : body)
        return route.fulfill({ json: {} })
      }
      const json = await (await route.fetch()).json()
      const others = Object.entries(json).filter(([key]) => !key.startsWith('comfyui-mcp.'))
      return route.fulfill({ json: { ...Object.fromEntries(others), ...mine } })
    })
  }

  for (const wait of [1000, 1300]) {
    test(`a saved address that answers after ${wait} ms is used, and the app stays closed`, async ({ page, panel, mockBridge }) => {
      const slow = createServer((socket) => {
        const bridge = connect(Number(new URL(mockBridge.url).port), '127.0.0.1')
        for (const end of [socket, bridge]) end.on('error', () => { socket.destroy(); bridge.destroy() })
        bridge.pipe(socket)
        setTimeout(() => socket.pipe(bridge), wait)
      })
      await new Promise<void>((resolve) => slow.listen(0, '127.0.0.1', resolve))
      try {
        await fakeDesktop(page, { app: true })
        await savedBefore(page, `ws://127.0.0.1:${(slow.address() as AddressInfo).port}`)
        await comfySays(page, { local: null, status: { running: false } })
        await panel.goto()
        await pressConnect(page, panel)
        await expect.poll(() => panel.status(), { timeout: 10_000 }).toBe('connected')
        await page.waitForTimeout(2000)
        expect((await seen(page)).links).toEqual([])
      } finally {
        slow.close()
      }
    })
  }

  test('a check that never gets an answer: the app opens anyway, once, and ComfyUI is asked again', async ({ page, panel }) => {
    await fakeDesktop(page, { app: true })
    await comfySays(page, { local: GONE, status: { running: false } })
    let asked = 0
    await page.route('**/comfyui_mcp_panel/status*', () => { asked++ })
    await panel.goto()
    await pressConnect(page, panel)
    await panel.root.getByRole('button', { name: 'Connect', exact: true }).first().click()
    await expect.poll(async () => (await seen(page)).links.length, { timeout: 16_000 }).toBe(1)
    const before = asked
    await expect.poll(() => asked, { timeout: 8000 }).toBeGreaterThan(before)
    expect((await seen(page)).links).toHaveLength(1)
  })

  test('two restarts on other ports: the open page follows, and saves none of them', async ({ page, panel, mockBridge }) => {
    test.setTimeout(90_000)
    await fakeDesktop(page, { app: true })
    const state = { local: mockBridge.url, status: { running: true, bridge_url: mockBridge.url } }
    await comfySays(page, state)
    await panel.goto()
    await pressConnect(page, panel)
    await expect.poll(() => panel.status(), { timeout: 15_000 }).toBe('connected')
    const before = await savedAddress(page)
    let old = mockBridge
    const started: MockBridge[] = []
    try {
      for (let i = 0; i < 2; i++) {
        const next = new MockBridge()
        started.push(await next.start())
        Object.assign(state, { local: next.url, status: { running: true, bridge_url: next.url } })
        await old.close()
        await expect.poll(() => next.connectionsOpened, { timeout: 25_000 }).toBeGreaterThan(0)
        await expect.poll(() => panel.status(), { timeout: 10_000 }).toBe('connected')
        old = next
      }
      await panel.openConnectionSettings()
      await panel.root.getByRole('button', { name: 'Disconnect', exact: true }).click()
      await panel.root.getByRole('button', { name: 'Connect', exact: true }).first().click()
      await expect.poll(() => old.connectionsOpened, { timeout: 10_000 }).toBeGreaterThan(1)
      await expect.poll(() => panel.status(), { timeout: 10_000 }).toBe('connected')
      expect(await savedAddress(page)).toBe(before)
      expect((await seen(page)).links).toEqual([])
    } finally {
      for (const bridge of started) await bridge.close()
    }
  })

  test('a saved address survives a press that used another agent, and its restart', async ({ page, panel, mockBridge }) => {
    test.setTimeout(90_000)
    const saved = 'ws://127.0.0.1:19501'
    await fakeDesktop(page, { app: true })
    await page.routeWebSocket(/:19501\b/, (ws) => ws.close())
    await savedBefore(page, saved)
    const state = { local: mockBridge.url, status: { running: true, bridge_url: mockBridge.url } }
    await comfySays(page, state)
    await panel.goto()
    await pressConnect(page, panel)
    await expect.poll(() => panel.status(), { timeout: 15_000 }).toBe('connected')
    expect(await savedAddress(page)).toBe(saved)
    const next = await new MockBridge().start()
    try {
      Object.assign(state, { local: next.url, status: { running: true, bridge_url: next.url } })
      await mockBridge.close()
      await expect.poll(() => next.connectionsOpened, { timeout: 25_000 }).toBeGreaterThan(0)
      await panel.openConnectionSettings()
      await panel.root.getByRole('button', { name: 'Disconnect', exact: true }).click()
      await panel.root.getByRole('button', { name: 'Connect', exact: true }).first().click()
      await expect.poll(() => next.connectionsOpened, { timeout: 10_000 }).toBeGreaterThan(1)
      expect(await savedAddress(page)).toBe(saved)
    } finally {
      await next.close()
    }
  })

  test('emptying the address and pressing Reconnect goes back to the default for good', async ({ page, panel }) => {
    await page.routeWebSocket(/^wss?:\/\/127\.0\.0\.1:(9199|19501)\b/, (ws) => ws.close())
    await savedBefore(page, 'ws://127.0.0.1:19501')
    await comfySays(page, { local: null, status: { running: false } })
    await panel.goto()
    await panel.openSidebar()
    await panel.openConnectionSettings()
    await panel.root.getByText('Advanced', { exact: false }).first().click()
    const field = panel.bridgeUrlInput
    await expect(field).toHaveValue('ws://127.0.0.1:19501')
    await field.fill('')
    await panel.root.getByRole('button', { name: 'Reconnect', exact: true }).click()
    expect(await savedAddress(page)).toBe('ws://127.0.0.1:9199')
    await page.waitForTimeout(500) // ComfyUI stores it too
    await page.reload()
    await panel.openSidebar()
    await panel.openConnectionSettings()
    await expect(field).toHaveValue('ws://127.0.0.1:9199')
  })

  test('a slow agent on its own port is used, whatever holds the default port', async ({ page, panel }) => {
    await fakeDesktop(page, { app: true })
    const slow = 'ws://127.0.0.1:19500'
    await page.routeWebSocket(/:19500\b/, (ws) => {
      ws.onMessage((data) => {
        if (JSON.parse(String(data)).type !== 'hello') return
        setTimeout(() => ws.send(JSON.stringify({ type: 'models', models: [{ value: 'm', displayName: 'M' }], backend: 'claude' })), 4500)
      })
    })
    await comfySays(page, { local: slow, status: { running: false, port_held_by_other_process: true } })
    await panel.goto()
    await pressConnect(page, panel)
    await expect.poll(() => panel.status(), { timeout: 15_000 }).toBe('connected')
    expect((await seen(page)).links).toEqual([])
  })

  test("an agent that ComfyUI can't see is used, with no app", async ({ page, panel, mockBridge }) => {
    await fakeDesktop(page, { app: true })
    await comfySays(page, { local: mockBridge.url, status: { running: false } })
    await panel.goto()
    await pressConnect(page, panel)
    await expect.poll(() => panel.status(), { timeout: 8000 }).toBe('connected')
    await page.waitForTimeout(3000)
    expect((await seen(page)).links).toEqual([])
  })

  test.describe('with autostart', () => {
    test.use({ panelAutostartMcp: true })
    test('a page opened after that says so by itself, and opens nothing', async ({ page, panel }) => {
      await fakeDesktop(page, { app: true })
      await comfySays(page, { local: GONE, status: { running: false } })
      await panel.goto()
      await panel.openSidebar()
      await expect(notRunning(panel)).toBeVisible({ timeout: 6000 })
      expect((await seen(page)).links).toEqual([])
    })

    test('another program on the port does not swallow the press', async ({ page, panel }) => {
      await fakeDesktop(page, { app: true })
      let opened = 0
      await page.routeWebSocket(/:(9199|9180)\b/, () => void opened++) // accepts, never answers
      await comfySays(page, { local: null, status: { running: false, port_held_by_other_process: true } })
      await panel.goto()
      await panel.openSidebar()
      await expect.poll(() => opened).toBeGreaterThan(0)
      await expect(notRunning(panel)).toBeVisible({ timeout: 6000 })
      await panel.root.getByRole('button', { name: 'Connect', exact: true }).last().click()
      await expect(panel.root).toContainText('Finish in the ComfyUI MCP app', { timeout: 6000 })
    })
  })
})

test.describe('on a phone', () => {
  test.use({ userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36' })
  test('says to use a computer and follows no link', async ({ page, panel }) => {
    await fakeDesktop(page)
    await panel.goto()
    await pressConnect(page, panel)
    await expect(panel.root).toContainText("doesn't run on this device", { timeout: 10_000 })
    expect(await seen(page)).toEqual({ links: [], opened: [] })
  })
})

test.describe('ComfyUI on another computer', () => {
  test.use({ baseURL: `http://comfy.test:${PORT}` })
  // The fixture fetches this from Node, which can't resolve the made-up name.
  async function settingsFromHere(page: Page) {
    await page.route(/\/api\/settings$/, async (route) => {
      if (route.request().method() !== 'GET') return route.fulfill({ json: {} })
      const real = await route.fetch({ url: route.request().url().replace('comfy.test', '127.0.0.1') })
      const json = Object.fromEntries(Object.entries(await real.json()).filter(([k]) => !k.startsWith('comfyui-mcp.')))
      return route.fulfill({ json: { ...json, 'comfyui-mcp.autostartMcp': false } })
    })
  }

  test("that computer's own agent doesn't stop the app from opening here", async ({ page, panel }) => {
    await fakeDesktop(page, { app: true })
    await settingsFromHere(page)
    await page.route('**/comfyui_mcp_panel/status*', (route) =>
      route.fulfill({ json: { running: true, bridge_url: 'ws://127.0.0.1:9199' } })
    )
    await panel.goto()
    await pressConnect(page, panel)
    await expect(panel.root).toContainText('Finish in the ComfyUI MCP app', { timeout: 10_000 })
    expect((await seen(page)).links).toEqual([`comfyui-mcp://start?url=${encodeURIComponent(`http://comfy.test:${PORT}`)}`])
  })

  test('an agent already running on this computer is used, with no app', async ({ page, panel, mockBridge }) => {
    await fakeDesktop(page)
    await settingsFromHere(page)
    await page.addInitScript((url) => {
      const Real = window.WebSocket
      window.WebSocket = new Proxy(Real, {
        construct: (T, [to, ...rest]) => new T(/:9199\b/.test(String(to)) ? url : to, ...rest)
      })
    }, mockBridge.url)
    await panel.goto()
    await pressConnect(page, panel)
    await expect.poll(() => panel.status(), { timeout: 15_000 }).toBe('connected')
    await page.waitForTimeout(3000)
    expect(await seen(page)).toEqual({ links: [], opened: [] })
  })
})

/** ComfyUI on another computer's https address, served by the ComfyUI under test. */
test.describe('ComfyUI behind https on another computer', () => {
  const ORIGIN = 'https://comfy.test'
  test.use({ baseURL: ORIGIN })
  // A request may still be on its way through the route below when the test ends.
  test.afterEach(({ page }) => page.unrouteAll({ behavior: 'ignoreErrors' }))

  async function open(page: Page, key?: string) {
    await fakeDesktop(page, { app: true })
    await page.route(`${ORIGIN}/**`, async (route) => {
      const url = route.request().url()
      const real = await route.fetch({ url: url.replace(ORIGIN, `http://127.0.0.1:${PORT}`) }).catch(() => null)
      if (!real) return route.abort()
      if (!/\/api\/settings$/.test(url) || route.request().method() !== 'GET') return route.fulfill({ response: real })
      const json = Object.fromEntries(Object.entries(await real.json()).filter(([k]) => !k.startsWith('comfyui-mcp.')))
      return route.fulfill({ json: { ...json, 'comfyui-mcp.autostartMcp': false } })
    })
    await page.route('**/comfyui_mcp_panel/status*', (route) => route.fulfill({ json: { running: false } }))
    await page.route('**/comfyui_mcp_panel/bridge_url*', (route) => route.fulfill({ json: { url: null } }))
    await page.route('**/comfyui_mcp_panel/launcher/**', (route) => route.fulfill({ status: 503, json: {} }))
    if (key) await page.addInitScript((k) => localStorage.setItem('cmcp.bridgePairingKey', k), key)
  }

  test('not paired: says to press Open ComfyUI in the app', async ({ page, panel }) => {
    await open(page)
    await panel.goto()
    await pressConnect(page, panel)
    await expect(panel.root).toContainText("When it's ready, press Open ComfyUI there.", { timeout: 15_000 })
    await expect(panel.root).not.toContainText('connects by itself')
  })

  test('paired: says that the chat connects by itself', async ({ page, panel }) => {
    await open(page, 'k'.repeat(43))
    await panel.goto()
    await pressConnect(page, panel)
    await expect(panel.root).toContainText("The chat connects by itself when it's ready.", { timeout: 15_000 })
    await expect(panel.root).not.toContainText('press Open ComfyUI there')
  })

  test('Disconnect and Connect keep the proven address, and never save one without its token', async ({ page, panel, mockBridge }) => {
    const key = 'k'.repeat(43)
    await open(page, key)
    await page.context().grantPermissions(['local-network-access']) // else Chrome asks before it dials
    const port = new URL(mockBridge.url).port
    const url = 'wss://bridge.test/?token=t'
    const sig = createHmac('sha256', key).update(`cmcp-bridge-v1\n${url}`).digest('hex')
    await page.route('**/comfyui_mcp_panel/bridge_url*', (route) =>
      route.fulfill({ json: { url, sig, local_url: mockBridge.url } })
    )
    const dialled: string[] = []
    page.on('websocket', (ws) => void (ws.url().includes(`:${port}`) && dialled.push(ws.url())))
    await panel.goto()
    const saved = () => page.evaluate(() => localStorage.getItem('comfyui-mcp.panel.bridgeUrl'))
    const before = await saved()
    await pressConnect(page, panel)
    await expect.poll(() => panel.status(), { timeout: 15_000 }).toBe('connected')
    await panel.openConnectionSettings()
    await panel.root.getByRole('button', { name: 'Disconnect', exact: true }).click()
    await panel.root.getByRole('button', { name: 'Connect', exact: true }).first().click()
    await expect.poll(() => mockBridge.connectionsOpened, { timeout: 15_000 }).toBeGreaterThan(1)
    await expect.poll(() => panel.status(), { timeout: 10_000 }).toBe('connected')
    expect(dialled.length).toBeGreaterThan(1)
    for (const address of dialled) expect(address).toContain('token=')
    expect(await saved()).toBe(before)
    expect(await seen(page)).toEqual({ links: [], opened: [] })
  })

  test("the pairing box puts the app's way first, then the terminal's code", async ({ page, panel }) => {
    await open(page)
    await page.route('**/comfyui_mcp_panel/bridge_url*', (route) =>
      route.fulfill({ json: { url: 'wss://bridge.test/?token=t', sig: 'a'.repeat(64) } })
    )
    await panel.goto()
    await pressConnect(page, panel)
    const box = page.locator('.cmcp-pair-card--prominent')
    await expect(box).toBeVisible({ timeout: 15_000 })
    const text = (await box.innerText()).replace(/\s+/g, ' ')
    expect(text).toMatch(/^In the ComfyUI MCP app, press Open ComfyUI\..*Started it in a terminal\? Paste the code it printed\./)
    await expect(box.locator('input')).toBeVisible()
    await expect(box.locator('input')).not.toBeFocused()
  })
})
