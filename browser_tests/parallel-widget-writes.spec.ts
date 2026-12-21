import { test, expect, deleteSavedWorkflow } from './fixtures/panelTest'
import { claimFreshCanvas, settleCanvas } from './fixtures/canvasIdentity'
import { routeWorktreeSource } from './fixtures/worktreeSource'

test('#2281 concurrent writes that share one schema request all reach the same saved workflow', async ({
  page, context, panel, mockBridge
}) => {
  test.setTimeout(60000)
  await routeWorktreeSource(context)
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  const uuid = await claimFreshCanvas(page, mockBridge)
  expect(uuid).toBeTruthy()
  const ids = await page.evaluate(() => {
    const w = window as any
    const app = w.comfyAPI?.app?.app || w.app
    const lg = w.LiteGraph || w.comfyAPI?.litegraph?.LiteGraph
    return Array.from({ length: 7 }, (_, i) => {
      const node = lg.createNode('CLIPTextEncode')
      node.pos = [i * 400, 64]
      ;(app.rootGraph || app.graph).add(node)
      return node.id
    })
  })
  await settleCanvas(page)
  const name = 'cmcp-e2e-parallel-' + Date.now()
  try {
    const first = await mockBridge.command('workflow_save', { name, workflow_uuid: uuid })
    expect(first.ok, first.error).toBe(true)
    // Expire the 1500ms startup cache before measuring the burst.
    await page.waitForTimeout(1700)
    let reads = 0
    await page.route(/\/object_info(\?.*)?$/, async route => {
      reads++
      // Give all seven commands a chance to join a single cold read.
      const response = await route.fetch()
      await new Promise(resolve => setTimeout(resolve, 200))
      await route.fulfill({ response })
    })
    const batch = await Promise.all(ids.map((id, i) => mockBridge.command('graph_set_widget', {
      node_id: id, widget: 'text', value: 'Prompt ' + i, workflow_uuid: uuid
    })))
    for (const edit of batch) expect(edit.ok, edit.error).toBe(true)
    expect(reads).toBe(1)
    const saved = await mockBridge.command('workflow_save', { workflow_uuid: uuid })
    expect(saved.ok, saved.error).toBe(true)
    expect(saved.result.workflow_uuid).toBe(uuid)
    const persisted = await page.evaluate(async name => {
      const api = (window as any).comfyAPI.api.api
      const resp = await api.fetchApi('/userdata/' + encodeURIComponent('workflows/' + name + '.json'))
      const json = await resp.json()
      return Object.fromEntries(json.nodes.map((n: any) => [n.id, n.widgets_values[0]]))
    }, name)
    for (const [i, id] of ids.entries()) expect(persisted[id]).toBe('Prompt ' + i)
  } finally {
    await deleteSavedWorkflow(page, name)
  }
})
