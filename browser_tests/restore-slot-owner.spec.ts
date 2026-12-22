import { test, expect } from './fixtures/panelTest'
import { claimFreshCanvas } from './fixtures/canvasIdentity'
import { routeWorktreeSource } from './fixtures/worktreeSource'

test('a failed node retries from its saved fields without copying live slot owners', async ({
  page, panel, mockBridge, context
}) => {
  await routeWorktreeSource(context)
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  const workflow_uuid = await claimFreshCanvas(page, mockBridge)

  // Simulate an extension that changes the input payload before throwing.
  // On current frontends the widget slots already point at the live node.
  await page.evaluate(() => {
    const w = window as any
    const proto = w.LiteGraph.LGraphNode.prototype
    const original = proto.configure
    w.configureCalls = []
    proto.configure = function (info: any) {
      if (Number(info.id) === 1 && info.type === 'EmptyImage') {
        const calls = w.configureCalls
        calls.push({
          width: info.widgets_values[0],
          owners: info.inputs.filter((slot: any) => Object.hasOwn(slot, '_node')).length
        })
        if (calls.length === 1) {
          info.widgets_values[0] = 2048
          info.widgets_values_named.width = 2048
          throw new Error('simulated extension failure')
        }
      }
      return original.call(this, info)
    }
  })
  const loaded = await mockBridge.command('graph_load', {
    workflow_uuid,
    graph: {
      last_node_id: 2, last_link_id: 1, version: 0.4, groups: [], config: {}, extra: {},
      links: [[1, 1, 0, 2, 0, 'IMAGE']],
      nodes: [
        {
          id: 1, type: 'EmptyImage', pos: [0, 0], size: [270, 130], flags: {}, order: 0, mode: 0,
          inputs: [], outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [1] }], properties: {},
          widgets_values: [64, 512, 1, 0], widgets_values_named: { width: 64, height: 512, batch_size: 1, color: 0 }
        },
        {
          id: 2, type: 'PreviewImage', pos: [400, 0], size: [140, 26], flags: {}, order: 1, mode: 0,
          inputs: [{ name: 'images', type: 'IMAGE', link: 1 }], outputs: [], properties: {}
        }
      ]
    }
  })
  expect(loaded.ok, loaded.error).toBe(true)
  expect(loaded.result?.nodes_restored_on_retry).toEqual([{ id: 1, type: 'EmptyImage' }])
  const result = await page.evaluate(() => {
    const w = window as any
    const graph = w.app.rootGraph ?? w.app.graph
    const node = graph.getNodeById(1)
    return {
      calls: w.configureCalls,
      width: node.widgets.find((widget: any) => widget.name === 'width').value,
      outputs: node.outputs[0].links,
      input: graph.getNodeById(2).inputs[0].link
    }
  })
  expect(result.calls).toHaveLength(2)
  expect(result.calls[1]).toEqual({ width: 64, owners: 0 })
  expect(result.width).toBe(64)
  expect(result.outputs).toEqual([1])
  expect(result.input).toBe(1)
})
