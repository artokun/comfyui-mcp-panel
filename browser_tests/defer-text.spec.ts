import { test, expect, deleteSavedWorkflow } from './fixtures/panelTest'
import { claimFreshCanvas } from './fixtures/canvasIdentity'
import { routeWorktreeSource } from './fixtures/worktreeSource'

test('#1716 deferred text waits through pending jobs and respects a newer edit', async ({
  page, panel, mockBridge, context
}) => {
  await routeWorktreeSource(context)
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()

  const name = 'cmcp-e2e-defer-' + Date.now()
  const workflow_uuid = await claimFreshCanvas(page, mockBridge)
  const ok = async (cmd: string, args = {}) => {
    const reply = await mockBridge.command(cmd, { workflow_uuid, ...args })
    expect(reply.ok, reply.error).toBe(true)
    return reply.result
  }
  const add = async (class_type: string) => Number((await ok('graph_add_node', { class_type })).added.id)

  try {
    const directory = await add('PrimitiveString')
    const edited = await add('PrimitiveString')
    const prompt = await add('CLIPTextEncode')
    const ids = [directory, edited, prompt]
    await ok('workflow_save', { name })
    const values = () => page.evaluate(ids => {
      const graph = (window as any).app.rootGraph
      return ids.map(id => graph.getNodeById(id).widgets[0].value)
    }, ids)

    let state = 'running'
    let pendingReads = 0
    const job = [1, 'probe', {}, {}, []]
    await page.route(/\/queue(?:\?.*)?$/, async route => {
      if (route.request().method() !== 'GET') return route.continue()
      if (state === 'pending') pendingReads++
      await route.fulfill({ json: {
        queue_running: state === 'running' ? [job] : [],
        queue_pending: state === 'pending' ? [job] : []
      } })
    })
    const receipts: string[] = []
    const statuses = async () => {
      const rows = (await ok('workflow_list')).deferred_widget_receipts
      return receipts.map(id => rows.find((r: any) => r.receipt === id)?.status)
    }
    for (const [node_id, widget, value] of [
      [directory, 'value', 'folder-beta'], [edited, 'value', 'unused'], [prompt, 'text', 'updated prompt']
    ]) {
      const receipt = await ok('graph_set_widget', {
        node_id, widget, value, expected_value: '', defer_until_idle: true
      })
      receipts.push(receipt.receipt)
      expect(receipt).toMatchObject({ deferred: true, status: 'waiting_for_queue_idle' })
    }
    expect(await statuses()).toEqual(Array(3).fill('waiting_for_queue_idle'))
    expect(await values()).toEqual(['', '', ''])
    await page.evaluate(id => {
      (window as any).app.rootGraph.getNodeById(id).widgets[0].value = 'manual'
    }, edited)
    state = 'pending'
    await expect.poll(() => pendingReads).toBeGreaterThan(1)
    expect(await values()).toEqual(['', 'manual', ''])
    state = 'idle'
    const expected = ['folder-beta', 'manual', 'updated prompt']
    await expect.poll(statuses).toEqual(['applied', 'refused', 'applied'])
    expect(await values()).toEqual(expected)

    await ok('workflow_save')
    const file = await page.evaluate(async name => {
      const api = (window as any).comfyAPI.api.api
      const res = await api.fetchApi('/userdata/' + encodeURIComponent('workflows/' + name + '.json'))
      return res.json()
    }, name)
    expect(ids.map(id => file.nodes.find((n: any) => Number(n.id) === id).widgets_values[0])).toEqual(expected)
  } finally {
    await deleteSavedWorkflow(page, name)
  }
})

// Two visible prompts backed by one shared node. The host values must stay
// independent of each other and of the value inside the definition.
function sharedPrompts() {
  const type = 'fc546aa2-1b99-4d96-bc9c-0d4522d08aff'
  const slot = { name: 'text', type: 'STRING', widget: { name: 'text' } }
  const host = (id: number, text: string) => ({
    id, type, pos: [id * 400, 0], size: [350, 300], flags: {}, order: id, mode: 0,
    inputs: [{ ...slot, link: null }], outputs: [], widgets_values: [text],
    properties: { proxyWidgets: [['3', 'text']] }
  })
  return {
    version: 0.4, last_node_id: 3, last_link_id: 1, links: [], groups: [], config: {}, extra: {},
    nodes: [host(1, 'selected'), host(2, 'sibling')],
    definitions: { subgraphs: [{
      id: type, name: 'Prompt', version: 1, revision: 0, config: {}, extra: {},
      state: { lastGroupId: 0, lastNodeId: 3, lastLinkId: 1, lastRerouteId: 0 },
      inputNode: { id: -10, bounding: [-300, 0, 150, 100] },
      outputNode: { id: -20, bounding: [450, 0, 150, 100] },
      inputs: [{ id: '05a46dc7-e050-4eae-a3c0-473c686408ad', name: 'text', type: 'STRING', linkIds: [1], pos: [0, 0] }],
      links: [{ id: 1, origin_id: -10, origin_slot: 0, target_id: 3, target_slot: 1, type: 'STRING' }],
      outputs: [], groups: [], widgets: [],
      nodes: [{
        id: 3, type: 'CLIPTextEncode', pos: [0, 0], size: [300, 200], flags: {}, order: 0, mode: 0,
        inputs: [{ name: 'clip', type: 'CLIP', link: null }, { ...slot, link: 1 }],
        outputs: [{ name: 'CONDITIONING', type: 'CONDITIONING', links: null }],
        properties: {}, widgets_values: ['shared']
      }]
    }] }
  }
}

test('opening a newer workflow preserves both visible prompts and leaves the disk file untouched', async ({
  page, panel, mockBridge, context
}) => {
  await routeWorktreeSource(context)
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  await claimFreshCanvas(page, mockBridge)

  // A 1.61 export has the text input before clip and names the overrides.
  const graph: any = sharedPrompts()
  for (const host of graph.nodes) {
    host.properties = { previewExposures: [] }
    host.widgets_values_named = { text: host.widgets_values[0] }
  }
  const def = graph.definitions.subgraphs[0]
  const inner = def.nodes[0]
  inner.inputs.reverse()
  def.links[0].target_slot = 0
  inner.properties = { 'Node name for S&R': 'CLIPTextEncode' }
  inner.widgets_values_named = { text: 'shared' }
  for (const slot of [...inner.inputs, ...inner.outputs]) slot.localized_name = slot.name
  const name = 'cmcp-e2e-prompt-file-' + Date.now()
  const path = 'workflows/' + name + '.json'
  const url = '/userdata/' + encodeURIComponent(path)
  const raw = JSON.stringify(graph)
  const readFile = () => page.evaluate(async url => {
    const res = await (window as any).comfyAPI.api.api.fetchApi(url)
    return res.text()
  }, url)
  const created = await page.evaluate(async ({ url, raw }) => {
    const res = await (window as any).comfyAPI.api.api.fetchApi(url + '?overwrite=false', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw
    })
    return res.ok
  }, { url, raw })
  expect(created).toBe(true)
  try {
    const opened = await mockBridge.command('workflow_open', { path })
    expect(opened.ok, opened.error).toBe(true)
    expect(await readFile()).toBe(raw)
    const workflow_uuid = opened.result.workflow_uuid
    expect(workflow_uuid).toBeTruthy()
    const prompts = () => page.evaluate(async () => {
      const { output } = await (window as any).app.graphToPrompt()
      return ['1:3', '2:3'].map(id => {
        const text = output[id].inputs.text
        return Array.isArray(text) ? output[text[0]].inputs.value : text
      })
    })
    expect(await prompts()).toEqual(['selected', 'sibling'])
    const route = opened.result.legacy_prompt_inputs?.[0]
    if (route) {
      expect(route.host_node_id).toBe(1)
      expect(await page.evaluate(() => (window as any).app.extensionManager.workflow.activeWorkflow.isModified)).toBe(true)
    }
    const edit = await mockBridge.command('graph_set_widget', {
      workflow_uuid, node_id: route?.node_id ?? 1, widget: route?.widget ?? 'text', value: 'after open'
    })
    expect(edit.ok, edit.error).toBe(true)
    expect(await prompts()).toEqual(['after open', 'sibling'])
    expect(await readFile()).toBe(raw)
    const saved = await mockBridge.command('workflow_save', { workflow_uuid })
    expect(saved.ok, saved.error).toBe(true)
    const file = JSON.parse(await readFile())
    const ids = route ? opened.result.legacy_prompt_inputs.map((r: any) => r.node_id) : [1, 2]
    expect(ids.map((id: number) => file.nodes.find((n: any) => n.id === id).widgets_values[0]))
      .toEqual(['after open', 'sibling'])
    expect(file.definitions.subgraphs[0].nodes[0].widgets_values).toEqual(['shared'])
  } finally {
    await deleteSavedWorkflow(page, name)
  }
})

for (const changed of [false, true]) {
  test('#1716 deferred subgraph prompt ' + (changed ? 'refuses a new hook' : 'edits just one copy'), async ({
    page, panel, mockBridge, context
  }) => {
    await routeWorktreeSource(context)
    await panel.goto()
    await panel.setBridgeUrl(mockBridge.url)
    await panel.openSidebar()
    await panel.connect()
    const workflow_uuid = await claimFreshCanvas(page, mockBridge)
    const ok = async (cmd: string, args = {}) => {
      const reply = await mockBridge.command(cmd, { workflow_uuid, ...args })
      expect(reply.ok, reply.error).toBe(true)
      return reply.result
    }
    const legacy = await page.evaluate(() => {
      const el = document.getElementById('vue-app') as any
      return el.__vue_app__.config.globalProperties.$pinia._s.has('promotion')
    })
    const loaded = await ok('graph_load', { graph: sharedPrompts() })
    if (legacy) {
      expect(loaded.legacy_prompt_inputs).toEqual([
        { host_node_id: 1, input: 'text', node_id: 4, widget: 'value' },
        { host_node_id: 2, input: 'text', node_id: 5, widget: 'value' }
      ])
    } else expect(loaded.legacy_prompt_inputs).toBeUndefined()
    expect(loaded.node_count).toBe(legacy ? 4 : 2)
    const { node_id, widget } = loaded.legacy_prompt_inputs?.[0] ?? { node_id: 1, widget: 'text' }
    const query = await ok('graph_query', { ids: [node_id], fields: 'detail', limit: 1 })
    const target = query.nodes[0]
    expect(target.widgets[widget]).toBe('selected')
    let busy = true
    await page.route(/\/queue(?:\?.*)?$/, async route => {
      await route.fulfill({ json: { queue_running: busy ? [[1, 'probe', {}, {}, []]] : [], queue_pending: [] } })
    })
    const receipt = await ok('graph_set_widget', {
      node_id, widget, value: 'new', expected_value: 'selected', defer_until_idle: true,
      expected_node_type: target.type, expected_node_identity: target.node_identity,
      // Only promoted widgets have a subgraph owner. A linked root
      // input is pinned by the identity of its own text node.
      ...(!legacy ? { expected_scope: { ...query.viewing, owner_node_id: '1' } } : {})
    })
    expect(receipt.deferred).toBe(true)
    const texts = () => page.evaluate(async legacy => {
      const app = (window as any).app
      const g = app.rootGraph
      const { output } = await app.graphToPrompt()
      const prompt = (owner: number) => {
        const text = output[owner + ':3'].inputs.text
        return Array.isArray(text) ? output[text[0]].inputs.value : text
      }
      const values = (legacy ? [4, 5] : [1, 2]).map(id => g.getNodeById(id).widgets[0].value)
      if (values[0] !== prompt(1) || values[1] !== prompt(2)) throw Error('execution prompt differs')
      return [...values, g.getNodeById(1).subgraph.getNodeById(3).widgets[0].value]
    }, legacy)
    expect(await texts()).toEqual(['selected', 'sibling', 'shared'])
    if (changed) {
      await page.evaluate(legacy => {
        const g = (window as any).app.rootGraph
        const target = legacy ? g.getNodeById(4) : g.getNodeById(1).subgraph.getNodeById(3)
        target.widgets[0].afterQueued = () => {}
      }, legacy)
    }
    busy = false
    await expect.poll(async () => {
      const rows = (await ok('workflow_list')).deferred_widget_receipts
      return rows.find((row: any) => row.receipt === receipt.receipt)?.status
    }).toBe(changed ? 'refused' : 'applied')
    const expected = [changed ? 'selected' : 'new', 'sibling', 'shared']
    expect(await texts()).toEqual(expected)
    const name = 'cmcp-e2e-prompt-' + Date.now()
    try {
      await ok('workflow_save', { name })
      await ok('workflow_open', { path: 'workflows/' + name + '.json' })
      expect((await ok('workflow_list')).active.workflow_uuid).toBe(workflow_uuid)
      expect(await texts()).toEqual(expected)
    } finally {
      await deleteSavedWorkflow(page, name)
    }
  })
}
