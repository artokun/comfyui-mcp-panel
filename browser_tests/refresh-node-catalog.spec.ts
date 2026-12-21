import { test, expect } from './fixtures/panelTest'
import { claimFreshCanvas, settleCanvas } from './fixtures/canvasIdentity'
import { routeWorktreeSource } from './fixtures/worktreeSource'

test('manual refresh updates live model choices and keeps the unsaved workflow usable', async ({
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
  const { id, acceptsDefs } = await page.evaluate(() => {
    const w = window as any
    const app = w.comfyAPI?.app?.app || w.app
    const node = (w.LiteGraph || w.comfyAPI?.litegraph?.LiteGraph).createNode('CheckpointLoaderSimple')
    const root = app.rootGraph || app.graph
    root.add(node)
    return {
      id: node.id,
      acceptsDefs: typeof app.fetchReloadedNodeDefs === 'function' && app.reloadNodeDefs?.length === 1
    }
  })
  await settleCanvas(page)
  await page.waitForTimeout(1700)
  let reads = 0
  let model = ''
  await page.route(/\/object_info(\?.*)?$/, async route => {
    reads++
    const response = await route.fetch()
    const json = await response.json()
    const combo = json.CheckpointLoaderSimple.input.required.ckpt_name
    if (Array.isArray(combo[0])) combo[0] = [model]
    else combo[1].options = [model]
    await route.fulfill({ response, json })
  })
  for (const name of ['first.safetensors', 'second.safetensors']) {
    model = name
    reads = 0
    const refresh = await mockBridge.command('refresh_nodes', { workflow_uuid: uuid }, 30000)
    expect(refresh.ok, refresh.error).toBe(true)
    expect(refresh.result.refreshed).toBe(true)
    if (acceptsDefs) expect(reads).toBe(1)
    const values = await page.evaluate(id => {
      const w = window as any
      const app = w.comfyAPI?.app?.app || w.app
      const loader = (app.rootGraph || app.graph).getNodeById(id)
      return loader.widgets.find((widget: any) => widget.name === 'ckpt_name').options.values
    }, id)
    expect(values).toContain(name)
    const outline = await mockBridge.command('graph_outline', { workflow_uuid: uuid })
    expect(outline.ok, outline.error).toBe(true)
  }
})
