import { test, expect } from './fixtures/panelTest'
import { claimFreshCanvas, settleCanvas } from './fixtures/canvasIdentity'
import { routeWorktreeSource } from './fixtures/worktreeSource'

test('widget check distinguishes the serialized workflow from the render prompt', async ({
  page, context, panel, mockBridge,
}) => {
  await routeWorktreeSource(context)
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  const workflow_uuid = await claimFreshCanvas(page, mockBridge)
  expect(workflow_uuid).toBeTruthy()

  const ids = await page.evaluate(() => {
    const w = window as any
    const app = w.comfyAPI?.app?.app || w.app
    const lg = w.LiteGraph || w.comfyAPI?.litegraph?.LiteGraph
    return [0, 1, 2, 3].map(i => {
      const node = lg.createNode('CLIPTextEncode')
      node.pos = [i * 400, 64]
      ;(app.rootGraph || app.graph).add(node)
      node.widgets[0].value = 'before'
      return node.id as number | string
    })
  })
  await settleCanvas(page)

  // Leave the real text editor, setter and graph intact. Simulate a custom
  // component that reads its own state on save, render, or both.
  await page.evaluate(ids => {
    const w = window as any
    const app = w.comfyAPI?.app?.app || w.app
    const graph = app.rootGraph || app.graph
    ids.forEach((id, i) => {
      const node = graph.getNodeById(id)
      if (i & 1) {
        const original = node.onSerialize
        node.onSerialize = function(data: any) {
          original?.call(this, data)
          data.widgets_values[0] = 'before'
          if (data.widgets_values_named) data.widgets_values_named.text = 'before'
        }
      }
      if (i & 2) node.widgets[0].serializeValue = () => 'before'
    })
  }, ids)
  const checks: unknown[] = []
  for (const node_id of ids) {
    const reply = await mockBridge.command('graph_set_widget', {
      node_id, workflow_uuid, widget: 'text', value: 'after', verify_serialization: true,
    })
    expect(reply.ok, reply.error).toBe(true)
    expect(reply.result.set.value).toBe('after')
    checks.push(reply.result.set.serialization)
  }

  // Independently compile the real graph. This test never submits a prompt.
  const actual = await page.evaluate(async ids => {
    const w = window as any
    const app = w.comfyAPI?.app?.app || w.app
    const graph = app.rootGraph || app.graph
    const saved = graph.serialize()
    const { output } = await app.graphToPrompt()
    return ids.map(id => ({
      live: graph.getNodeById(id).widgets[0].value,
      workflow: saved.nodes.find((n: any) => String(n.id) === String(id)).widgets_values[0],
      prompt: output[id].inputs.text,
    }))
  }, ids)
  actual.forEach(({ live, workflow, prompt }, i) => {
    expect(live).toBe('after')
    expect(workflow).toBe(i & 1 ? 'before' : 'after')
    expect(prompt).toBe(i & 2 ? 'before' : 'after')
    expect(checks[i]).toMatchObject({
      workflow: workflow === 'after' ? 'matched' : 'previous',
      prompt: prompt === 'after' ? 'matched' : 'previous',
      status: i === 0 ? 'matched' : 'diverged',
    })
  })
})
