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
    for (const [node_id, widget, value] of [
      [directory, 'value', 'folder-beta'], [edited, 'value', 'unused'], [prompt, 'text', 'updated prompt']
    ]) {
      const receipt = await ok('graph_set_widget', {
        node_id, widget, value, expected_value: '', defer_until_idle: true
      })
      expect(receipt).toMatchObject({ deferred: true, status: 'waiting_for_queue_idle' })
    }
    expect(await values()).toEqual(['', '', ''])
    await page.evaluate(id => {
      (window as any).app.rootGraph.getNodeById(id).widgets[0].value = 'manual'
    }, edited)
    state = 'pending'
    await expect.poll(() => pendingReads).toBeGreaterThan(1)
    expect(await values()).toEqual(['', 'manual', ''])
    state = 'idle'
    const expected = ['folder-beta', 'manual', 'updated prompt']
    await expect.poll(values).toEqual(expected)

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
