import { test, expect, deleteSavedWorkflow } from './fixtures/panelTest'
import { claimFreshCanvas } from './fixtures/canvasIdentity'
import { routeWorktreeSource } from './fixtures/worktreeSource'

for (const transition of ['paint', 'stuck', 'switch again']) {
  test(`#817 the first outline after a saved tab switch waits for its own canvas (${transition})`, async ({
    page, context, panel, mockBridge
  }) => {
    await routeWorktreeSource(context)
    await panel.goto()
    await panel.setBridgeUrl(mockBridge.url)
    await panel.openSidebar()
    await panel.connect()
    const prefix = 'cmcp-e2e-read-' + Date.now()
    const names = [prefix + '-a', prefix + '-b']
    let hello = ''
    const off = mockBridge.onFrame(f => {
      if (f.type === 'hello') hello = String(f.tab_id)
    })
    try {
      const ids = [await claimFreshCanvas(page, mockBridge)]
      for (const [i, name] of names.entries()) {
        if (i) {
          expect((await mockBridge.command('workflow_new')).ok).toBe(true)
          ids.push(await mockBridge.activeWorkflowUuid())
        }
        const workflow_uuid = ids[i]
        const node = await mockBridge.command('graph_add_node', {
          class_type: i ? 'EmptyLatentImage' : 'EmptyImage', workflow_uuid
        })
        expect(node.ok, node.error).toBe(true)
        const saved = await mockBridge.command('workflow_save_as', { name, workflow_uuid })
        expect(saved.result?.workflow_uuid, saved.error).toBe(workflow_uuid)
        await expect.poll(() => hello).toContain(name)
      }
      expect(ids[0]).not.toBe(ids[1])
      // An extension can split the store activation and actual graph load.
      // Leave B on screen after activating A and send the read during the gap.
      await page.evaluate(async name => {
        const w = window as any
        const store = w.app.extensionManager.workflow
        const a = store.openWorkflows.find((wf: any) => wf.path === 'workflows/' + name + '.json')
        const b = store.activeWorkflow
        const data = JSON.parse(JSON.stringify(a.activeState))
        w.finishSwitch = (revert: boolean) => revert
          ? store.openWorkflow(b)
          : w.app.loadGraphData(data, true, true, a)
        await store.openWorkflow(a)
      }, names[0])
      await expect.poll(() => hello, { intervals: [20] }).toContain(names[0])
      const read = mockBridge.command('graph_outline', { workflow_uuid: ids[0], max_chars: 2200 })
      if (transition !== 'stuck') {
        await page.waitForTimeout(200)
        await page.evaluate(revert => (window as any).finishSwitch(revert), transition === 'switch again')
      }
      const result = await read
      if (transition === 'paint') {
        expect(result.ok, result.error).toBe(true)
        expect(result.result.viewing.workflow_uuid).toBe(ids[0])
        expect(result.result.outline).toContain('EmptyImage')
        expect(result.result.outline).not.toContain('EmptyLatentImage')
      } else {
        expect(result.ok).toBe(false)
        expect(result.error).toContain(transition === 'stuck' ? 'root-workflow-uuid-mismatch' : 'switched again')
        const uuid = await page.evaluate(() => (window as any).app.rootGraph.extra.comfyui_mcp.workflow_uuid)
        expect(uuid).toBe(ids[1])
      }
    } finally {
      off()
      for (const name of names) await deleteSavedWorkflow(page, name)
    }
  })
}
