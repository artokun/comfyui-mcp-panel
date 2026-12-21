// #2383. A previous stale refusal recommends the recovery flag. If the blocker
// clears before the retry, the normal save path can now refresh this tracker.
import { test, expect, deleteSavedWorkflow } from './fixtures/panelTest'
import { claimFreshCanvas, settleCanvas } from './fixtures/canvasIdentity'
import { routeWorktreeSource } from './fixtures/worktreeSource'

for (const route of ['workflow_save', 'workflow_save_as']) {
  test(`#2383 ${route} recovers after undo releases and keeps the tab editable`, async ({
    context, page, panel, mockBridge
  }) => {
    test.setTimeout(60000)
    await routeWorktreeSource(context)
    await panel.goto()
    await panel.setBridgeUrl(mockBridge.url)
    await panel.openSidebar()
    await panel.connect()
    await claimFreshCanvas(page, mockBridge)
    const name = `cmcp-e2e-2383-${Date.now()}`
    const target = route === 'workflow_save' ? name : name + '-copy'
    const add = (count: number) => page.evaluate((count) => {
      const w = window as any
      const app = w.comfyAPI?.app?.app || w.app
      const lg = w.LiteGraph || w.comfyAPI?.litegraph?.LiteGraph
      const root = app.rootGraph || app.graph
      for (let i = 0; i < count; i++) root.add(lg.createNode('EmptyLatentImage'))
    }, count)
    const restore = (busy: boolean) => page.evaluate((busy) => {
      const w = window as any
      const app = w.comfyAPI?.app?.app || w.app
      const tracker = app.extensionManager.workflow.activeWorkflow.changeTracker
      tracker._restoringState = busy
      return [app.rootGraph.serialize().nodes.length, tracker.activeState.nodes.length, tracker.changeCount]
    }, busy)
    const diskCount = (file: string) => page.evaluate(async (file) => {
      const api = (window as any).comfyAPI.api.api
      const res = await api.fetchApi('/userdata/' + encodeURIComponent('workflows/' + file + '.json'))
      return res.ok ? (await res.json()).nodes.length : null
    }, file)
    try {
      await add(24)
      await settleCanvas(page)
      const first = await mockBridge.command('workflow_save', { name })
      expect(first.ok, first.error).toBe(true)
      expect(await diskCount(name)).toBe(24)
      // Let the first save's delayed squash finish before inducing lag.
      await page.waitForTimeout(500)
      mockBridge.forgetWorkflowUuid()
      const originalUuid = await mockBridge.activeWorkflowUuid()
      expect(originalUuid).toBeTruthy()
      await restore(true)
      await add(5)
      const blocked = await mockBridge.command('workflow_save', {})
      expect(blocked.ok).toBe(false)
      expect(blocked.error).toMatch(/BEHIND the live canvas/)
      expect(await diskCount(name)).toBe(24)
      const stillBusy = await mockBridge.command(route, {
        ...(target !== name ? { name: target } : {}),
        close_stranded_transaction: true
      })
      expect(stillBusy.ok).toBe(false)
      expect(stillBusy.error).toMatch(/undo|restore/i)
      expect(await diskCount(name)).toBe(24)
      if (target !== name) expect(await diskCount(target)).toBeNull()
      expect(await restore(false)).toEqual([29, 24, 0])
      const saved = await mockBridge.command(route, {
        ...(target !== name ? { name: target } : {}),
        close_stranded_transaction: true
      })
      expect(saved.ok, saved.error).toBe(true)
      expect(await diskCount(target)).toBe(29)
      if (target !== name) expect(await diskCount(name)).toBe(24)
      if (target !== name) mockBridge.forgetWorkflowUuid()
      const next = await mockBridge.command('graph_add_node', { class_type: 'EmptyLatentImage' })
      expect(next.ok, next.error).toBe(true)
      const again = await mockBridge.command('workflow_save', {})
      expect(again.ok, again.error).toBe(true)
      expect(await diskCount(target)).toBe(30)
      if (target === name) {
        mockBridge.forgetWorkflowUuid()
        expect(await mockBridge.activeWorkflowUuid()).toBe(originalUuid)
      }
    } finally {
      await restore(false).catch(() => {})
      if (target !== name) await deleteSavedWorkflow(page, target)
      await deleteSavedWorkflow(page, name)
    }
  })
}
