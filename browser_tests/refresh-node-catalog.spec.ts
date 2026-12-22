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

test('a pending catalog download leaves a proven unsaved workflow identifiable, but an active restore still blocks', async ({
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
  await page.evaluate(() => {
    const w = window as any
    const app = w.comfyAPI?.app?.app || w.app
    const root = app.rootGraph || app.graph
    root.add((w.LiteGraph || w.comfyAPI.litegraph.LiteGraph).createNode('EmptyLatentImage'))
    app.extensionManager.workflow.activeWorkflow.changeTracker.captureCanvasState?.()
  })
  await settleCanvas(page)
  await page.waitForTimeout(1700)
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  let fetching = false
  await page.route(/\/object_info(\?.*)?$/, async route => {
    fetching = true
    await hold
    await route.continue()
  })
  const setRestoring = (value: boolean) => page.evaluate(flag => {
    const w = window as any
    const app = w.comfyAPI?.app?.app || w.app
    app.extensionManager.workflow.activeWorkflow.changeTracker._restoringState = flag
  }, value)
  const refresh = mockBridge.command('refresh_nodes', { workflow_uuid: uuid }, 30000)
  try {
    await expect.poll(() => fetching).toBe(true)
    const listed = await mockBridge.command('workflow_list', {}, 6500)
    expect(listed.ok, listed.error).toBe(true)
    expect(listed.result.active.workflow_uuid).toBe(uuid)
    await setRestoring(true)
    const busy = await mockBridge.command('workflow_list', {}, 6500)
    expect(busy.ok).toBe(false)
    expect(busy.error).toContain('could not verify a live workflow identity')
  } finally {
    release()
    await setRestoring(false)
  }
  expect((await refresh).ok).toBe(true)
  const outline = await mockBridge.command('graph_outline', { workflow_uuid: uuid })
  expect(outline.ok, outline.error).toBe(true)
  expect(outline.result.node_count).toBe(1)
})

for (const changed of [false, true]) {
  test(`#2303 a reconnect with a pending catalog fetch ${changed ? 'keeps changed content unconfirmed' : 'confirms a surviving canvas'}`, async ({
    page, context, panel, mockBridge
  }) => {
    await routeWorktreeSource(context)
    await panel.goto()
    await panel.setBridgeUrl(mockBridge.url)
    await panel.openSidebar()
    await panel.connect()
    const uuid = await claimFreshCanvas(page, mockBridge)
    const add = await mockBridge.command('graph_add_node', { class_type: 'EmptyLatentImage' })
    expect(add.ok, add.error).toBe(true)
    await settleCanvas(page)
    await page.waitForTimeout(1700)

    const backend = (event: string) => page.evaluate(name => {
      const w = window as any
      const api = w.comfyAPI?.api?.api || w.api
      api.dispatchEvent(new CustomEvent(name))
    }, event)
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    let fetching = false
    await page.route(/\/object_info(\?.*)?$/, async route => {
      fetching = true
      await hold
      await route.continue()
    })
    try {
      await backend('reconnecting')
      if (changed) {
        await page.evaluate(() => {
          const w = window as any
          const app = w.comfyAPI?.app?.app || w.app
          const node = (w.LiteGraph || w.comfyAPI?.litegraph?.LiteGraph).createNode('EmptyLatentImage')
          const root = app.rootGraph || app.graph
          root.add(node)
          app.extensionManager.workflow.activeWorkflow.changeTracker.captureCanvasState?.()
        })
        await settleCanvas(page)
      }
      await backend('reconnected')
      await expect.poll(() => fetching).toBe(true)
      const listed = await mockBridge.command('workflow_list', {}, 7500)
      expect(listed.ok, listed.error).toBe(true)
      expect(listed.result.active.workflow_uuid).toBe(uuid)
      expect(listed.result.active_confirmed).toBe(!changed)
      const outline = await mockBridge.command('graph_outline', { workflow_uuid: uuid })
      expect(outline.ok, outline.error).toBe(true)
      expect(outline.result.node_count).toBe(changed ? 2 : 1)
    } finally {
      release()
    }
  })
}

test('#2303 the first refresh request can finish on the new connection while the old download is stuck', async ({
  page, context, panel, mockBridge
}) => {
  await routeWorktreeSource(context)
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  const uuid = await claimFreshCanvas(page, mockBridge)
  const add = await mockBridge.command('graph_add_node', { class_type: 'EmptyLatentImage' })
  expect(add.ok, add.error).toBe(true)
  await settleCanvas(page)
  await page.waitForTimeout(1700)

  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  let reads = 0
  await page.route(/\/object_info(\?.*)?$/, async route => {
    if (++reads === 1) await hold
    await route.continue()
  })
  const manual = mockBridge.command('refresh_nodes', { workflow_uuid: uuid }, 12000)
  try {
    await expect.poll(() => reads).toBe(1)
    await page.evaluate(() => {
      const w = window as any
      const api = w.comfyAPI?.api?.api || w.api
      api.dispatchEvent(new CustomEvent('reconnecting'))
      api.dispatchEvent(new CustomEvent('reconnected'))
    })
    const reply = await manual
    expect(reply.ok, reply.error).toBe(true)
    expect(reply.result.refreshed, reply.result.reason).toBe(true)
    expect(reads).toBeGreaterThan(1)
    const listed = await mockBridge.command('workflow_list', {}, 7500)
    expect(listed.ok, listed.error).toBe(true)
    expect(listed.result.active.workflow_uuid).toBe(uuid)
    expect(listed.result.active_confirmed).toBe(true)
  } finally {
    release()
  }
})

test('#2303 a widget can verify its own class while the full catalog is stalled', async ({
  page, context, panel, mockBridge
}) => {
  await routeWorktreeSource(context)
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  const uuid = await claimFreshCanvas(page, mockBridge)
  const add = await mockBridge.command('graph_add_node', { class_type: 'EmptyLatentImage' })
  expect(add.ok, add.error).toBe(true)
  await settleCanvas(page)
  await page.waitForTimeout(1700)

  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  let broad = 0
  let scoped = 0
  await page.route(/\/object_info(\/EmptyLatentImage)?(\?.*)?$/, async route => {
    if (new URL(route.request().url()).pathname.endsWith('/object_info')) {
      broad++
      await hold
    } else {
      scoped++
    }
    await route.continue()
  })
  const refresh = mockBridge.command('refresh_nodes', { workflow_uuid: uuid }, 18000)
  try {
    await expect.poll(() => broad).toBeGreaterThan(0)
    const edit = await mockBridge.command('graph_set_widget', {
      node_id: add.result.added.id, widget: 'height', value: 432, workflow_uuid: uuid
    }, 7000)
    expect(edit.ok, edit.error).toBe(true)
    expect(scoped).toBe(1)
  } finally {
    release()
  }
  const reply = await refresh
  expect(reply.ok, reply.error).toBe(true)
  expect(reply.result.refreshed, reply.result.reason).toBe(true)
  const height = await page.evaluate(id => {
    const w = window as any
    const app = w.comfyAPI?.app?.app || w.app
    const node = (app.rootGraph || app.graph).getNodeById(id)
    return node.widgets.find((widget: any) => widget.name === 'height').value
  }, add.result.added.id)
  expect(height).toBe(432)
})

test('#289 add sees a newly installed class missing from the full catalog', async ({
  page, context, panel, mockBridge
}) => {
  test.setTimeout(60000)
  await routeWorktreeSource(context)
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  const uuid = await claimFreshCanvas(page, mockBridge)
  const sibling = await mockBridge.command('graph_add_node', {
    class_type: 'EmptyLatentImage', workflow_uuid: uuid
  })
  expect(sibling.ok, sibling.error).toBe(true)
  await settleCanvas(page)
  await page.waitForTimeout(1700)
  const classType = 'PanelNewLatentFixture'
  const defs = await (await page.request.get('/object_info/EmptyLatentImage')).json()
  let scopedReads = 0
  let installed = true
  // The full catalog is still the real pre-install response. Only the
  // class-scoped endpoint can see this definition, as in the restart report.
  await page.route(/\/object_info\/PanelNewLatentFixture(\?.*)?$/, async route => {
    scopedReads++
    if (!installed) return route.fulfill({ json: {} })
    await route.fulfill({
      json: {
        [classType]: { ...defs.EmptyLatentImage, name: classType, display_name: 'New latent fixture' }
      }
    })
  })
  const refresh = await mockBridge.command('refresh_nodes', { workflow_uuid: uuid }, 30000)
  expect(refresh.ok, refresh.error).toBe(true)
  expect(refresh.result.refreshed, JSON.stringify(refresh.result)).toBe(true)
  const add = await mockBridge.command('graph_add_node', { class_type: classType, workflow_uuid: uuid }, 30000)
  expect(add.ok, add.error).toBe(true)
  expect(scopedReads).toBeGreaterThan(0)
  expect(add.result.added.type).toBe(classType)
  const edit = await mockBridge.command('graph_set_widget', {
    node_id: add.result.added.id, widget: 'width', value: 640, workflow_uuid: uuid
  })
  expect(edit.ok, edit.error).toBe(true)
  const second = await mockBridge.command('graph_add_node', { class_type: classType, workflow_uuid: uuid }, 30000)
  expect(second.ok, second.error).toBe(true)
  const otherEdit = await mockBridge.command('graph_set_widget', {
    node_id: second.result.added.id, widget: 'width', value: 768, workflow_uuid: uuid
  })
  expect(otherEdit.ok, otherEdit.error).toBe(true)
  // The first reply must not retire its sibling in the same burst.
  const concurrent = await Promise.all([add, second].map((entry, i) =>
    mockBridge.command('graph_set_widget', {
      node_id: entry.result.added.id, widget: 'height', value: 800 + i * 32, workflow_uuid: uuid
    })))
  for (const reply of concurrent) expect(reply.ok, reply.error).toBe(true)

  installed = false
  const beforeRemoval = scopedReads
  const removed = await mockBridge.command('graph_set_widget', {
    node_id: add.result.added.id, widget: 'width', value: 800, workflow_uuid: uuid
  })
  expect(scopedReads).toBeGreaterThan(beforeRemoval)
  expect(removed.ok).toBe(false)
  expect(removed.error).toMatch(/absent|removed/i)
  const graph = await page.evaluate(name => {
    const w = window as any
    const app = w.comfyAPI?.app?.app || w.app
    const registry = (w.LiteGraph || w.comfyAPI.litegraph.LiteGraph).registered_node_types
    const nodes = (app.rootGraph || app.graph)._nodes.filter((n: any) => n.type === name)
    return {
      sibling: !!registry.EmptyLatentImage,
      heights: nodes.map((n: any) => n.widgets.find((widget: any) => widget.name === 'height')?.value),
      widths: nodes.map((n: any) => n.widgets.find((widget: any) => widget.name === 'width')?.value),
    }
  }, classType)
  expect(graph).toEqual({ sibling: true, widths: [640, 768], heights: [800, 832] })
})
