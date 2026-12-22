import { test, expect } from './fixtures/panelTest'
import { claimFreshCanvas } from './fixtures/canvasIdentity'
import { routeWorktreeSource } from './fixtures/worktreeSource'

test('ComfyUI built-in virtual nodes remain addable when their classes have nodeData', async ({
  page, context, panel, mockBridge,
}) => {
  await routeWorktreeSource(context)
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  await claimFreshCanvas(page, mockBridge)

  const types = ['PrimitiveNode', 'Reroute', 'Note', 'MarkdownNote']
  const inventory = await mockBridge.command('graph_get_virtual_types')
  expect(inventory.ok, inventory.error).toBe(true)
  expect(inventory.result.virtual_types).toEqual(expect.arrayContaining(types))
  for (const class_type of types) {
    const created = await mockBridge.command('graph_add_node', { class_type })
    expect(created.ok, created.error).toBe(true)
    const id = created.result.added.id
    const observed = await page.evaluate(id => {
      const app = (window as any).app
      const node = (app.rootGraph ?? app.graph).getNodeById(id)
      return { type: node.type, virtual: node.isVirtualNode, widget: node.widgets?.[0]?.name }
    }, id)
    expect(observed).toMatchObject({ type: class_type, virtual: true })
    if (class_type === 'Note') {
      const value = 'test note on a frontend-only node'
      const edit = await mockBridge.command('graph_set_widget', {
        node_id: id, widget: observed.widget, value,
      })
      expect(edit.ok, edit.error).toBe(true)
      expect(await page.evaluate(id => {
        const app = (window as any).app
        return (app.rootGraph ?? app.graph).getNodeById(id).widgets[0].value
      }, id)).toBe(value)
    }
  }
})
