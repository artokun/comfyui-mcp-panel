/**
 * Tier 1: Ollama servers in the model picker. The stand-in agent answers scans the way
 * comfyui-mcp does, and every frame the page sends is recorded.
 */
import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/panelTest'
import type { PanelPage } from './fixtures/PanelPage'
import { routeWorktreeSource } from './fixtures/worktreeSource'

const BOX = 'http://gpu-box:11434'
const LOCKED = 'https://locked.test/v1'
const KEY = 'made-up-key'
const HERE = 'http://127.0.0.1:11434'

type Frame = { type: string; [key: string]: any }
interface Agent { backend: string; old: boolean; fixed: boolean; at: string; keys: Set<string>; frames: Frame[]; down: Set<string> }
let agent: Agent

const model = (id: string, size = 2e9) => ({ id, size, params: '3.2B', tools: true })
function scan(frame: Frame) {
  const typed = String(frame.address)
  if (typed === '' || typed === HERE) return { status: 'found', address: HERE, api: 'ollama', models: [model('small:1b')] }
  if (agent.down.has(typed)) return { status: 'unreachable', address: BOX, api: 'ollama', models: [] }
  if (typed.includes('gpu-box')) return { status: 'found', address: BOX, api: 'ollama', models: [model('llama3.2:3b'), model('qwen3:8b')] }
  if (typed.includes('locked.test')) {
    if (frame.key === KEY) agent.keys.add(LOCKED)
    if (agent.keys.has(LOCKED)) return { status: 'found', address: LOCKED, api: 'openai', keySent: true, models: [{ id: 'team-model' }] }
    return { status: 'needs_key', address: LOCKED, api: 'openai', keySent: !!frame.key, models: [] }
  }
  return { status: 'bad_address', address: typed, api: 'ollama', models: [] }
}

test.beforeEach(async ({ page, context, panel: _ }) => {
  await routeWorktreeSource(context)
  agent = { backend: 'ollama', old: false, fixed: false, at: HERE, keys: new Set(), frames: [], down: new Set() }
  await page.routeWebSocket(/:(919\d|9180|9300)\b/, (ws) => {
    if (!ws.url().includes(':9300')) return void ws.close() // never a real agent on this machine
    const send = (frame: unknown) => ws.send(JSON.stringify(frame))
    const backends = () => send({
      type: 'backends', any_ready: true, discovery_complete: true,
      backends: ['ollama', 'openrouter'].map((backend) => ({ backend, cli: true, auth: true, ready: true, available: true })),
      ...(agent.old ? {} : { model_servers: { ollama: { address: agent.at, api: agent.at.endsWith('/v1') ? 'openai' : 'ollama', fixed: agent.fixed } } })
    })
    ws.onMessage((data) => {
      const frame = JSON.parse(String(data)) as Frame
      agent.frames.push(frame)
      if (frame.type === 'hello') {
        backends()
        send({ type: 'ack', kind: 'ready', backend: agent.backend })
        send({ type: 'models', models: [{ value: 'small:1b', displayName: 'small:1b' }], current: 'small:1b', backend: agent.backend })
      }
      if (frame.type === 'scan_model_server' && !agent.old) send({ type: 'model_server_scan', cid: frame.cid, ...scan(frame) })
      if (frame.type === 'set_config' && frame.ollama?.base_url !== undefined && frame.ollama.base_url !== agent.at) {
        agent.at = frame.ollama.base_url || HERE
        backends()
      }
    })
  })
})

async function open(page: Page, panel: PanelPage) {
  await panel.goto()
  await page.addInitScript((backend) => {
    localStorage.setItem('comfyui-mcp.panel.backend', backend)
    localStorage.setItem('comfyui-mcp.providerChoiceConfirmed', '1')
  }, agent.backend)
  await page.reload()
  await panel.openSidebar()
  await panel.setBridgeUrl('ws://127.0.0.1:9300')
  await panel.connect()
  await panel.waitForStatus('connected')
  await openPicker(page)
}
const openPicker = (page: Page) => page.locator('.cmcp-composer .cmcp-chip').first().click()
const add = (page: Page) => page.getByRole('button', { name: 'Add an Ollama server' })
const address = (page: Page) => page.getByLabel('Address of the Ollama server')
const row = (page: Page, server: string, name: string) => page.locator(`[data-server="${server}"] .cmcp-modelrow`, { hasText: name })
const sent = (type: string) => agent.frames.filter((frame) => frame.type === type)
const chosen = () => sent('set_config').filter((frame) => frame.ollama?.base_url).at(-1)?.ollama
/** gpu-box was added on an earlier visit. */
const remember = (page: Page) =>
  page.addInitScript((address) => localStorage.setItem('comfyui-mcp.panel.modelServers', JSON.stringify([{ address, api: 'ollama' }])), BOX)
async function scanFor(page: Page, typed: string) {
  await add(page).click()
  await expect(address(page)).toBeFocused()
  await address(page).fill(typed)
  await address(page).press('Enter')
}

test('typing an address and one click use a model on another computer', async ({ page, panel }) => {
  await open(page, panel)
  await scanFor(page, 'gpu-box')
  await expect(page.locator(`[data-server="${BOX}"]`)).toContainText('gpu-box')
  expect(chosen()?.base_url).not.toBe(BOX) // nothing changes before the click
  await row(page, BOX, 'qwen3:8b').click()
  await expect.poll(chosen).toMatchObject({ base_url: BOX, api: 'ollama' })
  await expect(panel.root).toContainText(/Model → qwen3:8b on .?gpu-box.?\./)
  await expect(page.locator('.cmcp-confirmation')).toHaveCount(0)

  // It is back under Recently used, with its server, after a model on this computer.
  await openPicker(page)
  await row(page, '', 'small:1b').click()
  await expect(panel.root).toContainText('Model → small:1b on this computer.')
  await openPicker(page)
  const recent = page.locator('.cmcp-option-row', { hasText: 'qwen3:8b' }).locator('.cmcp-modelrow')
  await expect(recent).toContainText('gpu-box')
  const before = sent('set_config').length
  await recent.click()
  await expect.poll(() => sent('set_config').length).toBeGreaterThan(before)
  expect(chosen()).toMatchObject({ base_url: BOX })
})

test('a key is asked for only when the server wants one, and stays out of the browser', async ({ page, panel }) => {
  await open(page, panel)
  await add(page).click()
  await expect(page.locator('.cmcp-server-field input[type=password]')).toHaveCount(0)
  await address(page).fill('https://locked.test')
  await address(page).press('Enter')
  const key = page.getByLabel('Key for locked.test')
  await expect(key).toBeFocused()
  await expect(key).toHaveAttribute('type', 'password')
  await key.fill('wrong')
  await key.press('Enter')
  await expect(page.locator('.cmcp-server-add')).toContainText("doesn't accept this key")
  await expect(key).toHaveValue('')
  await key.fill(KEY)
  await key.press('Enter')
  await row(page, 'https://locked.test', 'team-model').click()
  await expect.poll(chosen).toMatchObject({ base_url: LOCKED, api: 'openai' })
  const kept = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]))
  expect(kept).toContain('locked.test')
  expect(kept).not.toContain(KEY)
  expect(new Set(agent.frames.filter((frame) => JSON.stringify(frame).includes(KEY)).map((frame) => frame.type))).toEqual(new Set(['scan_model_server']))
})

test('a user name and password in the address are never sent', async ({ page, panel }) => {
  await open(page, panel)
  await scanFor(page, 'https://me:made-up@gpu-box')
  await expect(page.locator('.cmcp-server-add')).toContainText('Leave the user name and password out')
  expect(JSON.stringify(agent.frames)).not.toContain('made-up')
})

test('a server that is down says so, scans again, and can be removed with its key', async ({ page, panel }) => {
  agent.down.add(BOX)
  await remember(page)
  await open(page, panel)
  const group = page.locator(`[data-server="${BOX}"]`)
  await expect(group).toContainText("Can't reach")
  agent.down.clear()
  await group.getByRole('button', { name: 'Scan gpu-box again' }).click()
  await expect(row(page, BOX, 'qwen3:8b')).toBeVisible()
  await group.getByRole('button', { name: 'Remove gpu-box' }).click()
  await expect(group).toHaveCount(0)
  await expect.poll(() => sent('forget_model_server').map((frame) => frame.address)).toEqual([BOX])
})

test('searching "llama" finds the models, not everything from Ollama', async ({ page, panel }) => {
  await remember(page)
  await open(page, panel)
  await expect(row(page, BOX, 'qwen3:8b')).toBeVisible()
  const search = page.locator('.cmcp-modelsearch-input')
  const names = page.locator('.cmcp-modelrow .lbl')
  await search.fill('llama')
  await expect(names).toHaveText(['llama3.2:3b'])
  await search.fill('ollama')
  await expect(names).toHaveCount(3)
  await search.fill('gpu-box qwen')
  await expect(names).toHaveText(['qwen3:8b'])
})

test('an older agent explains itself only to someone who uses Ollama', async ({ page, panel }) => {
  agent.old = true
  agent.backend = 'openrouter'
  await open(page, panel)
  const reason = page.locator('.cmcp-server-add', { hasText: 'Update comfyui-mcp' })
  await expect(add(page)).toBeVisible()
  await expect(reason).toHaveCount(0)
  await add(page).click()
  await expect(reason).toBeVisible()
  expect(sent('scan_model_server')).toEqual([])
})

test('an older agent with Ollama in use says it at once', async ({ page, panel }) => {
  agent.old = true
  await open(page, panel)
  await expect(page.locator('.cmcp-server-add')).toContainText('Update comfyui-mcp to add a server here')
  await expect(add(page)).toHaveCount(0)
})

test('an address that is set where comfyui-mcp starts can not be changed here', async ({ page, panel }) => {
  agent.fixed = true
  agent.at = BOX
  await open(page, panel)
  await expect(row(page, BOX, 'qwen3:8b')).toBeVisible()
  await expect(page.locator('.cmcp-server-add')).toContainText("can't be changed here")
  await expect(add(page)).toHaveCount(0)
})

test('an older agent gets no recent model from an address that is not confirmed', async ({ page, panel }) => {
  agent.old = true
  // ComfyUI's settings name the server, but nobody confirmed it here, so the agent isn't on it.
  await page.route(/\/api\/settings$/, async (route) => {
    if (route.request().method() !== 'GET') return void route.fulfill({ status: 200, body: '' })
    const response = await route.fetch()
    await route.fulfill({ response, json: { ...(await response.json()), 'comfyui-mcp.ollama.baseUrl': BOX } })
  })
  await page.addInitScript(([box]) => localStorage.setItem('comfyui-mcp.panel.modelRecents', JSON.stringify([
    { provider: 'ollama', id: 'qwen3:8b', label: 'qwen3:8b', server: box, api: 'ollama', serverName: 'gpu-box' },
    { provider: 'ollama', id: 'small:1b', label: 'small:1b', server: '', api: 'ollama' }
  ])), [BOX])
  await open(page, panel)
  await expect(page.locator('.cmcp-confirmation', { hasText: BOX })).toBeVisible()
  await expect(page.locator('.cmcp-modelrow', { hasText: 'small:1b' }).first()).toBeVisible()
  await expect(page.locator('.cmcp-modelrow', { hasText: 'qwen3:8b' })).toHaveCount(0)
})
