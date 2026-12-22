import { test, expect, deleteSavedWorkflow } from './fixtures/panelTest'
import { claimFreshCanvas } from './fixtures/canvasIdentity'
import { routeWorktreeSource } from './fixtures/worktreeSource'

test('API imports keep a single editable workflow across first save and subsequent replacements', async ({
  page, panel, mockBridge, context
}) => {
  await routeWorktreeSource(context)
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()

  const background = await claimFreshCanvas(page, mockBridge)
  const add = await mockBridge.command('graph_add_node', { workflow_uuid: background, class_type: 'EmptyImage' })
  expect(add.ok, add.error).toBe(true)
  const fresh = await mockBridge.command('workflow_new')
  expect(fresh.ok, fresh.error).toBe(true)
  const workflow_uuid = await mockBridge.activeWorkflowUuid()
  expect(workflow_uuid).toBeTruthy()
  expect(workflow_uuid).not.toBe(background)

  // Keep the original caller's fence for every request, including after Save As.
  const ok = async (cmd: string, args = {}) => {
    const reply = await mockBridge.command(cmd, { ...args, workflow_uuid })
    expect(reply.ok, reply.error).toBe(true)
    return reply.result
  }
  const tabs = () => page.evaluate(() => {
    const w = window as any
    const store = (w.comfyAPI?.app?.app || w.app).extensionManager.workflow
    return {
      active: store.activeWorkflow.path,
      open: store.openWorkflows.map((item: any) => item.path),
      others: store.openWorkflows.filter((item: any) => item !== store.activeWorkflow)
        .map((item: any) => item.changeTracker?.activeState?.nodes)
    }
  })
  const name = 'cmcp-e2e-api-target-' + Date.now()
  try {
    for (const width of [64, 128, 192]) {
      const before = await tabs()
      const prompt = {
        '7': { class_type: 'EmptyImage', inputs: { width, height: 128, batch_size: 1, color: 0 } },
        '8': { class_type: 'PreviewImage', inputs: { images: ['7', 0] } }
      }
      const loaded = await ok('graph_load', { graph: width === 128 ? { prompt } : prompt })
      expect(loaded).toMatchObject({ loaded: true, format: 'api', workflow_uuid, node_count: 2 })
      expect(await tabs()).toEqual(before)
      // Check the actual root before any subsequent command can repair a clean tab.
      const stamp = await page.evaluate(() => {
        const w = window as any
        const app = w.comfyAPI?.app?.app || w.app
        return (app.rootGraph ?? app.graph).extra?.comfyui_mcp?.workflow_uuid
      })
      expect(stamp).toBe(workflow_uuid)
      for (const value of [width + 8, width + 16]) {
        await ok('graph_set_widget', { node_id: 7, widget: 'width', value })
      }
      await ok('workflow_save', width === 64 ? { name } : {})
      const saved = await page.evaluate(async name => {
        const api = (window as any).comfyAPI.api.api
        const res = await api.fetchApi('/userdata/' + encodeURIComponent('workflows/' + name + '.json'))
        const graph = await res.json()
        return graph.nodes.find((node: any) => String(node.id) === '7')?.widgets_values?.[0]
      }, name)
      expect(saved).toBe(width + 16)
      expect((await tabs()).others).toEqual(before.others)
    }
    const stale = await mockBridge.command('graph_set_widget', {
      workflow_uuid: background, node_id: 7, widget: 'width', value: 512
    })
    expect(stale.ok).toBe(false)
    expect(stale.error).toMatch(/workflow instance mismatch/i)
  } finally {
    await deleteSavedWorkflow(page, name)
  }
})

test('a dynamic video format can reorder links without stranding the next edit', async ({
  page, panel, mockBridge, context
}) => {
  await routeWorktreeSource(context)
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  const workflow_uuid = await claimFreshCanvas(page, mockBridge)
  expect(workflow_uuid).toBeTruthy()

  // The SaveVideo link is inserted first. Frontend 1.61 can move it to
  // the end when it builds the codec input for the chosen format.
  const graph = {
    '1': { class_type: 'SaveVideo', inputs: {
      filename_prefix: 'test', video: ['3', 0], format: 'mp4', 'format.codec': 'auto'
    } },
    '2': { class_type: 'EmptyImage', inputs: { width: 64, height: 128, batch_size: 1, color: 0 } },
    '3': { class_type: 'CreateVideo', inputs: { images: ['2', 0], fps: 24 } }
  }
  const loaded = await mockBridge.command('graph_load', { workflow_uuid, graph })
  expect(loaded.ok, loaded.error).toBe(true)
  expect(loaded.result).toMatchObject({ workflow_uuid, node_count: 3 })
  const stamp = await page.evaluate(() => {
    const w = window as any
    const app = w.comfyAPI?.app?.app || w.app
    return (app.rootGraph ?? app.graph).extra?.comfyui_mcp?.workflow_uuid
  })
  expect(stamp).toBe(workflow_uuid)
  const edit = await mockBridge.command('graph_set_widget', {
    workflow_uuid, node_id: 2, widget: 'width', value: 96
  })
  expect(edit.ok, edit.error).toBe(true)
  const live = await page.evaluate(() => {
    const w = window as any
    const app = w.comfyAPI?.app?.app || w.app
    const data = (app.rootGraph ?? app.graph).serialize()
    return {
      width: data.nodes.find((n: any) => Number(n.id) === 2).widgets_values[0],
      edges: data.links.map((l: any[]) => [Number(l[1]), Number(l[3])]).sort()
    }
  })
  expect(live).toEqual({ width: 96, edges: [[2, 3], [3, 1]] })
})
