// #2383. On the first save the frontend temporarily opens the destination
// record before the POST returns. Sidebar polling must not fork its UUID.
import { test, expect, deleteSavedWorkflow } from './fixtures/panelTest'
import { claimFreshCanvas, settleCanvas } from './fixtures/canvasIdentity'
import { routeWorktreeSource } from './fixtures/worktreeSource'

test('a slow first save preserves the canvas owner and later edits in the same workflow', async ({
  context, page, panel, mockBridge
}) => {
  test.setTimeout(60000)
  await routeWorktreeSource(context)
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  const original = await claimFreshCanvas(page, mockBridge)
  expect(original).toBeTruthy()
  const name = 'cmcp-e2e-slow-first-' + Date.now()
  let posted = 0
  let listing: ReturnType<typeof mockBridge.command> | undefined
  await page.route(/\/userdata\/workflows.{1,15}cmcp-e2e-slow-first-/i, async route => {
    if (route.request().method() !== 'POST' || !route.request().url().includes(name)) {
      return route.fallback()
    }
    const response = await route.fetch()
    if (++posted === 1) {
      // A concurrent inventory request and the 600ms poll both used to
      // register a competing owner before the save had even returned.
      listing = mockBridge.command('workflow_list', { workflow_uuid: null })
      await new Promise(resolve => setTimeout(resolve, 950))
    }
    await route.fulfill({ response })
  })
  const disk = () => page.evaluate(async name => {
    const api = (window as any).comfyAPI.api.api
    const res = await api.fetchApi('/userdata/' + encodeURIComponent('workflows/' + name + '.json'))
    const json = await res.json()
    return { count: json.nodes.length, uuid: json.extra?.comfyui_mcp?.workflow_uuid,
      amounts: json.nodes.filter((n: any) => n.type === 'RepeatLatentBatch').map((n: any) => n.widgets_values[0]) }
  }, name)
  try {
    await page.evaluate(() => {
      const w = window as any
      const app = w.comfyAPI?.app?.app || w.app
      const lg = w.LiteGraph || w.comfyAPI?.litegraph?.LiteGraph
      const root = app.rootGraph || app.graph
      for (let i = 0; i < 24; i++) root.add(lg.createNode('EmptyLatentImage'))
    })
    await settleCanvas(page)
    const first = await mockBridge.command('workflow_save', { name, workflow_uuid: original })
    expect(first.ok, first.error).toBe(true)
    expect(posted).toBe(1)
    const read = await listing
    expect(read?.ok, read?.error).toBe(true)
    expect(read?.result.active.workflow_uuid).toBe(original)
    expect(read?.result.active.path).toBe(`workflows/${name}.json`)
    expect(await disk()).toEqual({ count: 24, uuid: original, amounts: [] })
    expect(first.result.workflow_uuid).toBe(original)
    mockBridge.forgetWorkflowUuid()
    expect(await mockBridge.activeWorkflowUuid()).toBe(original)
    for (const amount of [5, 10, 15]) {
      const next = await mockBridge.command('graph_add_node', {
        class_type: 'RepeatLatentBatch', workflow_uuid: original
      })
      expect(next.ok, next.error).toBe(true)
      const edit = await mockBridge.command('graph_set_widget', {
        node_id: next.result.added.id, widget: 'amount', value: amount, workflow_uuid: original
      })
      expect(edit.ok, edit.error).toBe(true)
      const save = await mockBridge.command('workflow_save', { workflow_uuid: original })
      expect(save.ok, save.error).toBe(true)
      expect(save.result.workflow_uuid).toBe(original)
      expect(await disk()).toEqual({
        count: 24 + amount / 5, uuid: original, amounts: [5, 10, 15].filter(n => n <= amount)
      })
    }
    expect(posted).toBe(4)
  } finally {
    await deleteSavedWorkflow(page, name)
  }
})
