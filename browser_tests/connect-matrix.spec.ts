/**
 * Tier 1: which agent Connect reaches, for every combination of agent, ComfyUI's answer,
 * saved address and page. One rule decides all rows (`reached`), and a saved address must
 * come out of every row unchanged.
 *
 * The agent starts on the default port and restarts on others. "old" is what ComfyUI
 * hands out until the new agent has told it better: the address of the one before.
 */
import { createHmac } from 'node:crypto'
import type { Page, WebSocketRoute } from '@playwright/test'
import { fakeDesktop, seen } from './fixtures/fakeDesktop'
import { expect, test } from './fixtures/panelTest'
import type { PanelPage } from './fixtures/PanelPage'
import { routeWorktreeSource } from './fixtures/worktreeSource'

const PORT = new URL(process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:8188').port
const REMOTE = 'https://comfy.test'
const KEY = 'k'.repeat(43)
const PORTS = [9199, 19411, 19412]
const SAVED = 'ws://127.0.0.1:19590'
const DEFAULT = 'ws://127.0.0.1:9199'

type Saved = 'none' | 'valid' | 'dead'
type Says = 'current' | 'old' | 'none'
type Place = 'local' | 'remote https'
type Agent = 'runs' | 'ended' | 'restarted once' | 'restarted twice'
const PLACES: Place[] = ['local', 'remote https']
const SAVES: Saved[] = ['none', 'valid', 'dead']
/** An agent that never moved has no older address, and one that ended no current one. */
const STATES: [Agent, Says][] = [
  ['runs', 'current'], ['runs', 'none'],
  ['ended', 'old'], ['ended', 'none'],
  ['restarted once', 'current'], ['restarted once', 'old'], ['restarted once', 'none'],
  ['restarted twice', 'current'], ['restarted twice', 'old'], ['restarted twice', 'none']
]

/** The agent a press must reach; null means the app has to open. `tookOver`: an earlier
 *  press on this page already replaced the dead saved address. */
function reached(place: Place, agent: Agent, says: Says, saved: Saved, tookOver = false): 'saved' | 'agent' | null {
  if (saved === 'valid') return 'saved'
  if (agent === 'ended') return null
  // On this computer the panel and ComfyUI also try the default port by themselves. An
  // https page has no token for that.
  if (says !== 'current' && !(place === 'local' && agent === 'runs')) return null
  // ComfyUI on another computer can't tell whether that agent runs, so the saved one stays.
  return saved === 'dead' && !tookOver && place !== 'local' ? null : 'agent'
}

class World {
  at = 0
  alive = true
  says: Says = 'current'
  on: 'saved' | 'agent' | null = null
  private sockets = new Map<WebSocketRoute, 'saved' | 'agent'>()
  constructor(readonly page: Page, readonly place: Place, readonly saved: Saved) {}

  private url = (i: number) => `ws://127.0.0.1:${PORTS[i]}`
  private tunnel = (i: number) => `wss://bridge.test/?token=t${i}`

  async setUp() {
    const { page, place, saved } = this
    await fakeDesktop(page, { app: true })
    if (place !== 'local') {
      await page.route(`${REMOTE}/**`, async (route) => {
        const real = await route.fetch({ url: route.request().url().replace(REMOTE, `http://127.0.0.1:${PORT}`) }).catch(() => null)
        // A request still open when the test ends has nobody left to answer.
        await (real ? route.fulfill({ response: real }) : route.abort()).catch(() => {})
      })
      await page.addInitScript((k) => localStorage.setItem('cmcp.bridgePairingKey', k), KEY)
    }
    await page.route(/\/api\/settings$/, async (route) => {
      if (route.request().method() !== 'GET') return route.fulfill({ json: {} })
      const real = await route.fetch({ url: `http://127.0.0.1:${PORT}/api/settings` })
      const json = Object.fromEntries(Object.entries(await real.json()).filter(([k]) => !k.startsWith('comfyui-mcp.')))
      const mine = saved === 'none' ? {} : { 'comfyui-mcp.bridgeUrl.single': SAVED }
      return route.fulfill({ json: { ...json, 'comfyui-mcp.autostartMcp': true, ...mine } })
    })
    if (saved !== 'none') await page.addInitScript((url) => localStorage.setItem('comfyui-mcp.panel.bridgeUrl', url), SAVED)
    await page.route('**/comfyui_mcp_panel/launcher/**', (route) => route.fulfill({ status: 503, json: {} }))
    await page.route('**/comfyui_mcp_panel/backends*', (route) => route.fulfill({ json: { backends: [] } }))
    await page.route('**/comfyui_mcp_panel/status*', (route) => {
      const running = this.alive && this.place === 'local' && this.says !== 'old' && (this.says === 'current' || this.at === 0)
      return route.fulfill({ json: { running, bridge_url: running ? this.url(this.at) : DEFAULT } })
    })
    await page.route('**/comfyui_mcp_panel/bridge_url*', (route) => {
      const i = this.says === 'none' ? -1 : this.says === 'current' || !this.alive ? this.at : this.at - 1
      if (i < 0) return route.fulfill({ json: { url: null, local_url: null } })
      if (this.place === 'local') return route.fulfill({ json: { url: null, local_url: this.url(i) } })
      const url = this.tunnel(i)
      const sig = createHmac('sha256', KEY).update(`cmcp-bridge-v1\n${url}`).digest('hex')
      return route.fulfill({ json: { url, sig, local_url: this.url(i) } })
    })
    await page.routeWebSocket(/^wss?:\/\/(127\.0\.0\.1:(9199|9180|194\d\d|19590)\b|bridge\.test)/, (ws) => {
      const who = this.answers(ws.url())
      if (!who) return void ws.close()
      this.sockets.set(ws, who)
      ws.onMessage((data) => {
        if (JSON.parse(String(data)).type !== 'hello') return
        this.on = who
        ws.send(JSON.stringify({ type: 'models', models: [{ value: 'm', displayName: 'M' }], current: 'm', backend: 'claude' }))
        ws.send(JSON.stringify({ type: 'ack', kind: 'ready' }))
      })
    })
  }

  private answers(address: string): 'saved' | 'agent' | null {
    const url = new URL(address)
    if (url.port === '19590') return this.saved === 'valid' ? 'saved' : null
    if (!this.alive) return null
    const token = url.searchParams.get('token') === `t${this.at}`
    if (url.hostname === 'bridge.test') return token ? 'agent' : null
    return url.port === String(PORTS[this.at]) && (this.place === 'local' || token) ? 'agent' : null
  }

  /** The agent ends, or restarts on its next port. */
  async change(alive: boolean) {
    this.alive = alive
    if (alive) this.at++
    for (const [ws, who] of this.sockets) {
      if (who !== 'agent') continue
      this.sockets.delete(ws)
      if (this.on === 'agent') this.on = null
      await ws.close().catch(() => {})
    }
  }

  async savedNow() {
    return this.page.evaluate(() => localStorage.getItem('comfyui-mcp.panel.bridgeUrl'))
  }
}

const connected = (panel: PanelPage, world: World, who: 'saved' | 'agent', timeout: number) =>
  expect.poll(async () => ((await panel.status()) === 'connected' ? world.on : null), { timeout }).toBe(who)

/** Presses Connect as soon as the panel shows it, unless it got there by itself: with a dead
 *  saved address it tries the default port after a while. */
async function press(panel: PanelPage, world: World) {
  const button = panel.root.getByRole('button', { name: 'Connect', exact: true }).first()
  await expect.poll(async () => world.on !== null || (await button.isVisible()), { timeout: 90_000 }).toBe(true)
  if (world.on === null) await button.click({ timeout: 30_000 })
}

async function check(page: Page, panel: PanelPage, world: World, want: 'saved' | 'agent' | null) {
  if (want) {
    await connected(panel, world, want, 10_000)
    expect((await seen(page)).links).toEqual([])
  } else {
    await expect.poll(async () => (await seen(page)).links.length, { timeout: 7000 }).toBe(1)
  }
}
async function checkSaved(world: World) {
  // With nothing saved the panel may write its own default, never an agent's address.
  if (world.saved === 'none') expect([null, DEFAULT]).toContain(await world.savedNow())
  else expect(await world.savedNow()).toBe(SAVED)
}

test.beforeEach(async ({ context }) => {
  await routeWorktreeSource(context)
})

for (const place of PLACES) {
  test.describe(place, () => {
    if (place !== 'local') test.use({ baseURL: REMOTE })

    for (const saved of SAVES) for (const [agent, says] of STATES) {
      // A page that loads can't tell one restart from two.
      if (agent !== 'restarted twice') {
        const want = reached(place, agent, says, saved)
        // A press may replace a dead saved address. Loading alone never does.
        const alone = saved === 'dead' ? null : want
        test(`load, Connect | agent ${agent} | ComfyUI says ${says} | saved ${saved} | ${alone ?? 'nothing'}, ${want ?? 'app'}`, async ({ page, panel }) => {
          test.setTimeout(120_000)
          const world = new World(page, place, saved)
          if (agent === 'ended') world.alive = false
          if (agent === 'restarted once') world.at = 1
          world.says = says
          await world.setUp()
          await panel.goto()
          await panel.openSidebar()
          if (alone) await connected(panel, world, alone, 12_000)
          else {
            await page.waitForTimeout(4000)
            expect(world.on).toBe(null)
          }
          expect((await seen(page)).links).toEqual([])
          await checkSaved(world)
          if (alone) return
          await press(panel, world)
          await check(page, panel, world, want)
          await checkSaved(world)
        })
      }

      // With a dead saved address, a remote page never got connected in the first place.
      if (saved === 'dead' && place !== 'local') continue
      const want = reached(place, agent, says, saved, true)
      test(`Disconnect, Connect | agent ${agent} | ComfyUI says ${says} | saved ${saved} | ${want ?? 'app'}`, async ({ page, panel }) => {
        test.setTimeout(180_000)
        const world = new World(page, place, saved)
        await world.setUp()
        await panel.goto()
        await panel.openSidebar()
        if (saved === 'dead') {
          await page.waitForTimeout(3000)
          await press(panel, world)
        }
        const first = saved === 'valid' ? 'saved' : 'agent'
        await connected(panel, world, first, 15_000)
        const restarts = agent === 'restarted once' ? 1 : agent === 'restarted twice' ? 2 : 0
        for (let i = 1; i <= restarts; i++) {
          // The open page follows an agent whose address ComfyUI knows, but an address the
          // person saved stays theirs until they press Connect.
          if (i === restarts) world.says = says
          await world.change(true)
          if (world.says === 'current' && saved !== 'dead') await connected(panel, world, first, 25_000)
        }
        world.says = says
        await panel.openConnectionSettings()
        // An agent that left without telling ComfyUI has already disconnected the page.
        if ((await panel.status()) === 'connected') await panel.disconnectButton.click()
        if (agent === 'ended') await world.change(false)
        world.on = null
        await press(panel, world)
        await check(page, panel, world, want)
        await checkSaved(world)
      })
    }
  })
}
