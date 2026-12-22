import { test, expect } from './fixtures/panelTest'
import { routeWorktreeSource } from './fixtures/worktreeSource'
import { claimFreshCanvas } from './fixtures/canvasIdentity'

test.beforeEach(async ({ context, panel, mockBridge }) => {
  await routeWorktreeSource(context)
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
})

test('an A2UI reply button sends one user message and resolves the card', async ({
  panel, mockBridge
}) => {
  const reply = await mockBridge.command('ui_render', { spec: {
    root: 'choice',
    components: [
      { id: 'choice', type: 'Card', children: ['a', 'b'] },
      { id: 'a', type: 'Button', label: 'Use the preview', reply: 'preview' },
      { id: 'b', type: 'Button', label: 'Use the original', reply: 'original' }
    ]
  } })
  expect(reply.ok, reply.error).toBeTruthy()
  const card = panel.root.locator('.cmcp-a2ui')
  const count = mockBridge.receivedCount
  const sent = mockBridge.waitForUserMessage()
  await card.getByRole('button', { name: 'Use the preview' }).click()
  expect((await sent).text).toBe('preview')
  await expect(card.getByRole('button', { name: 'Use the original' })).toBeDisabled()
  expect(mockBridge.receivedCount).toBe(count + 1)
})

test('inline references and navigation buttons move the live canvas without consuming a reply', async ({
  page, panel, mockBridge
}) => {
  await claimFreshCanvas(page, mockBridge)
  const cmd = async (name: string, args: Record<string, unknown>) => {
    const result = await mockBridge.command(name, args)
    expect(result.ok, result.error).toBeTruthy()
    return result.result
  }
  const first = (await cmd('graph_add_node', { class_type: 'EmptyImage' })).added.id
  const second = (await cmd('graph_add_node', { class_type: 'PreviewImage' })).added.id
  const { card_id } = await cmd('ui_render', { spec: {
    root: 'card',
    components: [
      { id: 'card', type: 'Card', children: ['text', 'select', 'zoom', 'done'] },
      { id: 'text', type: 'Text', text: 'Trace [the source](node:' + first + ') in this workflow.' },
      { id: 'select', type: 'Button', label: 'Select both', action: {
        kind: 'select_nodes', node_ids: [first, second]
      } },
      { id: 'zoom', type: 'comfy:navigate', label: 'Zoom out', action: { kind: 'zoom', scale: 0.6 } },
      { id: 'done', type: 'Button', label: 'Continue', reply: 'keep going' }
    ]
  } })
  const card = panel.root.locator('.cmcp-a2ui')
  const jump = card.getByRole('button', { name: 'the source' })
  const selected = () => page.evaluate(() => {
    const canvas = (window as any).app.canvas
    const items = Array.from(canvas.selectedItems ?? Object.values(canvas.selected_nodes ?? {}))
    return items.map((item: any) => String(item.id)).sort()
  })
  const sent = mockBridge.receivedCount
  await expect(jump).toBeEnabled()
  await jump.click()
  await expect.poll(selected).toEqual([String(first)])
  await card.getByRole('button', { name: 'Select both' }).click()
  await expect.poll(selected).toEqual([String(first), String(second)].sort())
  await card.getByRole('button', { name: 'Zoom out' }).click()
  await expect.poll(() => page.evaluate(() => (window as any).app.canvas.ds.scale)).toBeCloseTo(0.6)
  await jump.press('Enter')
  await expect.poll(selected).toEqual([String(first)])
  await expect(jump).toBeFocused()
  expect(mockBridge.receivedCount).toBe(sent)

  await cmd('ui_update', { card_id, spec: {
    root: 'done', components: [{ id: 'done', type: 'Button', label: 'Continue', reply: 'updated reply' }]
  } })
  const next = mockBridge.waitForUserMessage()
  await card.getByRole('button', { name: 'Continue' }).click()
  expect((await next).text).toBe('updated reply')
  expect(mockBridge.receivedCount).toBe(sent + 1)
})

test('a card cannot act on the new view after entering a subgraph', async ({
  page, panel, mockBridge
}) => {
  await claimFreshCanvas(page, mockBridge)
  const first = await mockBridge.command('graph_add_node', { class_type: 'EmptyLatentImage' })
  expect(first.ok, first.error).toBe(true)
  const sub = await mockBridge.command('graph_create_subgraph', { node_ids: [first.result.added.id] })
  expect(sub.ok, sub.error).toBe(true)
  const result = await mockBridge.command('ui_render', { spec: {
    root: 'card',
    components: [
      { id: 'card', type: 'Card', children: ['fit', 'enter'] },
      { id: 'fit', type: 'comfy:navigate', label: 'Fit the view', action: { kind: 'fit' } },
      { id: 'enter', type: 'comfy:navigate', label: 'View inside', action: {
        kind: 'enter_subgraph', node_id: sub.result.subgraph.node_id
      } }
    ]
  } })
  expect(result.ok, result.error).toBeTruthy()
  const card = panel.root.locator('.cmcp-a2ui')
  const count = mockBridge.receivedCount
  const fit = card.getByRole('button', { name: 'Fit the view' })
  await fit.click()
  await expect(card.locator('.cmcp-a2ui-notice')).toHaveCount(0)
  await card.getByRole('button', { name: 'View inside' }).click()
  await expect.poll(() => page.evaluate(() => {
    const app = (window as any).app
    return app.canvas.graph !== app.rootGraph
  })).toBe(true)
  await fit.click()
  await expect(card.locator('.cmcp-a2ui-notice')).toBeVisible()
  expect(mockBridge.receivedCount).toBe(count)
  const outline = await mockBridge.command('graph_outline')
  expect(outline.result.viewing.scope).toBe('subgraph')
})
