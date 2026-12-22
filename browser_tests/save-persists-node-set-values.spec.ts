/**
 * #878 — an in-place save must not write stale bytes.
 *
 * Every save route persists `wf.activeState` (workflow-save.js states this at ~394), and
 * ComfyUI's ChangeTracker fills that on USER INPUT events only. So a value written by a
 * NODE — an ImpactWildcardEncode populate, a control_after_generate roll, a subgraph's
 * promoted widgets — was absent from it, and an in-place save wrote the STALE bytes over
 * the user's real file.
 *
 * The COPY routes have flushed the canvas into the tracker before reading it since #708.
 * In-place — the one route that overwrites an EXISTING file — did not.
 *
 * This asserts on the BYTES ON DISK, read back through ComfyUI's own userdata API, not on
 * anything the panel reports. A save that returns `saved: true` while the file disagrees
 * with the screen is exactly the failure, so the panel's own account of it proves nothing.
 */
import { test, expect, deleteSavedWorkflow } from './fixtures/panelTest'
import { claimFreshCanvas, settleCanvas } from './fixtures/canvasIdentity'
import { routeWorktreeSource } from './fixtures/worktreeSource'

/** Read a saved workflow back off disk through ComfyUI's userdata API. */
async function readWidgetsFromDisk(
  page: import('@playwright/test').Page,
  workflowName: string,
  nodeType: string
) {
  return page.evaluate(
    async ({ name, type }) => {
      const api = (window as any).comfyAPI?.api?.api
      const res = await api.fetchApi(`/userdata/${encodeURIComponent('workflows/' + name + '.json')}`)
      if (!res.ok) return { error: res.status as number }
      const json = await res.json()
      const node = (json?.nodes || []).find((n: any) => n.type === type)
      return { widgets: (node?.widgets_values ?? null) as unknown[] | null }
    },
    { name: workflowName, type: nodeType }
  )
}

test('an in-place save persists a value the tracker never saw', async ({
  context,
  page,
  panel,
  mockBridge
}) => {
  await routeWorktreeSource(context)
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()

  await claimFreshCanvas(page, mockBridge)
  await page.evaluate(() => {
    const w = window as any
    const app = w.comfyAPI?.app?.app || w.app
    const graph = app?.canvas?.graph ?? app?.graph
    const LG = w.LiteGraph || w.comfyAPI?.litegraph?.LiteGraph
    graph.add(LG.createNode('EmptyLatentImage'))
  })
  await settleCanvas(page)

  // First save gives the tab a real path. A never-saved tab takes the COPY route,
  // which already flushed — this spec is about the in-place overwrite.
  // #907 — the try opens BEFORE the save, so a save that lands but then fails an
  // assertion is still cleaned up (codex). `name` is assigned inside and read by the
  // finally, which no-ops on an empty one.
  let name = ''
  try {
    // #907 — SAVE UNDER A NAME THAT IS UNMISTAKABLY OURS. An unnamed save gets
    // ComfyUI's `Untitled <date> <time>`, which is the SAME shape it gives the
    // developer's own unnamed saves — so a cleanup keyed on that name can delete
    // their work if they happen to save while the suite runs (codex). Naming it
    // here means nothing the suite deletes is ever ambiguous.
    const e2eName = `cmcp-e2e-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    const first = await mockBridge.command('workflow_save_as', { name: e2eName })
    expect(first.ok, 'the first save must succeed so the tab has a path').toBe(true)
    name = String(first.result?.workflow || '')
    expect(name, 'the save must report the workflow name').toBeTruthy()

    // Change a value the way a NODE does: directly, no user input event — and issue no
    // panel command afterwards, because the dispatch captures after every completed
    // command and would refresh the tracker, hiding the very lag this is about.
    await page.evaluate(() => {
      const w = window as any
      const app = w.comfyAPI?.app?.app || w.app
      const graph = app?.canvas?.graph ?? app?.graph
      const node = (graph?.nodes || []).find((n: any) => n.type === 'EmptyLatentImage')
      const widget = (node.widgets || []).find((x: any) => x.name === 'width')
      widget.value = 1337
    })

    // Precondition: the tracker must NOT have seen it, or this passes for the wrong reason.
    const trackerLagged = await page.evaluate(() => {
      const w = window as any
      const app = w.comfyAPI?.app?.app || w.app
      const wf = app?.extensionManager?.workflow?.activeWorkflow
      const node = (wf?.changeTracker?.activeState?.nodes || []).find(
        (n: any) => n.type === 'EmptyLatentImage'
      )
      return !((node?.widgets_values || []) as unknown[]).includes(1337)
    })
    expect(trackerLagged, 'precondition: the tracker must not have seen the change').toBe(true)

    const saved = await mockBridge.command('workflow_save', {})
    expect(saved.ok, saved.error).toBe(true)

    // THE BYTES, not the panel's account of them. Before #878 this was the node's
    // default — the file quietly disagreeing with the screen.
    const onDisk = await readWidgetsFromDisk(page, name, 'EmptyLatentImage')
    expect(onDisk.error, 'the saved workflow must be readable from disk').toBeUndefined()
    expect(onDisk.widgets, 'the saved file must carry the live value, not the tracker default').toContain(
      1337
    )
  } finally {
    await deleteSavedWorkflow(page, name)
  }
})

test('#2353 grounding keeps the same workflow editable across turns and saves the actual new values', async ({
  page, panel, mockBridge
}) => {
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  const original = await claimFreshCanvas(page, mockBridge)
  const add = await mockBridge.command('graph_add_node', { class_type: 'EmptyLatentImage' })
  expect(add.ok, add.error).toBe(true)
  const nodeId = add.result.added.id
  let path = ''
  const persisted = new Set<string>()
  page.on('request', request => {
    if (request.method() !== 'POST') return
    const url = new URL(request.url())
    if (url.searchParams.get('overwrite') !== 'false') return
    const pathname = decodeURIComponent(url.pathname)
    if (pathname.startsWith('/api/userdata/workflows/')) persisted.add(pathname)
  })

  for (const width of [576, 640, 768]) {
    const message = mockBridge.waitForUserMessage()
    await panel.sendMessage(`Change width to ${width}`)
    await message
    const active = (await mockBridge.command('workflow_list')).result?.active
    expect(active.workflow_uuid).toBe(original)
    if (!path) path = active.path
    expect(active.path).toBe(path)
    const edited = await mockBridge.command('graph_set_widget', {
      node_id: nodeId, widget: 'width', value: width, workflow_uuid: original
    })
    expect(edited.ok, edited.error).toBe(true)
    const saved = await mockBridge.command('workflow_save', { workflow_uuid: original })
    expect(saved.ok, saved.error).toBe(true)
    expect(saved.result?.workflow_uuid).toBe(original)
    expect(saved.result?.first_save).not.toBe(true)
    const onDisk = await readWidgetsFromDisk(page, saved.result.workflow, 'EmptyLatentImage')
    expect(onDisk.widgets).toContain(width)
    mockBridge.replyStreamed(`Width is ${width}.`)
    await expect(panel.agentBubbles.last()).toContainText(`Width is ${width}.`)
  }
  expect([...persisted]).toEqual([`/api/userdata/${path}`])
})

for (const hook of ['first write', 'loadGraphData', 'loadGraphDataNow']) {
  test(`#2353 a late edit at ${hook} survives a delayed first-save rebind`, async ({
    page, context, panel, mockBridge
  }) => {
    await routeWorktreeSource(context)
    await panel.goto()
    await panel.setBridgeUrl(mockBridge.url)
    await panel.openSidebar()
    await panel.connect()
    const original = await claimFreshCanvas(page, mockBridge)
    const add = await mockBridge.command('graph_add_node', { class_type: 'EmptyLatentImage' })
    expect(add.ok, add.error).toBe(true)
    const nodeId = add.result.added.id
    const edit = await mockBridge.command('graph_set_widget', {
      node_id: nodeId, widget: 'width', value: 704, workflow_uuid: original
    })
    expect(edit.ok, edit.error).toBe(true)
    const modern = await page.evaluate(({ id, hook }) => {
      const app = (window as any).comfyAPI.app.app
      const workflow = app.extensionManager.workflow.activeWorkflow
      if (!workflow.adoptGraph || typeof workflow.changeTracker?.isLoadingGraph !== 'boolean') return false
      if (hook === 'first write') return true
      const load = app[hook]
      if (typeof load !== 'function') return false
      app[hook] = function (...args: any[]) {
        if (args[4]?.__cmcpFirstSaveState) {
          // Emulate an extension changing a live value before it forwards the load.
          // There is no dirty event. The tracker and disk still say 704.
          app[hook] = load
          const node = app.graph.getNodeById(id)
          node.widgets.find((w: any) => w.name === 'width').value = 1337
        }
        return load.apply(this, args)
      }
      return true
    }, { id: nodeId, hook })
    test.skip(!modern, 'This frontend has no workflow-owned graph to rebind')
    const name = `cmcp-e2e-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    const graphId = await page.evaluate(() => (window as any).comfyAPI.app.app.rootGraph.id)
    if (hook === 'first write') {
      let edited = false
      await page.route(/\/userdata\/workflows.+cmcp-e2e-/i, async route => {
        if (edited || route.request().method() !== 'POST' || !route.request().url().includes(name)) {
          return route.fallback()
        }
        edited = true
        const response = await route.fetch()
        await page.evaluate(id => {
          const app = (window as any).comfyAPI.app.app
          const node = app.graph.getNodeById(id)
          node.widgets.find((w: any) => w.name === 'width').value = 1337
        }, nodeId)
        await route.fulfill({ response })
      })
    }
    const first = await mockBridge.command('workflow_save_as', { name, workflow_uuid: original })
    expect(first.ok, first.error).toBe(true)
    expect(first.result.saved).toBe(true)
    expect(first.result.canvas_repainted).not.toBe(true)
    const current = await page.evaluate(id => {
      const app = (window as any).comfyAPI.app.app
      return app.graph.getNodeById(id).widgets.find((w: any) => w.name === 'width').value
    }, nodeId)
    expect(current).toBe(1337)
    const onDisk = await readWidgetsFromDisk(page, name, 'EmptyLatentImage')
    expect(onDisk.widgets?.[0]).toBe(704)

    const inspect = (op?: 'undo' | 'redo') => page.evaluate(async ({ id, op }) => {
      const app = (window as any).comfyAPI.app.app
      const wf = app.extensionManager.workflow.activeWorkflow
      if (op) await wf.changeTracker[op]()
      const res = await (window as any).comfyAPI.api.api.fetchApi('/userdata/' + encodeURIComponent(wf.path))
      const disk = await res.json()
      return {
        dirty: wf.isModified,
        width: app.graph.getNodeById(id).widgets.find((w: any) => w.name === 'width').value,
        ids: [app.rootGraph.id, wf.changeTracker.activeState.id, disk.id],
        uuid: disk.extra?.comfyui_mcp?.workflow_uuid
      }
    }, { id: nodeId, op })
    const identity = { ids: [graphId, graphId, graphId], uuid: original }
    expect(await inspect()).toEqual({ ...identity, dirty: true, width: 1337 })
    const saveWidth = async (width: number) => {
      const saved = await mockBridge.command('workflow_save', { workflow_uuid: original })
      expect(saved.ok, saved.error).toBe(true)
      expect(saved.result.workflow_uuid).toBe(original)
      expect((await readWidgetsFromDisk(page, name, 'EmptyLatentImage')).widgets?.[0]).toBe(width)
      expect(await inspect()).toEqual({ ...identity, dirty: false, width })
    }
    await saveWidth(1337)
    if (hook === 'first write') {
      // Reproduce the 50 ms debounce expiring after the next widget write
      // but before the bridge's deferred undo capture. Flush the actual
      // frontend timer from the widget callback instead of racing a sleep.
      await page.evaluate(id => {
        const app = (window as any).comfyAPI.app.app
        const squash = app.extensionManager.workflow.activeWorkflow.changeTracker.squashState
        if (typeof squash?.flush !== 'function') return
        const widget = app.graph.getNodeById(id).widgets.find((w: any) => w.name === 'width')
        const callback = widget.callback
        widget.callback = function (...args: any[]) {
          widget.callback = callback
          const result = callback?.apply(this, args)
          squash.flush()
          return result
        }
        void squash()
      }, nodeId)
    }
    const again = await mockBridge.command('graph_set_widget', {
      node_id: nodeId, widget: 'width', value: 832, workflow_uuid: original
    })
    expect(again.ok, again.error).toBe(true)
    await saveWidth(832)
    expect(await inspect('undo')).toEqual({ ...identity, dirty: true, width: 1337 })
    expect(await inspect('undo')).toEqual({ ...identity, dirty: true, width: 704 })
    expect(await inspect('redo')).toEqual({ ...identity, dirty: true, width: 1337 })
    expect(await inspect('redo')).toEqual({ ...identity, dirty: false, width: 832 })
    await saveWidth(832)
    await deleteSavedWorkflow(page, name)
  })
}
