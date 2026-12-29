/**
 * Tier 1: Ollama servers in the model picker. The stand-in agent answers scans the way
 * comfyui-mcp does, with its API Keys console, and every frame the page sends is recorded.
 */
import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/panelTest'
import type { PanelPage } from './fixtures/PanelPage'
import { routeWorktreeSource } from './fixtures/worktreeSource'

const BOX = 'http://gpu-box:11434'
const LOADED = 'qwen2.5-coder:32b-instruct-q4_K_M'
const BIG = 'http://big-box:11434'
const LOCKED = 'https://locked.test/v1'
const KEY = 'made-up-key'
const HERE = 'http://127.0.0.1:11434'
const CONSOLE = 'http://127.0.0.1:9301'

type Frame = { type: string; [key: string]: any }
interface Agent { backend: string; old: boolean; fixed: boolean; silent: boolean; at: string; key: string; asked: boolean; console: boolean; held: boolean; frames: Frame[]; down: Set<string>; push: (frame: unknown) => void }
let agent: Agent

const model = (id: string, more = {}) => ({ id, size: 2e9, params: '3.2B', tools: true, ...more })
function scan(frame: Frame) {
  const typed = String(frame.address)
  if (typed === '' || typed === HERE) return { status: 'found', address: HERE, api: 'ollama', auto: 'small:1b', models: [model('small:1b')] }
  if (typed.includes('gpu-box')) {
    if (agent.down.has(BOX)) return { status: 'unreachable', reason: 'refused', address: BOX, api: 'ollama', models: [] }
    return { status: 'found', address: BOX, api: 'ollama', auto: LOADED, models: [model('llama3.2:3b'), model('qwen3:8b'), model(LOADED, { loaded: true })] }
  }
  if (typed.includes('locked.test')) {
    if (agent.key === KEY) return { status: 'found', address: LOCKED, api: 'openai', keySent: true, auto: null, models: [{ id: 'team-model' }] }
    return { status: 'needs_key', address: LOCKED, api: 'openai', keySent: !!agent.key, models: [] }
  }
  if (typed.includes('big-box')) return { status: 'found', address: BIG, api: 'ollama', auto: null, models: [model('giant:120b', { size: 90e9 })] }
  // Without https, and at Ollama's port.
  if (typed.includes('plain-box')) return { status: 'found', address: 'http://plain-box:11434', api: 'ollama', models: [model('qwen3:8b')] }
  return { status: 'bad_address', address: typed, api: 'ollama', models: [] }
}

const LOCKED_ID = 'ollama:https://locked.test'
const keyState = () => (agent.key ? (agent.key === KEY ? 'accepted' : 'refused') : 'missing')
const keyEntry = () => ({ id: LOCKED_ID, label: 'Ollama · locked.test', set: !!agent.key, masked: agent.key ? '••••' : '', state: keyState() })
const saveKey = (value: string) => {
  agent.key = value
  return { ok: true, masked: '••••', state: keyState() }
}

test.beforeEach(async ({ page, context, panel: _ }) => {
  await routeWorktreeSource(context)
  agent = { backend: 'ollama', old: false, fixed: false, silent: false, at: HERE, key: '', asked: false, console: true, held: true, frames: [], down: new Set(), push: () => {} }
  await page.route(`${CONSOLE}/api/secrets**`, async (route) => {
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }
    if (!agent.console) return void route.abort()
    if (route.request().method() === 'OPTIONS') return void route.fulfill({ status: 204, headers })
    if (route.request().method() === 'POST') {
      await route.fulfill({ headers, json: { slot: LOCKED_ID, ...saveKey(route.request().postDataJSON().value) } })
      return void agent.push({ type: 'model_server_key', address: 'https://locked.test' })
    }
    const slots = [{ id: 'civitai', label: 'CivitAI', set: false }, ...(agent.asked ? [keyEntry()] : [])]
    await route.fulfill({ headers, json: { ok: true, slots } })
  })
  await page.routeWebSocket(/:(919\d|9180|9300)\b/, (ws) => {
    if (!ws.url().includes(':9300')) return void ws.close() // never a real agent on this machine
    const send = (agent.push = (frame: unknown) => ws.send(JSON.stringify(frame)))
    const backends = () => send({
      type: 'backends', any_ready: true, discovery_complete: true, console_url: CONSOLE, console_token: 'made-up',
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
      if (frame.type === 'scan_model_server' && !agent.old && !agent.silent) send({ type: 'model_server_scan', cid: frame.cid, ...scan(frame) })
      if (frame.type === 'want_model_server_key') {
        agent.asked = true
        send({ type: 'model_server_key_entry', cid: frame.cid, entry: keyEntry() })
      }
      if (frame.type === 'save_model_server_key') {
        send({ type: 'model_server_key_entry', cid: frame.cid, ...saveKey(frame.value) })
        send({ type: 'model_server_key', address: 'https://locked.test' })
      }
      if (frame.type === 'send_held') send({ type: 'held_sent', cid: frame.cid, sent: agent.held })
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
const row = (page: Page, server: string, name: string) => page.locator(`[data-server="${server}"] .cmcp-modelrow:not([data-model=""])`, { hasText: name })
const auto = (page: Page, server: string) => page.locator(`[data-server="${server}"] [data-model=""]`)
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
/** Like Ctrl+V, but the clipboard of this computer stays as it is. */
const paste = (page: Page, text: string) => page.evaluate((text) => {
  const clipboardData = new DataTransfer()
  clipboardData.setData('text/plain', text)
  const field = document.activeElement!
  if (!field.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))) return
  document.execCommand('insertText', false, text)
  field.dispatchEvent(new InputEvent('input', { inputType: 'insertFromPaste', bubbles: true }))
}, text)
const search = (page: Page) => page.locator('.cmcp-modelsearch-input')
const group = (page: Page, server: string) => page.locator(`[data-server="${server}"]`)
const credentials = (page: Page) => page.locator('[data-cmcp-credentials]')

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

test('an address pasted into the search box is scanned, and Enter uses Auto there', async ({ page, panel }) => {
  await open(page, panel)
  await expect(search(page)).toBeFocused()
  await paste(page, 'OLLAMA_HOST="http://gpu-box:11434/"')
  await expect(page.locator('.cmcp-modelrow.active')).toHaveAccessibleName(`Auto, ${LOADED}`)
  await page.keyboard.press('Enter')
  await expect.poll(chosen).toMatchObject({ base_url: BOX, model: '' })
  await expect(page.locator('.cmcp-composer-input')).toBeFocused()
  await expect(page.locator('.cmcp-confirmation')).toHaveCount(0)
})

test('pasting into the address field starts the scan, and Escape goes back one step at a time', async ({ page, panel }) => {
  await open(page, panel)
  await add(page).click()
  await expect(address(page)).toBeFocused()
  agent.silent = true
  await paste(page, 'gpu-box')
  await expect(page.locator('.cmcp-server-add')).toContainText('Looking for models')
  await page.keyboard.press('Escape') // the scan, and the agent stops asking too
  await expect.poll(() => sent('cancel_model_server_scan').map((frame) => frame.cid)).toEqual([sent('scan_model_server').at(-1)!.cid])
  await expect(page.locator('.cmcp-server-add')).not.toContainText('Looking for models')
  await expect(address(page)).toHaveValue('gpu-box')
  await page.keyboard.press('Escape') // the field
  await expect(address(page)).toHaveCount(0)
  await expect(page.locator('.cmcp-model-pop')).toBeVisible()
  await page.keyboard.press('Escape') // the picker
  await expect(page.locator('.cmcp-model-pop')).toBeHidden()
})

test('a key goes in under API Keys, and the models appear by themselves', async ({ page, panel }) => {
  await open(page, panel)
  await scanFor(page, 'https://locked.test')
  const locked = group(page, 'https://locked.test')
  await expect(locked).toContainText('asks for a key')
  await expect(page.locator('.cmcp-model-pop input[type=password]')).toHaveCount(0)
  await locked.getByRole('button', { name: 'Add key' }).click()
  const key = credentials(page).getByLabel('Ollama · locked.test')
  await expect(key).toBeFocused()
  await key.fill('wrong')
  await key.press('Enter')
  await expect(credentials(page)).toContainText('wrong key')
  await expect(locked).toContainText("doesn't accept the key")
  await expect(locked.getByRole('button', { name: 'Change key' })).toBeAttached()
  await key.fill(KEY)
  await key.press('Enter')
  await expect(credentials(page)).toHaveCount(0)
  await row(page, 'https://locked.test', 'team-model').click()
  await expect.poll(chosen).toMatchObject({ base_url: LOCKED, api: 'openai' })
  const kept = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]))
  expect(kept).toContain('locked.test')
  expect(kept).not.toContain(KEY)
  expect(JSON.stringify(agent.frames)).not.toContain(KEY)
})

const needsKey = (held: boolean) => ({ type: 'say', text: '⚠️ locked.test asks for a key. Add it under API Keys.', needs_key: { address: LOCKED, refused: false, held } })
const enterKey = async (page: Page) => {
  await credentials(page).getByLabel('Ollama · locked.test').fill(KEY)
  await page.keyboard.press('Enter')
}

test('an answer that fails on a key has the button too, and then sends the message again', async ({ page, panel }) => {
  await open(page, panel)
  await page.keyboard.press('Escape')
  const ask = needsKey(true)
  agent.push(ask)
  agent.push(ask)
  await expect(panel.root.getByText('asks for a key')).toHaveCount(1)
  await panel.root.getByRole('button', { name: 'Add key' }).click()
  await credentials(page).getByLabel('Ollama · locked.test').fill(KEY)
  await page.keyboard.press('Enter')
  await panel.root.getByRole('button', { name: 'Send again' }).click()
  await expect.poll(() => sent('send_held').length).toBe(1)
  await expect(panel.root.getByRole('button', { name: 'Send again' })).toHaveCount(0)
})

test('a user name and password in the address are never sent', async ({ page, panel }) => {
  await open(page, panel)
  for (const pasted of [
    'https://me:made-up@gpu-box',
    'me:made-up@gpu-box',
    'OLLAMA_HOST=http://me:made-up@gpu-box',
    'export OLLAMA_HOST="http://me:made-up@gpu-box:11434"',
    "'http://me:made-up@gpu-box'",
    '(http://me:made-up@gpu-box)',
    '[http://me:made-up@gpu-box]',
    'curl http://me:made/up@gpu-box:11434/api/tags',
  ]) {
    await scanFor(page, pasted)
    await expect(page.locator('.cmcp-server-add')).toContainText('If the server asks for a key, you can add it under API Keys')
    await page.keyboard.press('Escape')
  }
  expect(JSON.stringify(agent.frames)).not.toContain('made-up')
})

test('a server that is down stays listed and comes back by itself', async ({ page, panel }) => {
  agent.down.add(BOX)
  await remember(page)
  await open(page, panel)
  await expect(group(page, BOX)).toContainText('Nothing answers on')
  await expect(row(page, '', 'small:1b')).toBeVisible()
  agent.down.clear()
  await expect(row(page, BOX, 'qwen3:8b')).toBeVisible({ timeout: 8000 })
})

test('a server gets a name of its own, and Undo brings a removed one back', async ({ page, panel }) => {
  await remember(page)
  await open(page, panel)
  await group(page, BOX).getByRole('button', { name: 'Rename gpu-box' }).click()
  await page.keyboard.type('Studio')
  await page.keyboard.press('Enter')
  await expect(group(page, BOX)).toContainText('Ollama · Studio')
  await row(page, BOX, 'qwen3:8b').click()
  await expect(panel.root).toContainText(/Model → qwen3:8b on .?Studio.?\./)
  await expect.poll(() => sent('set_config').map((frame) => frame.ollama?.label).filter(Boolean)).toEqual(['Studio']) // for the agent's own sentences

  await openPicker(page)
  await group(page, BOX).getByRole('button', { name: 'Remove Studio' }).click()
  await expect(group(page, BOX)).toHaveCount(0)
  await expect(page.locator('.cmcp-server-removed')).toContainText('The agent now uses Ollama on its own computer')
  await expect.poll(() => agent.at).toBe(HERE)
  await page.locator('.cmcp-server-removed').getByRole('button', { name: 'Undo' }).click()
  await expect(group(page, BOX)).toContainText('Ollama · Studio')
  await expect.poll(() => agent.at).toBe(BOX)
  expect(sent('forget_model_server').map((frame) => frame.address)).toEqual([BOX])
  expect(sent('restore_model_server').map((frame) => frame.address)).toEqual([BOX])
})

test('searching "llama" finds the models, not everything from Ollama', async ({ page, panel }) => {
  await remember(page)
  await open(page, panel)
  await expect(row(page, BOX, 'qwen3:8b')).toBeVisible()
  const names = page.locator('.cmcp-modelrow .lbl')
  await search(page).fill('llama')
  await expect(names).toHaveText(['llama3.2:3b'])
  await search(page).fill('ollama')
  await expect(names).toHaveCount(4)
  await search(page).fill('gpu-box qwen')
  await expect(names).toHaveText(['qwen3:8b', /^qwen2\.5-coder/])
})

test('the highlighted model and a new server are never behind the tabs or the Add row', async ({ page, panel }) => {
  await remember(page)
  await open(page, panel)
  await expect(row(page, BOX, 'qwen3:8b')).toBeVisible()
  // A low picker, so that the list is longer than it.
  await page.addStyleTag({ content: '.cmcp-model-pop { max-height: 15rem !important }' })
  const hidden = () => page.evaluate(() => {
    const box = (selector: string) => document.querySelector(`.cmcp-model-pop ${selector}`)!.getBoundingClientRect()
    const active = box('.cmcp-modelrow.active')
    return Math.max(0, box('.cmcp-model-nav').bottom - active.top, active.bottom - box('.cmcp-server-add').top)
  })
  const rows = await page.locator('.cmcp-model-pop .cmcp-modelrow').count()
  expect(rows).toBeGreaterThan(3)
  for (const key of ['ArrowDown', 'ArrowUp'])
    for (let i = 0; i < rows; i++) {
      await search(page).press(key)
      expect(await hidden()).toBeLessThan(1)
    }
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

test('a model of the server that is set where comfyui-mcp starts keeps it the only one', async ({ page, panel }) => {
  agent.fixed = true
  agent.at = `${BOX}/v1` // spoken to in the OpenAI style, and the scan finds Ollama's own API
  await open(page, panel)
  await row(page, BOX, 'qwen3:8b').click()
  await expect.poll(chosen).toMatchObject({ base_url: BOX, api: 'ollama', model: 'qwen3:8b' })
  await openPicker(page)
  await expect(page.locator('[data-server]')).toHaveCount(1)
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

test('a server that answers elsewhere shows where, and that address is used', async ({ page, panel }) => {
  await open(page, panel)
  await scanFor(page, 'http://plain-box')
  const plain = group(page, 'http://plain-box:11434')
  await expect(plain).toContainText(/Found at .?http:\/\/plain-box:11434.? instead\./)
  await row(page, 'http://plain-box:11434', 'qwen3:8b').click()
  await expect.poll(chosen).toMatchObject({ base_url: 'http://plain-box:11434', address_confirmed: true })
  expect(await page.evaluate(() => localStorage.getItem('comfyui-mcp.panel.confirmedAddresses'))).toContain('http://plain-box:11434')
  await openPicker(page)
  await expect(plain).toBeVisible()
  await expect(plain).not.toContainText('Found at')
})

test('a name without a port shows the whole address once', async ({ page, panel }) => {
  await open(page, panel)
  await scanFor(page, 'gpu-box')
  await expect(group(page, BOX).locator('.cmcp-server-note')).toHaveText(/^.?http:\/\/gpu-box:11434.?$/)
})

test('a scan makes no entry under API Keys, the button does', async ({ page, panel }) => {
  await open(page, panel)
  await scanFor(page, 'https://locked.test')
  const button = group(page, 'https://locked.test').getByRole('button', { name: 'Add key' })
  await expect(button).toBeVisible()
  expect(sent('want_model_server_key')).toEqual([])
  await button.click()
  await expect(credentials(page).getByLabel('Ollama · locked.test')).toBeFocused()
  expect(sent('want_model_server_key')).toMatchObject([{ address: LOCKED, refused: false }])
})

test('a key goes over the paired connection when the console is out of reach', async ({ page, panel }) => {
  agent.console = false
  await open(page, panel)
  await scanFor(page, 'https://locked.test')
  await group(page, 'https://locked.test').getByRole('button', { name: 'Add key' }).click()
  const key = credentials(page).getByLabel('Ollama · locked.test')
  await expect(key).toBeFocused()
  await expect(credentials(page).locator('[data-err]')).toBeHidden()
  await expect(credentials(page)).not.toContainText('never leave this machine')
  await key.fill('wrong')
  await key.press('Enter')
  await expect(credentials(page)).toContainText('wrong key')
  await enterKey(page)
  await expect(credentials(page)).toHaveCount(0)
  await expect(row(page, 'https://locked.test', 'team-model')).toBeVisible()
  expect(sent('save_model_server_key').map((frame) => frame.value)).toEqual(['wrong', KEY])
})

test('Send again sends the attachments too, and still works after a reload', async ({ page, panel }) => {
  await open(page, panel)
  await page.keyboard.press('Escape')
  const input = page.locator('.cmcp-composer-input')
  const long = 'a line of the pasted text\n'.repeat(60)
  await input.focus()
  await page.evaluate((text) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', text)
    document.activeElement!.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  }, long)
  await expect(input).toHaveValue(/\[Pasted text #1\]/)
  await input.pressSequentially('What is this?')
  await input.press('Enter')
  await expect.poll(() => sent('user_message').length).toBe(1)
  agent.push(needsKey(false))
  const button = (name: string) => panel.root.getByRole('button', { name })
  await expect(button('Add key')).toBeVisible()
  agent.push(needsKey(false)) // the same again
  await expect(panel.root.getByText('asks for a key')).toHaveCount(1)

  await page.waitForTimeout(600) // the chat is saved a moment later
  await page.reload()
  await panel.openSidebar()
  await panel.connect()
  await panel.waitForStatus('connected')
  await expect(panel.root.getByText('asks for a key')).toHaveCount(1)
  await button('Add key').click()
  await enterKey(page)
  await button('Send again').click()
  await expect.poll(() => sent('user_message').length).toBe(2)
  const [first, again] = sent('user_message')
  expect(first.text).toContain(long)
  expect(again.text).toBe(first.text)
  await expect(panel.root).not.toContainText('no longer loaded')
})

test('a message that a restarted agent no longer has is sent by the panel', async ({ page, panel }) => {
  agent.held = false
  agent.key = KEY
  await open(page, panel)
  await page.keyboard.press('Escape')
  await page.locator('.cmcp-composer-input').fill('Hello there')
  await page.keyboard.press('Enter')
  await expect.poll(() => sent('user_message').length).toBe(1)
  agent.push(needsKey(true))
  agent.push({ type: 'model_server_key', address: 'https://locked.test' })
  await panel.root.getByRole('button', { name: 'Send again' }).click()
  await expect.poll(() => sent('user_message').map((frame) => frame.text)).toEqual(['Hello there', 'Hello there'])
})

test('the pencil to rename a server is there without a pointer to find it', async ({ page, panel }) => {
  await remember(page)
  await open(page, panel)
  const pencil = group(page, BOX).locator('.cmcp-server-name .pi')
  await page.mouse.move(0, 0)
  await expect(pencil).toHaveCSS('opacity', '0')
  await panel.root.evaluate((root) => { root.style.width = '17rem' })
  await expect(pencil).toHaveCSS('opacity', '1')
  await panel.root.evaluate((root) => { root.style.width = '' })
  await expect(pencil).toHaveCSS('opacity', '0')
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true })
  await cdp.send('Emulation.setDeviceMetricsOverride', { ...page.viewportSize()!, deviceScaleFactor: 1, mobile: true })
  expect(await page.evaluate(() => matchMedia('(hover: none), (pointer: coarse)').matches)).toBe(true)
  await expect(pencil).toHaveCSS('opacity', '1')
})

test('Auto is the first row of each server, and names the model it uses there', async ({ page, panel }) => {
  await remember(page)
  await open(page, panel)
  await expect(group(page, BOX).locator('.cmcp-modelrow').first()).toHaveText(`Auto · ${LOADED}Ollama`)
  await expect(auto(page, '')).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('.cmcp-modelrow[aria-selected=true]')).toHaveCount(1)
  await row(page, '', 'small:1b').click()
  await openPicker(page)
  await expect(auto(page, '')).toHaveAttribute('aria-selected', 'false')
  await auto(page, BOX).click()
  await expect(panel.root).toContainText(/Model → Auto on .?gpu-box.?\./)
  await expect.poll(chosen).toMatchObject({ base_url: BOX, model: '', address_confirmed: true })
  await expect.poll(() => sent('set_options').at(-1)).toMatchObject({ model: null, auto: true })
  await openPicker(page)
  await expect(auto(page, BOX)).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('.cmcp-option-row .cmcp-modelrow')).toHaveCount(1) // Auto is no recent model
})

test('where Auto loads nothing, its row says why, and Enter takes the first model', async ({ page, panel }) => {
  await open(page, panel)
  await scanFor(page, 'big-box')
  await expect(auto(page, BIG)).toBeDisabled()
  await expect(auto(page, BIG)).toContainText('Loads only models up to 20 GB')
  await expect(page.locator('.cmcp-modelrow.active')).toContainText('giant:120b')
  await page.keyboard.press('Enter')
  await expect.poll(chosen).toMatchObject({ base_url: BIG, model: 'giant:120b' })
})

const needsModel = (more = {}) => ({ type: 'say', text: '⚠️ big-box has only one model for the agent, giant:120b (90.0 GB).', needs_model: { address: BIG, model: 'giant:120b', size: 90e9, only: true, held: false, ...more } })

test('one click uses the large model that Auto does not load, and sends the message', async ({ page, panel }) => {
  agent.at = BIG
  await open(page, panel)
  await page.keyboard.press('Escape')
  await page.locator('.cmcp-composer-input').fill('Hello there')
  await page.keyboard.press('Enter')
  await expect.poll(() => sent('user_message').length).toBe(1)
  agent.push(needsModel({ held: true }))
  await panel.root.getByRole('button', { name: 'Use giant:120b' }).click()
  await expect.poll(() => sent('send_held').length).toBe(1)
  const after = agent.frames.map((frame) => (frame.type === 'set_options' ? frame.model : frame.type))
  expect(after.lastIndexOf('giant:120b')).toBeGreaterThan(-1)
  expect(after.lastIndexOf('giant:120b')).toBeLessThan(after.indexOf('send_held'))
  await expect(panel.root.getByRole('button', { name: /Use giant|Send again/ })).toHaveCount(0)
})

test('the end of an earlier answer leaves one message about a large model, with its button', async ({ page, panel }) => {
  agent.at = BIG
  await open(page, panel)
  await page.keyboard.press('Escape')
  await page.locator('.cmcp-composer-input').fill('Hello there')
  await page.keyboard.press('Enter')
  await expect.poll(() => sent('user_message').length).toBe(1)
  agent.push(needsModel({ held: true }))
  agent.push({ type: 'say', text: 'The end of an earlier answer.' })
  agent.push(needsModel())
  await expect(panel.root.getByText('The end of an earlier answer.')).toBeVisible()
  await expect(panel.root.getByText(needsModel().text)).toHaveCount(1)
  await panel.root.getByRole('button', { name: 'Use giant:120b' }).click()
  await expect.poll(() => sent('send_held').length).toBe(1)
})

test('a model from the menu does the same as the button in the chat', async ({ page, panel }) => {
  agent.at = BIG
  await open(page, panel)
  await page.keyboard.press('Escape')
  agent.push(needsModel({ model: undefined, size: undefined, only: false }))
  await panel.root.getByRole('button', { name: 'Choose a model' }).click()
  await row(page, BIG, 'giant:120b').click()
  await expect(panel.root.getByText('has only one model')).toHaveCount(0) // nothing waits
  await openPicker(page)
  await auto(page, '').click()
  agent.push(needsModel({ address: HERE, held: true }))
  await openPicker(page)
  await row(page, '', 'small:1b').click()
  await panel.root.getByRole('button', { name: 'Send again' }).click()
  await expect.poll(() => sent('send_held').length).toBe(1)
})
