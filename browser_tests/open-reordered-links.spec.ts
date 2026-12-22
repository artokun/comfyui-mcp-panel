import { test, expect, deleteSavedWorkflow } from './fixtures/panelTest'
import { claimFreshCanvas, settleCanvas } from './fixtures/canvasIdentity'
import { routeWorktreeSource } from './fixtures/worktreeSource'

for (const changedWidth of [false, true]) {
  test(`#2501 opening reordered links ${changedWidth ? 'refuses a changed widget' : 'keeps the same workflow editable after a delayed slot rebuild'}`, async ({
    page, context, panel, mockBridge
  }) => {
    test.setTimeout(60000)
    await routeWorktreeSource(context)
    await panel.goto()
    await panel.setBridgeUrl(mockBridge.url)
    await panel.openSidebar()
    await panel.connect()
    const uuid = await claimFreshCanvas(page, mockBridge)
    const name = 'cmcp-e2e-reorder-' + Date.now()
    const path = 'workflows/' + name + '.json'
    const cmd = async (action: string, args = {}) => {
      const reply = await mockBridge.command(action, { ...args, workflow_uuid: uuid }, 25000)
      expect(reply.ok, reply.error).toBe(true)
      return reply.result
    }
    try {
      const src = (await cmd('graph_add_node', { class_type: 'EmptyImage' })).added.id
      const targets = []
      for (let i = 0; i < 2; i++) {
        const dst = (await cmd('graph_add_node', { class_type: 'PreviewImage' })).added.id
        targets.push(dst)
        await cmd('graph_connect', {
          from_node_id: src, from_output: 0, to_node_id: dst, to_input: 'images'
        })
      }
      await settleCanvas(page)
      await cmd('workflow_save', { name })
      await page.evaluate(({ src, dst, changedWidth }) => {
        const w = window as any
        const app = w.comfyAPI?.app?.app || w.app
        const load = app.loadGraphData
        w.testLoadCount = 0
        app.loadGraphData = async function (state: any, ...args: any[]) {
          w.testLoadCount++
          const result = await load.call(this, { ...state, links: [...state.links].reverse() }, ...args)
          const graph = app.rootGraph || app.graph
          if (changedWidth) {
            graph.getNodeById(src).widgets.find((widget: any) => widget.name === 'width').value += 16
          }
          // Dynamic switch nodes briefly expose a wildcard on each configure.
          const slot = graph.getNodeById(dst).inputs[0]
          const type = slot.type
          slot.type = '*'
          setTimeout(() => { slot.type = type }, 40)
          return result
        }
      }, { src, dst: targets[0], changedWidth })
      const open = await mockBridge.command('workflow_open', { path }, 25000)
      if (changedWidth) {
        expect(open.ok).toBe(false)
        expect(open.error).toMatch(/nodes.*links|links.*nodes/i)
        return
      }
      expect(open.ok, open.error).toBe(true)
      expect(open.result.links_reordered).toBe(true)
      expect(await page.evaluate(() => (window as any).testLoadCount)).toBe(1)
      await cmd('graph_set_widget', { node_id: src, widget: 'width', value: 80 })
      expect((await cmd('workflow_list')).active.workflow_uuid).toBe(uuid)
      expect(await page.evaluate(src => {
        const w = window as any
        const app = w.comfyAPI?.app?.app || w.app
        return (app.rootGraph || app.graph).getNodeById(src).widgets.find((widget: any) => widget.name === 'width').value
      }, src)).toBe(80)
    } finally {
      await deleteSavedWorkflow(page, name)
    }
  })
}
