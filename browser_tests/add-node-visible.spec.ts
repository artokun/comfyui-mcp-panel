import { test, expect } from './fixtures/panelTest'
import { claimFreshCanvas } from './fixtures/canvasIdentity'

test('#2286 each acknowledged add is immediately editable on the same canvas', async ({
  page, panel, mockBridge
}) => {
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  await claimFreshCanvas(page, mockBridge)

  const ids = []
  for (const width of [640, 768, 832]) {
    const add = await mockBridge.command('graph_add_node', { class_type: 'EmptyLatentImage' })
    expect(add.ok, add.error).toBe(true)
    const id = add.result.added.id
    // No extra settle, refresh, graph read or write between these two calls.
    const edit = await mockBridge.command('graph_set_widget', { node_id: id, widget: 'width', value: width })
    expect(edit.ok, edit.error).toBe(true)
    ids.push(id)
  }
  const widths = await page.evaluate((ids) => {
    const w = window as any
    const graph = (w.comfyAPI?.app?.app || w.app).graph
    return ids.map((id) => {
      const node = graph.getNodeById(id)
      if (!node || !graph._nodes.includes(node)) return null
      return node.widgets.find((widget: any) => widget.name === 'width')?.value
    })
  }, ids)
  expect(widths).toEqual([640, 768, 832])
})
