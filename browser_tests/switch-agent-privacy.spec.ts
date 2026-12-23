import type { Page } from '@playwright/test'
import { test, expect } from './fixtures/panelTest'
import { MockBridge } from './fixtures/MockBridge'
import type { PanelPage } from './fixtures/PanelPage'
import { routeWorktreeSource } from './fixtures/worktreeSource'

// A switch may hand the user to another company's agent, so these read the frame the
// next message really sends.
const SECRET = 'the earlier private chat'

let bridge: MockBridge

test.beforeEach(async ({ context, page, panel }) => {
  await routeWorktreeSource(context)
  bridge = await new MockBridge({ backend: 'ollama' }).start()
  await panel.goto()
  await panel.setBridgeUrl(bridge.url)
  await panel.openSidebar()
  await panel.connect()
  await say(panel, SECRET)
})

test.afterEach(() => bridge.close())

/** Send a message and return the frame the agent received. */
async function say(panel: PanelPage, text: string): Promise<string> {
  const received = bridge.waitForUserMessage()
  await panel.sendMessage(text)
  return JSON.stringify((await received).raw)
}

const NAMES: Record<string, string> = { ollama: 'Ollama', codex: 'ChatGPT', gemini: 'Gemini' }

/** Pick another agent in the model menu, the way a person does. */
async function pick(panel: PanelPage, backend: string) {
  bridge.send({
    type: 'backends',
    backends: Object.keys(NAMES).map((id) => ({ backend: id, running: true, cli: true, auth: true, ready: true })),
    any_ready: true
  })
  ;(bridge as any).opts.backend = backend
  const connections = bridge.connectionsOpened
  await panel.page.waitForTimeout(300)
  await panel.root.locator('.cmcp-chip').first().click()
  await panel.root.locator('.cmcp-model-nav [data-view="provider"]').click()
  await panel.root.locator('.cmcp-popover-item.cmcp-provider').filter({ hasText: NAMES[backend] }).first().click()
  await expect.poll(() => bridge.connectionsOpened).toBeGreaterThan(connections)
}

const switchLines = (page: Page) => page.locator('.cmcp-sys').filter({ hasText: 'Switched to' })

test('a switch sends nothing from the earlier chat', async ({ page, panel }) => {
  await pick(panel, 'codex')
  await expect(panel.userBubble(SECRET)).toHaveCount(0)
  // The orchestrator's reset of the outgoing session must not arm it again.
  bridge.send({ type: 'session', session_id: null })
  expect(await say(panel, 'hello')).not.toContain(SECRET)
  expect(await say(panel, 'hello again')).not.toContain(SECRET)
})

test('one line says that the agent changed', async ({ page, panel }) => {
  await pick(panel, 'codex')
  await expect(switchLines(page)).toHaveCount(1)
  await expect(switchLines(page)).toContainText('this starts a fresh chat')

  await pick(panel, 'ollama')
  await expect(panel.userBubble(SECRET)).toBeVisible()
  await expect(switchLines(page)).toHaveCount(1)
  await expect(switchLines(page)).toContainText('opened your last chat with it')
  await expect(page.locator('.cmcp-sys-action')).toHaveCount(0)
})

test('the earlier chat goes along once, when asked', async ({ page, panel }) => {
  await pick(panel, 'codex')
  await page.getByRole('button', { name: 'Bring the earlier chat' }).click()
  await expect(switchLines(page)).toContainText(/The earlier chat goes to .+ with your next message\./)
  expect(await say(panel, 'hello')).toContain(SECRET)
  expect(await say(panel, 'hello again')).not.toContain(SECRET)
})

test('a switch and then New chat sends nothing either', async ({ page, panel }) => {
  await pick(panel, 'codex')
  await page.locator('button[title="New chat"]').first().click()
  expect(await say(panel, 'hello')).not.toContain(SECRET)
})

test('New chat drops a chat that was asked for', async ({ page, panel }) => {
  await pick(panel, 'codex')
  await page.getByRole('button', { name: 'Bring the earlier chat' }).click()
  await page.locator('button[title="New chat"]').first().click()
  expect(await say(panel, 'hello')).not.toContain(SECRET)
})

test('another switch drops a chat that was asked for', async ({ page, panel }) => {
  await pick(panel, 'codex')
  await page.getByRole('button', { name: 'Bring the earlier chat' }).click()
  await pick(panel, 'gemini')
  await expect(switchLines(page)).toContainText('Gemini')
  expect(await say(panel, 'hello')).not.toContain(SECRET)
})

test('a pick made after a reload is a switch too', async ({ page, panel }) => {
  await page.evaluate(() => {
    localStorage.setItem('comfyui-mcp.panel.backend', 'codex')
  })
  ;(bridge as any).opts.backend = 'codex'
  await page.reload()
  await panel.openSidebar()
  await panel.connect()
  bridge.send({ type: 'session', session_id: null })
  expect(await say(panel, 'hello')).not.toContain(SECRET)
  await expect(panel.userBubble(SECRET)).toHaveCount(0)
})
