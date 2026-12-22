import { test, expect, deleteSavedWorkflow } from './fixtures/panelTest'
import { claimFreshCanvas } from './fixtures/canvasIdentity'
import { routeWorktreeSource } from './fixtures/worktreeSource'

for (const end of ['connect', 'read', 'other edit', 'switch', 'stuck']) {
  test(`#2424 a mask rewire follows the pending tracker capture (${end})`, async ({
    page, panel, mockBridge, context
  }) => {
    await routeWorktreeSource(context)
    await panel.goto()
    await panel.setBridgeUrl(mockBridge.url)
    await panel.openSidebar()
    await panel.connect()

    const name = 'cmcp-e2e-mask-' + Date.now()
    let workflow_uuid = await claimFreshCanvas(page, mockBridge)
    if (end === 'switch') {
      expect((await mockBridge.command('workflow_new')).ok).toBe(true)
      workflow_uuid = await mockBridge.activeWorkflowUuid()
    }
    const send = (cmd: string, args = {}) => mockBridge.command(cmd, { workflow_uuid, ...args })
    const ok = async (cmd: string, args = {}) => {
      const reply = await send(cmd, args)
      expect(reply.ok, reply.error).toBe(true)
      return reply.result
    }
    const add = async (class_type: string) => Number((await ok('graph_add_node', { class_type })).added.id)

    try {
      const old = await add('SolidMask')
      const dest = await add('ImageCompositeMasked')
      for (let i = 0; i < 8; i++) await add('EmptyImage')
      const wire = (from_node_id: number) => ({ from_node_id, from_output: 0, to_node_id: dest, to_input: 'mask' })
      await ok('graph_connect', wire(old))
      await ok('workflow_save', { name })
      await page.waitForTimeout(200) // Let native squashState finish before opening the transaction.
      await page.evaluate(() => {
        const w = window as any
        const tracker = w.app.extensionManager.workflow.activeWorkflow.changeTracker
        tracker.beforeChange()
        w.finishMaskEdit = () => tracker.afterChange()
      })

      const mask = await add('LoadImageMask')
      await ok('graph_set_widget', { node_id: mask, widget: 'channel', value: 'red' })
      await ok('graph_disconnect', { node_id: dest, input: 'mask' })
      const counts = await page.evaluate(() => {
        const a = (window as any).app
        const state = a.extensionManager.workflow.activeWorkflow.changeTracker.activeState
        return [state.nodes.length, a.rootGraph._nodes.length, state.links.length, a.rootGraph.serialize().links.length]
      })
      expect(counts).toEqual([10, 11, 1, 0])

      const reply = end === 'read' ? send('graph_outline') : send('graph_connect', wire(mask))
      if (end !== 'stuck') {
        await page.waitForTimeout(200)
        await page.evaluate(async ({ end, mask }) => {
          const w = window as any
          if (end === 'other edit') {
            const n = w.app.rootGraph.getNodeById(mask)
            n.widgets.find((v: any) => v.name === 'channel').value = 'green'
          }
          if (end === 'switch') {
            const store = w.app.extensionManager.workflow
            const other = store.openWorkflows.find((wf: any) => wf.path !== store.activeWorkflow.path)
            await store.openWorkflow(other)
            return
          }
          w.finishMaskEdit()
        }, { end, mask })
      }
      const result = await reply
      if (end === 'switch') {
        expect(result.ok).toBe(false)
        expect(result.error).toContain('changed')
        expect(await page.evaluate(() => (window as any).app.rootGraph.serialize().links)).toHaveLength(0)
        return
      }
      if (end === 'stuck' || end === 'other edit') {
        expect(result.ok).toBe(false)
        expect(result.error).toContain(end === 'stuck' ? 'still recording' : 'changed')
        const links = await page.evaluate(() => (window as any).app.rootGraph.serialize().links)
        expect(links).toHaveLength(0)
        if (end === 'stuck') await page.evaluate(() => (window as any).finishMaskEdit())
        // Releasing the transaction after refusal must never apply the old request.
        await ok('graph_outline')
        expect(await page.evaluate(() => (window as any).app.rootGraph.serialize().links)).toHaveLength(0)
        return
      }
      expect(result.ok, result.error).toBe(true)
      expect(result.result.viewing.workflow_uuid).toBe(workflow_uuid)
      if (end === 'read') await ok('graph_connect', wire(mask))
      await ok('workflow_save')
      const file = await page.evaluate(async name => {
        const api = (window as any).comfyAPI.api.api
        const response = await api.fetchApi('/userdata/' + encodeURIComponent('workflows/' + name + '.json'))
        return response.json()
      }, name)
      expect(file.nodes).toHaveLength(11)
      expect(file.links).toHaveLength(1)
      expect(file.links[0].slice(1, 4)).toEqual([mask, 0, dest])
    } finally {
      await deleteSavedWorkflow(page, name)
    }
  })
}
