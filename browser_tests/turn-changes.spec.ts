/**
 * What a turn changed: the card in the chat, the marks on the canvas, Keep and Go back.
 * The agent's edits are real bridge commands against a real graph.
 */
import type { Page } from '@playwright/test'
import { test, expect } from './fixtures/panelTest'
import type { MockBridge } from './fixtures/MockBridge'
import type { PanelPage } from './fixtures/PanelPage'
import { routeWorktreeSource } from './fixtures/worktreeSource'

const steps = (page: Page) =>
  page.evaluate(() => {
    const app = (window as any).comfyAPI.app.app
    const node = app.graph._nodes.find((n: any) => n.type === 'KSampler')
    return node.widgets.find((w: any) => w.name === 'steps').value
  })
const samplerId = (page: Page) =>
  page.evaluate(() => (window as any).comfyAPI.app.app.graph._nodes.find((n: any) => n.type === 'KSampler').id)

/** The text the canvas draws in its next frame. */
const drawnText = (page: Page) =>
  page.evaluate(() => {
    const canvas = (window as any).comfyAPI.app.app.canvas
    const seen: string[] = []
    const proto = CanvasRenderingContext2D.prototype
    const real = proto.fillText
    proto.fillText = function (this: CanvasRenderingContext2D, text: string, ...rest: any[]) {
      seen.push(text)
      return (real as any).call(this, text, ...rest)
    } as any
    canvas.setDirty(true, true)
    canvas.draw(true, true)
    proto.fillText = real
    return seen.join('\n')
  })

async function open(page: Page, panel: PanelPage, bridge: MockBridge) {
  await routeWorktreeSource(page.context())
  await panel.goto()
  await panel.setBridgeUrl(bridge.url)
  await panel.openSidebar()
  await panel.connect()
  const added = await bridge.command('graph_add_node', { class_type: 'KSampler', type: 'KSampler', pos: [400, 200] })
  expect(added.ok, JSON.stringify(added)).toBe(true)
}

async function setSteps(page: Page, bridge: MockBridge, value: number) {
  const reply = await bridge.command('graph_set_widget', { node_id: await samplerId(page), widget_name: 'steps', widget: 'steps', value })
  expect(reply.ok, JSON.stringify(reply)).toBe(true)
}

test.describe('what a turn changed', () => {
  test('an edit is listed, marked on its node, and undone by Go back', async ({ page, panel, mockBridge }) => {
    await open(page, panel, mockBridge)
    const before = await steps(page)
    mockBridge.startTurn()
    await setSteps(page, mockBridge, before + 8)
    mockBridge.turnDone()

    const card = panel.root.locator('.cmcp-turn-changes')
    await expect(card).toContainText(`steps ${before} → ${before + 8}`)
    expect(await drawnText(page)).toContain(`steps  ${before} → ${before + 8}`)

    await card.getByRole('button', { name: 'Go back' }).click()
    await expect(card).toContainText('Went back')
    expect(await steps(page)).toBe(before)
    expect(await drawnText(page)).not.toContain('→')
  })

  test('Keep leaves the edit and clears the marks', async ({ page, panel, mockBridge }) => {
    await open(page, panel, mockBridge)
    const before = await steps(page)
    mockBridge.startTurn()
    await setSteps(page, mockBridge, before + 8)
    mockBridge.turnDone()
    const card = panel.root.locator('.cmcp-turn-changes')
    await card.getByRole('button', { name: 'Keep' }).click()
    await expect(card).toContainText('Kept')
    await expect(card.getByRole('button')).toHaveCount(0)
    expect(await steps(page)).toBe(before + 8)
    expect(await drawnText(page)).not.toContain('→')
  })

  test('Go back asks first when the person has edited since', async ({ page, panel, mockBridge }) => {
    await open(page, panel, mockBridge)
    const before = await steps(page)
    mockBridge.startTurn()
    await setSteps(page, mockBridge, before + 8)
    mockBridge.turnDone()
    const card = panel.root.locator('.cmcp-turn-changes')
    await expect(card).toBeVisible()
    await page.evaluate(() => {
      const app = (window as any).comfyAPI.app.app
      app.graph._nodes.find((n: any) => n.type === 'KSampler').widgets.find((w: any) => w.name === 'cfg').value = 3
    })
    await card.getByRole('button', { name: 'Go back' }).click()
    await expect(card).toContainText('The graph has changed since then')
    expect(await steps(page)).toBe(before + 8)
    await card.getByRole('button', { name: 'Cancel' }).click()
    await card.getByRole('button', { name: 'Go back' }).click()
    await card.getByRole('button', { name: 'Go back anyway' }).click()
    await expect(card).toContainText('Went back')
    expect(await steps(page)).toBe(before)
  })

  test('a turn that only looks, and a repeated "working", add nothing', async ({ page, panel, mockBridge }) => {
    await open(page, panel, mockBridge)
    const before = await steps(page)
    mockBridge.startTurn()
    await mockBridge.command('graph_outline', {})
    mockBridge.turnDone()
    await expect(panel.root.locator('.cmcp-thinking')).toHaveCount(0)
    await expect(panel.root.locator('.cmcp-turn-changes')).toHaveCount(0)

    mockBridge.startTurn()
    await setSteps(page, mockBridge, before + 1)
    mockBridge.startTurn() // what a reconnect sends in the middle of a turn
    await setSteps(page, mockBridge, before + 2)
    mockBridge.turnDone()
    await expect(panel.root.locator('.cmcp-turn-changes')).toContainText(`steps ${before} → ${before + 2}`)
  })

  test('the choice is still there after switching workflow tabs', async ({ page, panel, mockBridge }) => {
    await open(page, panel, mockBridge)
    const before = await steps(page)
    mockBridge.startTurn()
    await setSteps(page, mockBridge, before + 8)
    mockBridge.turnDone()
    const card = panel.root.locator('.cmcp-turn-changes')
    await expect(card).toBeVisible()

    const tabs = page.getByRole('tab', { name: /^Unsaved Workflow/ })
    await page.evaluate(() => (window as any).comfyAPI.app.app.extensionManager.command.execute('Comfy.NewBlankWorkflow'))
    await expect(tabs).toHaveCount(2)
    await expect.poll(() => drawnText(page)).not.toContain('→')

    await tabs.first().click()
    await expect.poll(() => drawnText(page)).toContain(`steps  ${before} → ${before + 8}`)
    await card.getByRole('button', { name: 'Go back' }).click()
    await expect(card).toContainText('Went back')
    expect(await steps(page)).toBe(before)
  })

  test('a turn the person stopped still offers Go back', async ({ page, panel, mockBridge }) => {
    await open(page, panel, mockBridge)
    const before = await steps(page)
    mockBridge.startTurn()
    await setSteps(page, mockBridge, before + 8)
    await panel.root.locator('.cmcp-composer-input').press('Escape')
    await expect(panel.root).toContainText('Interrupted.')
    mockBridge.turnDone()
    const card = panel.root.locator('.cmcp-turn-changes')
    await card.getByRole('button', { name: 'Go back' }).click()
    await expect(card).toContainText('Went back')
    expect(await steps(page)).toBe(before)
  })
})
