import { test, expect } from './fixtures/panelTest'
import { claimFreshCanvas } from './fixtures/canvasIdentity'
import { routeWorktreeSource } from './fixtures/worktreeSource'

test('#220 grouping uses the nodes listed in the open subgraph while its index is stale', async ({
  page, context, panel, mockBridge
}) => {
  await routeWorktreeSource(context)
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  await claimFreshCanvas(page, mockBridge)
  const first = await mockBridge.command('graph_add_node', { class_type: 'EmptyLatentImage' })
  expect(first.ok, first.error).toBe(true)
  const sub = await mockBridge.command('graph_create_subgraph', { node_ids: [first.result.added.id] })
  expect(sub.ok, sub.error).toBe(true)
  const enter = await mockBridge.command('graph_enter_subgraph', { node_id: sub.result.subgraph.node_id })
  expect(enter.ok, enter.error).toBe(true)
  const outline = await mockBridge.command('graph_outline')
  expect(outline.result.viewing.scope).toBe('subgraph')
  const nodeId = first.result.added.id
  // Custom nodes can leave _nodes_by_id behind the live node list (#1759).
  // Exercise this mismatch on a native subgraph and preserve the root index.
  await page.evaluate(id => {
    const w = window as any
    const app = w.comfyAPI?.app?.app || w.app
    const g = app.canvas.graph
    if (!g._nodes.some((n: any) => String(n.id) === String(id))) throw new Error('inner node missing')
    const lookup = g.getNodeById.bind(g)
    g.getNodeById = (key: unknown) => String(key) === String(id) ? null : lookup(key)
  }, nodeId)
  const edited = await mockBridge.command('graph_set_widget', { node_id: nodeId, widget: 'height', value: 432 })
  expect(edited.ok, edited.error).toBe(true)
  const grouped = await mockBridge.command('graph_create_group', { node_ids: [nodeId], title: 'Inside' })
  expect(grouped.ok, grouped.error).toBe(true)
  expect(grouped.result.group.node_ids.map(String)).toEqual([String(nodeId)])
  const selected = await mockBridge.command('graph_select_nodes', { node_ids: [nodeId] })
  expect(selected.ok, selected.error).toBe(true)
  expect(selected.result.selected.map(String)).toEqual([String(nodeId)])
  const copied = await mockBridge.command('graph_copy_nodes', { node_ids: [nodeId] })
  expect(copied.ok, copied.error).toBe(true)
  expect(copied.result.copied).toBe(1)
  const paste = await mockBridge.command('graph_paste_nodes', { pos: [1400, 500] })
  expect(paste.ok, paste.error).toBe(true)
  const heights = await page.evaluate(() => {
    const w = window as any
    const app = w.comfyAPI?.app?.app || w.app
    return app.canvas.graph._nodes.map((n: any) => n.widgets?.find((v: any) => v.name === 'height')?.value)
  })
  expect(heights).toEqual([432, 432])
  expect(await page.evaluate(() => {
    const w = window as any
    const app = w.comfyAPI?.app?.app || w.app
    return [app.canvas.graph._groups.length, (app.rootGraph || app.graph)._groups.length]
  })).toEqual([2, 0])
})
