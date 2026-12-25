import type { Page } from '@playwright/test'
import { test, expect } from './fixtures/panelTest'
import { MockBridge } from './fixtures/MockBridge'
import type { PanelPage } from './fixtures/PanelPage'
import { routeWorktreeSource } from './fixtures/worktreeSource'

// One rule: a chat is passed on by itself only to the agent it was had with. Every case
// runs in both directions, and with a saved chat that doesn't say whose it is.
const SECRET = 'the earlier private chat'
const OWNERS = ['ollama', 'codex', undefined] as const

let bridge: MockBridge

test.beforeEach(async ({ context }) => {
  await routeWorktreeSource(context)
})
test.afterEach(() => bridge?.close())

/** Send a message and return the frame the agent received. */
async function say(panel: PanelPage, text: string): Promise<string> {
  const received = bridge.waitForUserMessage()
  await panel.sendMessage(text)
  return JSON.stringify((await received).raw)
}

async function connect(panel: PanelPage, backend: string) {
  bridge = await new MockBridge({ backend }).start()
  await panel.goto()
  await panel.setBridgeUrl(bridge.url)
  await panel.openSidebar()
  await panel.connect()
}

const unseen = (page: Page) => page.locator('.cmcp-sys').filter({ hasText: "hasn't seen your earlier chat here" })
const bring = (page: Page) => page.getByRole('button', { name: 'Bring the earlier chat' })

/** A chat saved by an earlier visit, with a session its agent no longer has. */
async function seed(page: Page, provider: string | undefined, onScreen: boolean) {
  await page.addInitScript(
    ({ provider, onScreen, text }) => {
      if (sessionStorage.getItem('seeded')) return
      sessionStorage.setItem('seeded', '1')
      localStorage.setItem('comfyui-mcp.panel.backend', 'ollama')
      const ts = Date.now() - 60_000
      localStorage.setItem('comfyui-mcp.panel.threads', JSON.stringify([{
        id: 'saved', provider, createdAt: ts, updatedAt: ts, ts, sessionId: 'lost-session',
        workflowKey: 'panel:global', msgs: [{ id: 'm1', role: 'user', text, createdAt: ts }]
      }]))
      if (!onScreen) return
      sessionStorage.setItem('comfyui-mcp.panel.currentThreadId', 'saved')
      sessionStorage.setItem('comfyui-mcp.panel.sessionId', 'lost-session')
    },
    { provider, onScreen, text: SECRET }
  )
}

for (const owner of OWNERS) {
  const own = owner === 'ollama'
  const whose = own ? 'the same agent' : owner ? 'another agent' : 'an unknown agent'

  test(`after a restart, a chat with ${whose} is ${own ? 'picked up' : 'not sent'}`, async ({ page, panel }) => {
    await seed(page, owner, true)
    await connect(panel, 'ollama')
    bridge.send({ type: 'session', session_id: null })
    if (own) await expect(unseen(page)).toHaveCount(0)
    const sent = await say(panel, 'hello')
    if (own) expect(sent).toContain(SECRET)
    else expect(sent).not.toContain(SECRET)
    if (!own) expect(await say(panel, 'hello again')).not.toContain(SECRET)
  })

  test(`opened from the history, a chat with ${whose} is ${own ? 'picked up' : 'not sent'}`, async ({ page, panel }) => {
    await seed(page, owner, false)
    await connect(panel, 'ollama')
    await panel.root.locator('button[title="Chat history"]').click()
    await panel.root.locator('.cmcp-hist-row').filter({ hasText: SECRET }).locator('.cmcp-hist-open').click()
    await expect(panel.userBubble(SECRET)).toBeVisible()
    bridge.send({ type: 'session', session_id: null })
    await expect(unseen(page)).toHaveCount(own ? 0 : 1)
    const sent = await say(panel, 'hello')
    if (own) expect(sent).toContain(SECRET)
    else {
      expect(sent).not.toContain(SECRET)
      // The message started a new chat, so nothing is added to the other agent's.
      await expect(panel.userBubble(SECRET)).toHaveCount(0)
      await expect(panel.userBubble('hello')).toHaveCount(1)
    }
  })
}

test('an unknown chat goes along once the button is pressed, and stays on screen', async ({ page, panel }) => {
  await seed(page, undefined, true)
  await connect(panel, 'ollama')
  await expect(unseen(page)).toHaveCount(1)
  await bring(page).click()
  await expect(page.locator('.cmcp-sys').filter({ hasText: /The earlier chat goes to .+ with your next message/ })).toHaveCount(1)
  expect(await say(panel, 'hello')).toContain(SECRET)
  await expect(panel.userBubble(SECRET)).toBeVisible()
  expect(await say(panel, 'hello again')).not.toContain(SECRET)
})

test('a lost session of the same agent keeps its context', async ({ panel }) => {
  await connect(panel, 'ollama')
  await say(panel, SECRET)
  bridge.send({ type: 'session', session_id: 'one' })
  bridge.send({ type: 'session', session_id: null })
  await panel.page.waitForTimeout(200)
  expect(await say(panel, 'hello')).toContain(SECRET)
})

// Grok keeps one chat per workflow, so it finds a chat by the open workflow.
for (const owner of ['grok', 'ollama', undefined] as const) {
  const whose = owner === 'grok' ? 'the same agent' : owner ? 'another agent' : 'an unknown agent'
  test(`with a chat per workflow, one with ${whose} is ${owner === 'grok' ? 'picked up' : 'not sent'}`, async ({ page, panel }) => {
    // The first message also saves the workflow, so that the next visit opens the same one.
    await connect(panel, 'ollama')
    await say(panel, SECRET)
    await expect.poll(() => page.evaluate(() => localStorage.getItem('comfyui-mcp.panel.threads') ?? '')).toContain(SECRET)
    await bridge.close()
    // Off the panel's page, so that nothing writes the chat back.
    await page.goto('/system_stats')
    await page.evaluate(async (owner) => {
      const restamp = (value: any): any => {
        for (const t of value?.threads ?? (Array.isArray(value) ? value : [])) {
          if (owner) t.provider = owner
          else delete t.provider
          t.sessionId = 'lost-session'
          delete t.fieldOps
        }
        return value
      }
      for (const key of Object.keys(localStorage)) {
        if (!/panel\.(threads|historySnapshot)$/.test(key)) continue
        localStorage.setItem(key, JSON.stringify(restamp(JSON.parse(localStorage.getItem(key)!))))
      }
      localStorage.setItem('comfyui-mcp.panel.backend', 'grok')
      sessionStorage.setItem('comfyui-mcp.panel.sessionId', 'lost-session')
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open('comfyui-mcp-panel-history')
        open.onsuccess = () => resolve(open.result)
        open.onerror = () => reject(open.error)
      })
      const store = db.transaction('snapshots', 'readwrite').objectStore('snapshots')
      await new Promise<void>((resolve, reject) => {
        const get = store.get('state')
        get.onerror = () => reject(get.error)
        get.onsuccess = () => {
          const put = store.put(restamp(get.result), store.keyPath ? undefined : 'state')
          put.onsuccess = () => resolve()
          put.onerror = () => reject(put.error)
        }
      })
      db.close()
    }, owner)
    await connect(panel, 'grok')
    if (owner === 'grok') await expect(panel.userBubble(SECRET)).toBeVisible()
    else await expect(bring(page)).toHaveCount(1)
    bridge.send({ type: 'session', session_id: null })
    await page.waitForTimeout(200)
    const sent = await say(panel, 'hello')
    if (owner === 'grok') expect(sent).toContain(SECRET)
    else {
      expect(sent).not.toContain(SECRET)
      expect(await say(panel, 'hello again')).not.toContain(SECRET)
    }
  })
}
