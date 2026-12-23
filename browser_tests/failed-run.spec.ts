import type { Page } from '@playwright/test'
import { test, expect } from './fixtures/panelTest'
import type { MockBridge } from './fixtures/MockBridge'
import type { PanelPage } from './fixtures/PanelPage'
import { routeWorktreeSource } from './fixtures/worktreeSource'

async function openWithLoneSampler(page: Page, panel: PanelPage, bridge: MockBridge) {
  await routeWorktreeSource(page.context())
  await panel.goto()
  await panel.setBridgeUrl(bridge.url)
  await panel.openSidebar()
  await panel.connect()
  // The real server refuses this: a preview node with nothing connected.
  await page.evaluate(() => {
    const w = window as any
    const graph = w.comfyAPI.app.app.graph
    graph.clear()
    const node = w.LiteGraph.createNode('PreviewImage')
    node.title = 'My preview'
    graph.add(node)
  })
}
const run = (page: Page) =>
  page.evaluate(() => (window as any).comfyAPI.app.app.queuePrompt(0, 1).catch(() => {}))

test('a refused run says why, and Fix it hands it to the agent without losing the draft', async ({ page, panel, mockBridge }) => {
  await openWithLoneSampler(page, panel, mockBridge)
  await panel.composerInput.fill('half a thought')
  await run(page)
  await run(page)

  const card = panel.root.locator('.cmcp-failed-run')
  await expect(card).toHaveCount(1)
  await expect(card).toContainText("The run didn't start")
  await expect(card).toContainText('My preview needs “images”, but nothing is set.')

  const message = mockBridge.waitForUserMessage()
  await card.getByRole('button', { name: 'Fix it' }).evaluate((b: HTMLElement) => b.click())
  const sent = await message
  expect(sent.text).toBe('Fix this run')
  expect(JSON.stringify(sent)).toContain('Required input is missing')
  await expect(card.getByRole('button')).toHaveCount(0)
  await expect(panel.composerInput).toHaveValue('half a thought')
})

test('a crash names the node; a new run retires the card', async ({ page, panel, mockBridge }) => {
  await openWithLoneSampler(page, panel, mockBridge)
  const fire = (name: string, detail: object) =>
    page.evaluate(([n, d]) => (window as any).comfyAPI.api.api.dispatchCustomEvent(n, d), [name, detail] as const)
  const id = await page.evaluate(() => (window as any).comfyAPI.app.app.graph.nodes[0].id)
  await fire('execution_error', { prompt_id: 'p1', node_id: String(id), node_type: 'PreviewImage', exception_message: 'Out of memory' })
  const card = panel.root.locator('.cmcp-failed-run')
  await expect(card).toContainText('The run stopped at My preview')
  await expect(card).toContainText('Out of memory')
  await expect(card.getByRole('button', { name: 'Fix it' })).toBeVisible()
  await fire('execution_start', { prompt_id: 'p2' })
  await expect(card.getByRole('button')).toHaveCount(0)
})

test("the agent's own refused run paints no card", async ({ page, panel, mockBridge }) => {
  await openWithLoneSampler(page, panel, mockBridge)
  mockBridge.startTurn()
  await expect(panel.root.locator('.cmcp-thinking')).toBeVisible()
  await run(page)
  await page.waitForTimeout(500)
  await expect(panel.root.locator('.cmcp-failed-run')).toHaveCount(0)
})
