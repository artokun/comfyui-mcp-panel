import { claimFreshCanvas } from './fixtures/canvasIdentity'
import { test, expect } from './fixtures/panelTest'
import { routeWorktreeSource } from './fixtures/worktreeSource'

test('follow the edit before appending its activity card', async ({ context, page, panel, mockBridge }) => {
  await routeWorktreeSource(context)
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  const workflow_uuid = await claimFreshCanvas(page, mockBridge)
  const added = await mockBridge.command('graph_add_node', { class_type: 'EmptyImage', workflow_uuid })
  expect(added.ok, added.error).toBe(true)
  const node_id = added.result.added.id

  // A geometry read with an unpainted card in the log can force synchronous
  // layout in Electron. Check the order, independent of renderer speed.
  const measured = await panel.root.evaluateHandle(root => {
    const log = root.querySelector('.cmcp-log')!
    const pending = new MutationObserver(() => {})
    pending.observe(log, { childList: true })
    const rect = root.getBoundingClientRect.bind(root)
    const reads: boolean[] = []
    root.getBoundingClientRect = () => {
      reads.push(pending.takeRecords().some(change =>
        Array.from(change.addedNodes).some(n => n instanceof Element && n.matches('.cmcp-activity'))))
      return rect()
    }
    return reads
  })
  const result = await mockBridge.command('graph_set_widget', {
    node_id, widget: 'width', value: 384, workflow_uuid
  })
  expect(result.ok, result.error).toBe(true)
  await expect(panel.root.locator('.cmcp-log .cmcp-activity').last()).toContainText('384')
  const reads = await measured.jsonValue()
  expect(reads.length).toBeGreaterThan(0)
  expect(reads).not.toContain(true)
})
