import { test, expect } from './fixtures/panelTest'
import { claimFreshCanvas } from './fixtures/canvasIdentity'
import { routeWorktreeSource } from './fixtures/worktreeSource'

for (const action of ['switch workflows', 'zoom', 'drag', 'scroll', 'wait', 'keep watching'] as const) {
  test(`a pending canvas fit respects the next action when I ${action}`, async ({
    context, page, panel, mockBridge
  }) => {
    await routeWorktreeSource(context)
    await panel.goto()
    await panel.setBridgeUrl(mockBridge.url)
    await panel.openSidebar()
    await panel.connect()
    const workflow_uuid = await claimFreshCanvas(page, mockBridge)
    const moves = await page.evaluateHandle(() => {
      const w = window as any
      const canvas = (w.comfyAPI?.app?.app || w.app).canvas
      const animate = canvas.animateToBounds
      const durations: number[] = []
      canvas.animateToBounds = function (bounds: number[], options: { duration: number }) {
        durations.push(options.duration)
        return animate.call(this, bounds, options)
      }
      return durations
    })
    const add = await mockBridge.command('graph_add_node', { class_type: 'EmptyImage', workflow_uuid })
    expect(add.ok, add.error).toBe(true)
    if (action !== 'switch workflows' && action !== 'keep watching') {
      if (action === 'zoom') {
        const zoom = await mockBridge.command('graph_canvas', { action: 'zoom', scale: 0.55, workflow_uuid })
        expect(zoom.ok, zoom.error).toBe(true)
      } else if (action !== 'wait') {
        await page.evaluate(gesture => {
          const w = window as any
          const canvas = (w.comfyAPI?.app?.app || w.app).canvas
          canvas.canvas.dispatchEvent(gesture === 'scroll'
            ? new WheelEvent('wheel', { bubbles: true })
            : new PointerEvent('pointerdown', { bubbles: true }))
        }, action)
      }
      // Let the 700 ms fit scheduled by graph_add_node run if still armed.
      await page.waitForTimeout(1100)
      expect(await moves.jsonValue()).toEqual(action === 'wait' ? [400] : [])
      return
    }

    const edit = await mockBridge.command('graph_set_widget', {
      node_id: add.result.added.id, widget: 'width', value: 384, workflow_uuid
    })
    expect(edit.ok, edit.error).toBe(true)
    if (action === 'switch workflows') {
      const fresh = await mockBridge.command('workflow_new')
      expect(fresh.ok, fresh.error).toBe(true)
      // Give the second workflow real content without asking the panel to
      // reframe it. An empty graph would hide a stray fit.
      await page.evaluate(() => {
        const w = window as any
        const app = w.comfyAPI?.app?.app || w.app
        const node = (w.LiteGraph || w.comfyAPI.litegraph.LiteGraph).createNode('EmptyImage')
        node.pos = [2700, 900]
        app.graph.add(node)
      })
    }
    // The widget's 350 ms focus replaces the structural fit. Only a viewer
    // who stayed on that canvas should get the 400 ms idle fit five seconds later.
    await page.waitForTimeout(5400)
    expect(await moves.jsonValue()).toEqual(action === 'keep watching' ? [350, 400] : [350])
  })
}
