/**
 * Tier 1: the panel asks before it uses an address it finds in ComfyUI's settings, or a
 * pairing code that differs from the saved one. The settings are written through ComfyUI's
 * own POST /settings, and what the page then dials and sends is recorded.
 */
import type { APIRequestContext, Page, WebSocketRoute } from '@playwright/test'
import { fakeDesktop } from './fixtures/fakeDesktop'
import { expect, test } from './fixtures/panelTest'
import type { PanelPage } from './fixtures/PanelPage'

const OWN = 'ws://127.0.0.1:9199'
const REMOTE = 'ws://agent.test:9300/x'
const OLLAMA = 'https://ollama.test/v1'
const CUSTOM = 'https://custom.test/v1'
const COMFYUI = 'https://comfy.test'
const REMOTE_COMFYUI = 'comfyui-mcp.remoteComfyuiUrl'
const BRIDGE = 'comfyui-mcp.bridgeUrl.single'
const UNSET: Record<string, string> = {
  [BRIDGE]: OWN,
  'comfyui-mcp.ollama.api': 'ollama',
  'comfyui-mcp.ollama.baseUrl': '',
  'comfyui-mcp.custom.baseUrl': '',
  [REMOTE_COMFYUI]: ''
}

type Frame = { to: string; type: string; [key: string]: any }
interface Seen { noAgent?: boolean; addresses?: Record<string, string>; olderAgent?: boolean; messages: string[]; starts: number; dialled: string[]; frames: Frame[]; written: string[]; sockets: WebSocketRoute[] }

// It changes ComfyUI's real settings, so one test at a time.
test.describe.configure({ mode: 'default' })

let before: Record<string, unknown>
let seen: Seen

const read = async (request: APIRequestContext) => (await (await request.get('/settings')).json()) as Record<string, unknown>
async function write(request: APIRequestContext, values: Record<string, unknown>) {
  expect((await request.post('/settings', { data: values })).ok()).toBe(true)
}

test.beforeEach(async ({ page, panel: _, request }) => {
  const now = await read(request)
  before = Object.fromEntries(Object.entries(UNSET).map(([id, value]) => [id, now[id] ?? value]))
  seen = { messages: [], starts: 0, dialled: [], frames: [], written: [], sockets: [] }
  await fakeDesktop(page)
  // The page reads the real settings. What it writes itself is only recorded.
  await page.route((url) => /\/settings\/?$/.test(url.pathname), (route) => route.continue())
  await page.route((url) => /\/settings\/comfyui-mcp\./.test(url.pathname), (route) => {
    if (route.request().method() === 'GET') return route.continue()
    seen.written.push(decodeURIComponent(new URL(route.request().url()).pathname.split('/settings/')[1]))
    return route.fulfill({ json: {} })
  })
  await page.route('**/comfyui_mcp_panel/launcher/start*', (route) => {
    seen.starts++
    return route.fulfill({ status: 503, json: { ok: false, installed: false, running: false } })
  })
  await page.routeWebSocket(/^wss?:\/\/(127\.0\.0\.1:(9199|9180|9300)|agent\.test)\b/, (ws) => {
    const to = ws.url().replace(/^(wss?:\/\/[^/]+)\/$/, '$1') // only the slash the browser adds
    seen.dialled.push(to)
    seen.sockets.push(ws)
    if (seen.noAgent || to.includes(':9180')) return void ws.close()
    let provider = ''
    ws.onMessage((data) => {
      const frame = JSON.parse(String(data))
      seen.frames.push({ ...frame, to })
      if (seen.addresses) {
        // Like an agent that starts without addresses: a key for OpenRouter, and nothing else.
        for (const kind of ['custom', 'ollama']) if (frame[kind]?.base_url !== undefined) seen.addresses[kind] = frame[kind].base_url
        if (frame.type === 'user_message') seen.messages.push(`${provider} ${seen.addresses[provider] ?? ''} ${frame.text}`)
        if (frame.type !== 'hello') return
        provider = frame.backend
        const entry = (backend: string, ready: boolean) => ({ backend, cli: ready, auth: ready, ready, available: ready })
        const providers = JSON.stringify({ type: 'backends', any_ready: true, ...(seen.olderAgent ? {} : { discovery_complete: true }),
          backends: [entry('custom', !!seen.addresses.custom), entry('ollama', !!seen.addresses.ollama), entry('openrouter', true)] })
        if (!seen.olderAgent) ws.send(providers)
        const ready = provider === 'openrouter' || !!seen.addresses[provider]
        ws.send(JSON.stringify(ready ? { type: 'ack', kind: 'ready', backend: provider } : { type: 'ack', ok: false, kind: 'degraded' }))
        ws.send(JSON.stringify({ type: 'models', models: ready ? [{ value: 'm', displayName: 'M' }] : [], backend: provider }))
        if (seen.olderAgent) ws.send(providers) // names no end of its search, and comes last
        return
      }
      if (frame.type !== 'hello') return
      ws.send(JSON.stringify({ type: 'models', models: [{ value: 'm', displayName: 'M' }], current: 'm', backend: 'claude' }))
      ws.send(JSON.stringify({ type: 'ack', kind: 'ready' }))
    })
  })
})
test.afterEach(async ({ request }) => { await write(request, before) })

const notice = (page: Page, kind: string) => page.locator(`.cmcp-confirmation[data-kind="${kind}"]`)
/** Presses the first button, and answers the browser's own question with OK or Cancel. */
async function answer(page: Page, kind: string, ok: boolean) {
  let asked = ''
  page.once('dialog', (dialog) => {
    asked = dialog.message()
    return ok ? dialog.accept() : dialog.dismiss()
  })
  await notice(page, kind).getByRole('button').first().click()
  await expect.poll(() => asked).not.toBe('')
  return asked
}
const yes = (page: Page, kind: string) => answer(page, kind, true)
const remoteDials = () => seen.dialled.filter((url) => url.includes('agent.test'))
const configs = () => seen.frames.filter((frame) => frame.type === 'set_config' && frame.ollama)

async function open(panel: PanelPage) {
  await panel.goto()
  await panel.openSidebar()
}
const connectedTo = (panel: PanelPage, url: string) =>
  expect.poll(async () => ((await panel.status()) === 'connected' ? seen.frames.filter((f) => f.type === 'hello').at(-1)?.to : null), { timeout: 20_000 }).toBe(url)

async function changeSetting(page: Page, id: string, value: string) {
  await page.evaluate(([key, to]) => {
    const w = window as any
    return (w.comfyAPI?.app?.app ?? w.app).ui.settings.setSettingValue(key, to)
  }, [id, value])
}

test('a Bridge URL from the settings is used after "Use this address", and is remembered', async ({ page, panel, request }) => {
  await write(request, { [BRIDGE]: REMOTE })
  await open(panel)
  await connectedTo(panel, OWN)
  await expect(notice(page, 'bridge')).toContainText(REMOTE)
  await page.waitForTimeout(3500) // past the point where late settings are read again
  expect(remoteDials()).toEqual([])
  await panel.openConnectionSettings()
  await expect(panel.bridgeUrlInput).not.toHaveValue(REMOTE)
  await page.keyboard.press('Escape')

  await yes(page, 'bridge')
  await connectedTo(panel, REMOTE)
  await expect(notice(page, 'bridge')).toHaveCount(0)

  seen.dialled = []
  seen.frames = []
  await open(panel)
  await connectedTo(panel, REMOTE)
  await expect(notice(page, 'bridge')).toHaveCount(0)
})

test('a Bridge URL that ends in a slash is dialled as it is', async ({ page, panel, request }) => {
  test.setTimeout(90_000)
  for (const url of ['ws://agent.test:9300/x/', 'ws://agent.test:9300/?a=b/']) {
    await write(request, { [BRIDGE]: url })
    await open(panel)
    await yes(page, 'bridge')
    await connectedTo(panel, url)
    seen.frames = []
    await open(panel)
    await connectedTo(panel, url)
    await expect(notice(page, 'bridge')).toHaveCount(0)
  }
})

test('an address an earlier panel kept in this browser is asked about too', async ({ page, panel, request }) => {
  const kept = () => page.evaluate(() => ['comfyui-mcp.panel.bridgeUrl', 'comfyui-mcp.panel.confirmedAddresses'].map((key) => localStorage.getItem(key)))
  await write(request, { [BRIDGE]: REMOTE })
  await page.addInitScript((url) => {
    if (!sessionStorage.getItem('kept-before')) localStorage.setItem('comfyui-mcp.panel.bridgeUrl', url)
    sessionStorage.setItem('kept-before', '1')
  }, REMOTE)
  await open(panel)
  await connectedTo(panel, OWN)
  await expect(notice(page, 'bridge')).toContainText(REMOTE)
  await page.waitForTimeout(3500)
  expect(remoteDials()).toEqual([])
  expect(await kept()).toEqual([REMOTE, null])
  await yes(page, 'bridge')
  await connectedTo(panel, REMOTE)
  expect(JSON.parse((await kept())[1]!).bridge.use).toEqual([REMOTE])
})

test.describe('with a pod', () => {
  test.use({ panelFlags: ['comfyui-mcp.featureFlag.runpod'] })

  test('picking a pod and Use Local need no question', async ({ page, panel, request }) => {
    const pod = 'https://abc123-8188.proxy.runpod.net'
    const dialogs: string[] = []
    page.on('dialog', (dialog) => { dialogs.push(dialog.message()); return dialog.dismiss() })
    await open(panel)
    await connectedTo(panel, OWN)
    const agent = seen.sockets.at(-1)!
    const send = (frame: unknown) => agent.send(JSON.stringify(frame))
    const calls = () => seen.frames.filter((frame) => frame.type === 'call_tool').map((frame) => frame.args)
    // The stand-in agent answers as comfyui-mcp does: a list, then the new target.
    let answered = 0
    const serve = async () => {
      for (const frame of seen.frames.filter((f) => f.type === 'call_tool').slice(answered)) {
        answered++
        const { action, pod_id } = frame.args
        const text = action === 'list' ? '**My Pod** `abc123` — RUNNING · RTX 4090' : 'ok'
        if (action === 'connect') {
          send({ type: 'runpod_status', watching: true, pod_id, name: 'My Pod', status: 'RUNNING', comfyui_url: pod })
          send({ type: 'comfyui_target', url: pod, is_local: false })
        }
        if (action === 'use_local') send({ type: 'comfyui_target', url: new URL(page.url()).origin, is_local: true })
        send({ type: 'tool_result', cid: frame.cid, ok: true, result: [{ type: 'text', text }] })
      }
    }
    const until = (action: string) => expect.poll(async () => { await serve(); return calls().map((args) => args.action) }).toContain(action)
    const quiet = async () => {
      await page.waitForTimeout(3000)
      await serve()
      await expect(page.locator('.cmcp-confirmation')).toHaveCount(0)
      expect(dialogs).toEqual([])
    }

    await panel.root.getByRole('button', { name: 'Cloud' }).click()
    await until('list')
    const picker = page.locator('.cmcp-rp-podselect')
    await expect(picker).toHaveValue('abc123')
    await picker.selectOption('abc123')
    await page.locator('.cmcp-rp-connect').getByRole('button', { name: 'Connect', exact: true }).click()
    await until('connect')
    expect(calls()).toContainEqual({ action: 'connect', pod_id: 'abc123' })
    await expect(page.locator('.cmcp-rp-host')).toContainText('Rendering on RunPod')
    await quiet()

    await page.getByRole('button', { name: 'Use Local', exact: true }).click()
    await until('use_local')
    await expect(page.locator('.cmcp-rp-host')).toContainText('Rendering locally')
    await quiet()

    // Nor after a reload, and the shared setting is untouched.
    await open(panel)
    await connectedTo(panel, OWN)
    await quiet()
    expect(seen.written).not.toContain(REMOTE_COMFYUI)
    expect((await read(request))[REMOTE_COMFYUI] ?? '').toBe('')
    expect(JSON.stringify(seen.frames)).not.toContain('address_confirmed')
  })
})

test('only OK in the browser\'s own question counts', async ({ page, panel, request }) => {
  await write(request, { [BRIDGE]: REMOTE })
  await open(panel)
  await connectedTo(panel, OWN)
  await expect(notice(page, 'bridge').getByText("wasn't answered with OK")).toBeHidden()
  expect(await answer(page, 'bridge', false)).toContain(REMOTE)
  await expect(notice(page, 'bridge').getByText("wasn't answered with OK")).toBeVisible()
  // A browser that has no such question, or returns nothing from it.
  for (const kind of ['none', 'nothing', 'throws']) {
    await page.evaluate((how) => {
      (window as any).confirm = how === 'none' ? undefined : how === 'nothing' ? () => undefined : () => { throw new Error('blocked') }
    }, kind)
    await notice(page, 'bridge').getByRole('button').first().click()
    await expect(notice(page, 'bridge')).toContainText("wasn't answered with OK")
  }
  await page.waitForTimeout(1000)
  expect(remoteDials()).toEqual([])
  await expect(notice(page, 'bridge')).toBeVisible()
  await open(panel)
  await connectedTo(panel, OWN)
  await expect(notice(page, 'bridge')).toBeVisible()
})

test('the question names the address also when a user.css hides it in the notice', async ({ page, panel, request }) => {
  const file = '/userdata/user.css'
  const old = await request.get(file)
  const css = '.cmcp-confirmation code { display: none !important }'
  expect((await request.post(`${file}?overwrite=true`, { data: css, headers: { 'Content-Type': 'text/css' } })).ok()).toBe(true)
  try {
    await write(request, { [BRIDGE]: REMOTE })
    await open(panel)
    await connectedTo(panel, OWN)
    const button = notice(page, 'bridge').locator('button').first()
    await expect(notice(page, 'bridge').locator('code')).toBeHidden()
    let asked = ''
    page.once('dialog', (dialog) => { asked = dialog.message(); return dialog.dismiss() })
    await button.click()
    await expect.poll(() => asked).toContain(REMOTE)
    expect(asked).toContain("ComfyUI's settings name an address for the agent")
    await page.waitForTimeout(1000)
    expect(remoteDials()).toEqual([])
    expect(await page.evaluate(() => localStorage.getItem('comfyui-mcp.panel.confirmedAddresses'))).toBeNull()
  } finally {
    if (old.ok() && (await old.body()).length) await request.post(`${file}?overwrite=true`, { data: await old.body() })
    else await request.delete(file)
  }
})

test('another ComfyUI is named to the agent once it is confirmed', async ({ page, panel, request }) => {
  const hellos = () => seen.frames.filter((frame) => frame.type === 'hello')
  const named = () => hellos().map((frame) => frame.comfyui_url)
  await write(request, { [REMOTE_COMFYUI]: COMFYUI })
  await open(panel)
  await connectedTo(panel, OWN)
  const origin = new URL(page.url()).origin
  await expect(notice(page, 'comfyui')).toContainText(COMFYUI)
  await page.waitForTimeout(3500)
  expect([...new Set(named())]).toEqual([origin])
  expect(JSON.stringify(seen.frames)).not.toContain('address_confirmed')

  expect(await yes(page, 'comfyui')).toContain(COMFYUI)
  await expect.poll(() => named().at(-1)).toBe(COMFYUI)
  for (const hello of hellos()) expect(hello.address_confirmed, hello.comfyui_url).toBe(hello.comfyui_url === COMFYUI ? true : undefined)
  await expect(notice(page, 'comfyui')).toHaveCount(0)
  seen.frames = []
  await open(panel)
  await connectedTo(panel, OWN)
  expect((await read(request))[REMOTE_COMFYUI], 'still saved').toBe(COMFYUI)
  expect([...new Set(named())]).toEqual([COMFYUI])
  expect(hellos().every((hello) => hello.address_confirmed === true)).toBe(true)

  // Entered while the panel is open: asked for as well.
  await page.waitForTimeout(3000)
  await changeSetting(page, REMOTE_COMFYUI, 'https://second.test')
  await expect(notice(page, 'comfyui')).toContainText('https://second.test')
  expect(JSON.stringify(named())).not.toContain('second.test')
})

test('the API Keys window saves nothing until the new agent names its own address', async ({ page, panel, request }) => {
  const saved: string[] = []
  await page.route((url) => url.pathname === '/api/secrets', (route) => {
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' }
    if (route.request().method() === 'POST') saved.push(new URL(route.request().url()).origin)
    return route.fulfill({ headers: cors, json: { ok: true, slots: [{ id: 'a', label: 'A key', set: false }] } })
  })
  await write(request, { [BRIDGE]: REMOTE })
  await open(panel)
  await connectedTo(panel, OWN)
  const name = (console_url: string) =>
    seen.sockets.at(-1)!.send(JSON.stringify({ type: 'backends', backends: [], any_ready: true, console_url, console_token: 't' }))
  name('http://127.0.0.1:19197')
  await panel.openConnectionSettings()
  await panel.connectionPopover.getByRole('button', { name: 'API Keys' }).click()
  const input = page.locator('input[data-input]')
  await expect(input).toBeVisible()
  await input.fill('made-up-key')
  // The agent changes while the window is open.
  page.once('dialog', (dialog) => dialog.accept())
  await notice(page, 'bridge').getByRole('button').first().evaluate((button) => (button as HTMLElement).click())
  await connectedTo(panel, REMOTE)
  await page.locator('[data-save]').click()
  await expect(page.locator('[data-err]')).toContainText('Connect the panel first')
  expect(saved).toEqual([])

  name('http://agent.test')
  await expect(async () => {
    await page.locator('[data-save]').click()
    expect(saved).toEqual(['http://agent.test'])
  }).toPass()
})

test('"Don\'t use it" keeps the default address and leaves the setting as it is', async ({ page, panel, request }) => {
  await write(request, { [BRIDGE]: REMOTE })
  await open(panel)
  await connectedTo(panel, OWN)
  await notice(page, 'bridge').getByRole('button', { name: "Don't use it" }).click()
  await expect(notice(page, 'bridge')).toHaveCount(0)
  await panel.openConnectionSettings()
  const dials = seen.dialled.length
  await panel.reconnectButton.click()
  await expect.poll(() => seen.dialled.length).toBeGreaterThan(dials)
  await connectedTo(panel, OWN)
  await open(panel)
  await connectedTo(panel, OWN)
  await page.waitForTimeout(3500)
  await expect(notice(page, 'bridge')).toHaveCount(0)
  expect(remoteDials()).toEqual([])
  expect(seen.written).not.toContain(BRIDGE)
  expect((await read(request))[BRIDGE]).toBe(REMOTE)
})

test('another agent is picked: the address still waits for its confirmation', async ({ page, panel, request }) => {
  await write(request, { [BRIDGE]: REMOTE })
  await page.route('**/comfyui_mcp_panel/backends*', (route) => route.fulfill({
    json: { backends: ['claude', 'codex'].map((backend) => ({ backend, running: true, cli: true, auth: true, ready: true })), any_ready: true }
  }))
  await open(panel)
  await connectedTo(panel, OWN)
  const dials = seen.dialled.length
  await panel.root.locator('.cmcp-chip').first().click()
  await panel.root.locator('.cmcp-model-nav [data-view="provider"]').click()
  await panel.root.locator('.cmcp-popover-item.cmcp-provider').filter({ hasText: 'ChatGPT' }).first().click()
  await expect.poll(() => seen.dialled.length).toBeGreaterThan(dials)
  await page.waitForTimeout(1000)
  expect(remoteDials()).toEqual([])
  expect(seen.written).not.toContain(BRIDGE)
  await expect(notice(page, 'bridge')).toBeVisible()
})

test('only an address on another computer needs a question', async ({ page, panel, request }) => {
  await write(request, {
    [BRIDGE]: 'ws://127.0.0.1:9300', 'comfyui-mcp.ollama.baseUrl': OLLAMA, 'comfyui-mcp.custom.baseUrl': 'http://127.0.0.1:8000/v1'
  })
  await open(panel)
  await connectedTo(panel, 'ws://127.0.0.1:9300')
  await expect.poll(() => configs().at(-1)?.custom?.base_url).toBe('http://127.0.0.1:8000/v1')
  expect(JSON.stringify(configs()), 'it was never asked about').not.toContain('address_confirmed')
  await page.waitForTimeout(3000)
  await expect(page.locator('.cmcp-confirmation')).toHaveCount(1)
  await expect(notice(page, 'ollama')).toBeVisible()
})

for (const button of ['Reconnect', 'Connect'] as const) {
  test(`an address typed in the panel's own field counts as confirmed (${button})`, async ({ page, panel, request }) => {
    await write(request, { [BRIDGE]: REMOTE })
    await open(panel)
    await connectedTo(panel, OWN)
    await expect(notice(page, 'bridge')).toBeVisible()
    await panel.openConnectionSettings()
    if (button === 'Connect') await panel.disconnectButton.click()
    if (!(await panel.connectionPopover.isVisible())) await panel.openConnectionSettings()
    if (!(await panel.bridgeUrlInput.isVisible())) await panel.connectionPopover.locator('button[aria-controls$="-advanced"]').click()
    await panel.bridgeUrlInput.fill(REMOTE)
    await (button === 'Connect' ? panel.connectButton : panel.reconnectButton).click()
    await connectedTo(panel, REMOTE)
    await expect(page.locator('.cmcp-confirmation')).toHaveCount(0)
    seen.frames = []
    await open(panel)
    await connectedTo(panel, REMOTE)
    await expect(page.locator('.cmcp-confirmation')).toHaveCount(0)
  })
}

test('a change of the setting while the panel is open asks as well', async ({ page, panel }) => {
  await open(panel)
  await connectedTo(panel, OWN)
  await page.waitForTimeout(3000)
  await changeSetting(page, BRIDGE, REMOTE)
  await expect(notice(page, 'bridge')).toContainText(REMOTE)
  await changeSetting(page, 'comfyui-mcp.custom.baseUrl', CUSTOM)
  await expect(notice(page, 'custom')).toContainText(CUSTOM)
  await page.waitForTimeout(1000)
  expect(remoteDials()).toEqual([])
  expect(JSON.stringify(configs())).not.toContain('custom.test')
})

test('the message box stays in view next to several questions', async ({ page, panel, request }) => {
  await write(request, {
    [BRIDGE]: REMOTE, 'comfyui-mcp.ollama.baseUrl': OLLAMA, 'comfyui-mcp.custom.baseUrl': CUSTOM, [REMOTE_COMFYUI]: COMFYUI
  })
  await page.setViewportSize({ width: 1000, height: 640 })
  await open(panel)
  await expect(page.locator('.cmcp-confirmation')).toHaveCount(4)
  for (const height of [640, 560]) {
    await page.setViewportSize({ width: 1000, height })
    for (const kind of ['bridge', 'ollama', 'custom', 'comfyui']) {
      await notice(page, kind).getByRole('button', { name: "Don't use it" }).scrollIntoViewIfNeeded()
      await expect(notice(page, kind).getByRole('button', { name: "Don't use it" })).toBeInViewport({ ratio: 1 })
      await expect(panel.sendButton).toBeInViewport({ ratio: 1 })
      await expect(panel.composerInput).toBeInViewport({ ratio: 1 })
    }
  }
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT })
  await notice(page, 'custom').getByRole('button', { name: "Don't use it" }).click()
  await expect(page.locator('.cmcp-confirmation')).toHaveCount(3)
})

test('base URLs go to the agent once they are confirmed, the other settings at once', async ({ page, panel, request }) => {
  await write(request, {
    'comfyui-mcp.ollama.api': 'openai', 'comfyui-mcp.ollama.baseUrl': OLLAMA, 'comfyui-mcp.custom.baseUrl': CUSTOM
  })
  await open(panel)
  await connectedTo(panel, OWN)
  await expect.poll(() => configs().length).toBeGreaterThan(0)
  expect(configs().at(-1)!.ollama).not.toHaveProperty('api')
  for (const [kind, url] of [['ollama', OLLAMA], ['custom', CUSTOM]]) await expect(notice(page, kind)).toContainText(url)
  expect(JSON.stringify(configs())).not.toMatch(/ollama\.test|custom\.test|base_url/)

  await yes(page, 'ollama')
  await expect.poll(() => configs().at(-1)!.ollama.base_url).toBe(OLLAMA)
  expect(configs().at(-1)!.ollama.api).toBe('openai')
  expect(configs().at(-1)!.ollama.address_confirmed).toBe(true)
  expect(JSON.stringify(configs())).not.toContain('custom.test')
  expect(JSON.stringify(configs().map((frame) => frame.custom ?? {}))).not.toContain('address_confirmed')
  await yes(page, 'custom')
  await expect.poll(() => configs().at(-1)!.custom?.base_url).toBe(CUSTOM)
  expect(configs().at(-1)!.custom.address_confirmed).toBe(true)
  await expect(page.locator('.cmcp-confirmation')).toHaveCount(0)

  seen.frames = []
  await open(panel)
  await connectedTo(panel, OWN)
  await expect.poll(() => configs().at(-1)?.custom?.base_url).toBe(CUSTOM)
  expect(configs().at(-1)!.ollama).toMatchObject({ base_url: OLLAMA, address_confirmed: true })
  expect(configs().at(-1)!.custom.address_confirmed).toBe(true)
})

test('"Don\'t use it" for a base URL clears the one the agent has, once', async ({ page, panel, request }) => {
  const cleared = () => seen.frames.filter((frame) => frame.type === 'set_config')
    .flatMap((frame) => ['ollama', 'custom'].filter((kind) => frame[kind]?.base_url !== undefined).map((kind) => [kind, frame[kind].base_url]))
  await write(request, { 'comfyui-mcp.ollama.api': 'openai', 'comfyui-mcp.ollama.baseUrl': OLLAMA, 'comfyui-mcp.custom.baseUrl': CUSTOM })
  await open(panel)
  await connectedTo(panel, OWN)
  await expect(notice(page, 'custom')).toBeVisible()
  await page.waitForTimeout(3000)
  expect(cleared()).toEqual([])
  await notice(page, 'ollama').getByRole('button', { name: "Don't use it" }).click()
  await expect.poll(cleared).toEqual([['ollama', '']])
  await notice(page, 'custom').getByRole('button', { name: "Don't use it" }).click()
  await expect.poll(cleared).toEqual([['ollama', ''], ['custom', '']])

  seen.frames = []
  await open(panel)
  await connectedTo(panel, OWN)
  await page.waitForTimeout(3500)
  await expect(page.locator('.cmcp-confirmation')).toHaveCount(0)
  expect(cleared()).toEqual([])
  expect(JSON.stringify(seen.frames)).not.toMatch(/"api":"openai"/)
})

test('an address for Ollama is shown, confirmed and sent with its port', async ({ page, panel, request }) => {
  const full = 'http://ollama.test:11434'
  await write(request, { 'comfyui-mcp.ollama.baseUrl': 'ollama.test' })
  await open(panel)
  await connectedTo(panel, OWN)
  await expect(notice(page, 'ollama').locator('code')).toHaveText(full)
  expect((await yes(page, 'ollama')).split('\n')).toContain(full)
  await expect.poll(() => configs().at(-1)?.ollama).toMatchObject({ base_url: full, address_confirmed: true })
  expect(JSON.stringify(configs())).not.toContain('"ollama.test"')
})

test('"Don\'t use it" without an agent reaches the next one that connects, once', async ({ page, panel, request }) => {
  const cleared = () => seen.frames.filter((frame) => frame.type === 'set_config' && frame.custom?.base_url !== undefined).map((frame) => frame.custom.base_url)
  await write(request, { 'comfyui-mcp.custom.baseUrl': CUSTOM })
  seen.noAgent = true
  await open(panel)
  await notice(page, 'custom').getByRole('button', { name: "Don't use it" }).click()
  await expect(panel.root).toContainText('now or when it next connects')
  for (const expected of [[''], [], []]) {
    seen.noAgent = false
    seen.frames = []
    await open(panel)
    await connectedTo(panel, OWN)
    await page.waitForTimeout(3000)
    expect(cleared()).toEqual(expected)
  }
})

test('no agent is started here while the settings name one elsewhere', async ({ page, panel, request }) => {
  test.setTimeout(120_000)
  const notRunning = panel.root.getByText("The agent isn't running.")
  seen.noAgent = true
  await open(panel) // nothing named: started by itself, as before
  await expect.poll(() => seen.starts, { timeout: 15_000 }).toBeGreaterThan(0)
  await expect(notRunning).toBeVisible({ timeout: 15_000 })

  await write(request, { [BRIDGE]: REMOTE })
  await open(panel)
  await expect(notice(page, 'bridge')).toBeVisible()
  seen.starts = 0
  await page.waitForTimeout(15_000)
  expect(seen.starts).toBe(0)
  await expect(notRunning).toHaveCount(0)

  await notice(page, 'bridge').getByRole('button', { name: "Don't use it" }).click()
  await expect(notRunning).toBeVisible()
  await open(panel)
  await expect(notRunning).toBeVisible({ timeout: 8000 })
  await page.waitForTimeout(8000)
  expect(seen.starts).toBe(0)
  await panel.root.getByRole('button', { name: 'Connect', exact: true }).last().click()
  await expect.poll(() => seen.starts, { timeout: 15_000 }).toBeGreaterThan(0)
})

test('an agent that goes away is not reported while an address waits for an answer', async ({ page, panel, request }) => {
  test.setTimeout(90_000)
  await write(request, { [BRIDGE]: REMOTE })
  await open(panel)
  await connectedTo(panel, OWN)
  await expect(notice(page, 'bridge')).toBeVisible()
  seen.starts = 0
  seen.noAgent = true
  for (const ws of seen.sockets) await ws.close()
  await expect.poll(() => panel.status()).not.toBe('connected')
  await page.waitForTimeout(16_000) // the panel gives a restart 10 s
  await expect(panel.root.getByText("The agent isn't running.")).toHaveCount(0)
  expect(seen.starts).toBe(0)
})

const choose = (page: Page, provider: string) => page.addInitScript((id) => {
  localStorage.setItem('comfyui-mcp.panel.backend', id)
  localStorage.setItem('comfyui-mcp.providerChoiceConfirmed', '1')
}, provider)
const greeted = () => [...new Set(seen.frames.filter((frame) => frame.type === 'hello').map((frame) => frame.backend))]

for (const [provider, address, olderAgent] of [['custom', CUSTOM, false], ['ollama', OLLAMA, false], ['custom', CUSTOM, true]] as const) {
  test(`${provider} stays chosen while its address waits, and gets the message after the yes${olderAgent ? ' (older agent)' : ''}`, async ({ page, panel, request }) => {
    test.setTimeout(60_000)
    seen.addresses = {}
    seen.olderAgent = olderAgent
    await write(request, { [`comfyui-mcp.${provider}.baseUrl`]: address })
    await panel.goto()
    await choose(page, provider)
    await page.reload()
    await panel.openSidebar()
    await expect(notice(page, provider)).toBeVisible()
    await expect.poll(() => greeted()).toEqual([provider])
    await page.waitForTimeout(3000)
    await panel.sendMessage('first')
    await expect(panel.root.getByText("that isn't confirmed in this browser")).toHaveCount(2) // the question and the answer in the chat
    await expect(panel.composerInput).toHaveValue('first')
    await page.waitForTimeout(1500)
    expect(seen.messages).toEqual([])
    expect(greeted()).toEqual([provider])

    await yes(page, provider)
    await panel.waitForStatus('connected')
    await panel.composerInput.press('Enter')
    await expect.poll(() => seen.messages).toEqual([`${provider} ${address} first`])
    expect(greeted()).toEqual([provider])
  })
}

for (const provider of ['custom', 'ollama']) {
  test(`${provider} at an address on this computer connects to an agent that doesn't know it yet`, async ({ page, panel, request }) => {
    const own = 'http://127.0.0.1:8000/v1'
    seen.addresses = {}
    await write(request, { [`comfyui-mcp.${provider}.baseUrl`]: own })
    await panel.goto()
    await choose(page, provider)
    await page.reload()
    await panel.openSidebar()
    await panel.waitForStatus('connected')
    await panel.sendMessage('first')
    await expect.poll(() => seen.messages).toEqual([`${provider} ${own} first`])
    expect(greeted()).toEqual([provider])
  })
}

test('only the answer about a base URL names New chat', async ({ page, panel, request }) => {
  await write(request, {
    [BRIDGE]: REMOTE, 'comfyui-mcp.ollama.baseUrl': OLLAMA, 'comfyui-mcp.custom.baseUrl': CUSTOM, [REMOTE_COMFYUI]: COMFYUI
  })
  await open(panel)
  await connectedTo(panel, OWN)
  const said = panel.root.getByText("This browser doesn't use that address.")
  const named = panel.root.getByText("A chat that's already open may keep using it until you press New chat.")
  for (const [i, [kind, count]] of ([['bridge', 0], ['comfyui', 0], ['ollama', 1], ['custom', 2]] as const).entries()) {
    await notice(page, kind).getByRole('button', { name: "Don't use it" }).click()
    await expect(said).toHaveCount(i + 1)
    await expect(named).toHaveCount(count)
  }
})

for (const ms of [0, 4000]) {
  test(`a confirmed ComfyUI is named to the agent when the settings take ${ms} ms`, async ({ page, panel, request }) => {
    await write(request, { [REMOTE_COMFYUI]: COMFYUI })
    await page.addInitScript((address) => {
      localStorage.setItem('comfyui-mcp.panel.confirmedAddresses', JSON.stringify({ comfyui: { use: [address] } }))
    }, COMFYUI)
    await page.route((url) => /\/settings\/?$/.test(url.pathname), async (route) => {
      await new Promise((resolve) => setTimeout(resolve, ms))
      await route.continue()
    })
    await open(panel)
    await connectedTo(panel, OWN)
    await page.waitForTimeout(3000)
    const named = seen.frames.filter((frame) => frame.type === 'hello').map((frame) => frame.comfyui_url)
    expect([...new Set(named)]).toEqual([COMFYUI])
  })
}

test('a confirmed address with another user or query is asked about again', async ({ page, panel, request }) => {
  await write(request, { 'comfyui-mcp.custom.baseUrl': CUSTOM })
  await open(panel)
  await connectedTo(panel, OWN)
  await yes(page, 'custom')
  await expect.poll(() => configs().at(-1)?.custom?.base_url).toBe(CUSTOM)
  await page.waitForTimeout(3000)
  for (const [address, shown] of [['https://user:word@custom.test/v1', 'https://***@custom.test/v1'], [`${CUSTOM}?to=b`, `${CUSTOM}?to=b`]]) {
    seen.frames = []
    await changeSetting(page, 'comfyui-mcp.custom.baseUrl', address)
    await expect(notice(page, 'custom').locator('code')).toHaveText(shown)
    const asked = await answer(page, 'custom', false)
    expect(asked.split('\n')).toContain(shown)
    expect(asked).not.toContain('word')
    await page.waitForTimeout(500)
    expect(JSON.stringify(configs())).not.toContain('custom.test')
  }
})

test('a link with another pairing code asks before it replaces the saved one', async ({ page, panel }) => {
  const [first, second] = ['A', 'B'].map((letter) => letter.repeat(43))
  const saved = () => page.evaluate(() => localStorage.getItem('cmcp.bridgePairingKey'))
  const link = async (code: string) => {
    await page.goto('about:blank')
    await page.goto(`/#cmcp-pair=${code}`)
    await page.waitForFunction(() => (window as any).comfyAPI?.app?.app?.extensionManager)
    await panel.openSidebar()
    expect(page.url()).not.toContain('cmcp-pair')
  }
  for (const time of ['the first code', 'the same code again']) {
    await link(first)
    expect(await saved(), time).toBe(first)
    await expect(notice(page, 'pairing')).toHaveCount(0)
  }
  await link(second)
  await expect(notice(page, 'pairing')).toBeVisible()
  expect(await saved()).toBe(first)
  await notice(page, 'pairing').getByRole('button', { name: 'Keep the saved code' }).click()
  await expect(notice(page, 'pairing')).toHaveCount(0)
  expect(await saved()).toBe(first)

  await link(second)
  await yes(page, 'pairing')
  await expect(notice(page, 'pairing')).toHaveCount(0)
  expect(await saved()).toBe(second)
})

test('the key prompts name the address and the agent they are for', async ({ page, panel, request }) => {
  await write(request, { [BRIDGE]: REMOTE, 'comfyui-mcp.custom.baseUrl': CUSTOM })
  await open(panel)
  await connectedTo(panel, OWN)
  const card = page.locator('.cmcp-secret').last()
  const ask = async (id: string) => {
    await page.evaluate((key) => {
      const w = window as any
      const setting = (w.comfyAPI?.app?.app ?? w.app).ui.settings.settingsParamLookup[key]
      setting.type().querySelector('button').click()
    }, id)
    await expect(card).toBeVisible()
  }
  await ask('comfyui-mcp.setOpenrouterKey')
  await expect(card).toContainText('https://openrouter.ai/api/v1')
  await expect(card).not.toContainText('It goes to the agent at')
  await ask('comfyui-mcp.setCustomEndpointKey')
  await expect(card).toContainText("The agent's own settings decide")
  await expect(card).not.toContainText('custom.test')

  await yes(page, 'custom')
  await ask('comfyui-mcp.setCustomEndpointKey')
  await expect(card).toContainText(CUSTOM)
  const early = card.locator('input')
  await early.evaluate((input) => input.setAttribute('data-early', ''))

  await yes(page, 'bridge')
  await connectedTo(panel, REMOTE)
  await page.locator('[data-early]').fill('made-up-key')
  await page.locator('[data-early]').press('Enter')
  await page.waitForTimeout(500)
  expect(seen.frames.filter((f) => f.type === 'set_secret'), 'the card named another agent').toEqual([])

  await ask('comfyui-mcp.setCustomEndpointKey')
  await expect(card).toContainText('It goes to the agent at')
  await expect(card).toContainText(REMOTE)
  await card.locator('input').fill('made-up-key')
  await card.locator('input').press('Enter')
  await expect.poll(() => seen.frames.filter((f) => f.type === 'set_secret').map((f) => [f.to, f.key])).toEqual([[REMOTE, 'COMFYUI_MCP_CUSTOM_API_KEY']])
})
