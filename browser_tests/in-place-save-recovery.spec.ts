import { test, expect, deleteSavedWorkflow } from './fixtures/panelTest'
import { claimFreshCanvas, settleCanvas } from './fixtures/canvasIdentity'
import { routeWorktreeSource } from './fixtures/worktreeSource'

for (const scenario of ['lost reply', 'late reply', 'blocked userdata POST']) {
  test(`in-place save with a ${scenario} preserves the next edit on the original tab`, async ({
    page, context, panel, mockBridge
  }) => {
    test.setTimeout(65000)
    await routeWorktreeSource(context)
    await panel.goto()
    await panel.setBridgeUrl(mockBridge.url)
    await panel.openSidebar()
    await panel.connect()
    const uuid = await claimFreshCanvas(page, mockBridge)
    const name = 'cmcp-e2e-저장-' + Date.now()
    const path = 'workflows/' + name + '.json'
    const cmd = (action: string, args = {}) =>
      mockBridge.command(action, { ...args, workflow_uuid: uuid }, 25000)
    const add = async () => {
      await page.evaluate(() => {
        const w = window as any
        const app = w.comfyAPI?.app?.app || w.app
        const graph = app.rootGraph || app.graph
        graph.add((w.LiteGraph || w.comfyAPI?.litegraph?.LiteGraph).createNode('EmptyLatentImage'))
        app.extensionManager.workflow.activeWorkflow.changeTracker.captureCanvasState?.()
      })
      await settleCanvas(page)
    }
    const read = () => page.evaluate(async path => {
      const api = (window as any).comfyAPI.api.api
      const response = await api.fetchApi('/userdata/' + encodeURIComponent(path))
      const graph = await response.json()
      return [graph.nodes.length, graph.extra?.comfyui_mcp?.workflow_uuid]
    }, path)
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    try {
      await add()
      const initial = await cmd('workflow_save', { name })
      expect(initial.ok, initial.error).toBe(true)
      expect(await read()).toEqual([1, uuid])
      await add()
      let posted = 0
      let committed = false
      await page.route(/\/userdata\//, async route => {
        const request = route.request()
        if (request.method() !== 'POST' || !decodeURIComponent(request.url()).includes(name)) {
          return route.fallback()
        }
        posted++
        if (scenario === 'blocked userdata POST') return route.abort('failed')
        const response = await route.fetch()
        committed = true
        await hold
        if (scenario === 'lost reply') return route.abort('failed')
        return route.fulfill({ response })
      })
      if (scenario === 'blocked userdata POST') {
        // #2302 needs the matching panel backend loaded in ComfyUI. Keep
        // blocking the normal route through the following edit and save.
        let recoveries = 0
        page.on('request', request => {
          if (request.method() === 'POST' && request.url().endsWith('/workflow/recover-save')) recoveries++
        })
        for (const count of [2, 3]) {
          if (count === 3) await add()
          const reply = await cmd('workflow_save')
          expect(reply.ok, reply.error).toBe(true)
          expect(await read()).toEqual([count, uuid])
          const list = (await cmd('workflow_list')).result
          expect(list.active.workflow_uuid).toBe(uuid)
          expect(list.open.find((row: any) => row.active).modified).toBe(false)
        }
        expect(posted).toBe(4)
        expect(recoveries).toBe(2)
        return
      }
      const pending = cmd('workflow_save')
      await expect.poll(() => committed).toBe(true)
      await add()
      if (scenario === 'lost reply') release()
      const reply = await pending
      if (scenario === 'late reply') {
        expect(reply.error).toMatch(/workflow_save did not finish/)
        release()
        await expect.poll(async () => {
          const list = (await cmd('workflow_list')).result
          return list?.late_save_receipts?.find((receipt: any) =>
            receipt.rid === reply.rid && receipt.cmd === 'workflow_save'
          )?.result?.workflow_uuid
        }).toBe(uuid)
      } else {
        expect(reply.ok, reply.error).toBe(true)
      }
      expect(posted).toBe(1)
      expect(await read()).toEqual([2, uuid])
      const list = (await cmd('workflow_list')).result
      expect(list.active.workflow_uuid).toBe(uuid)
      expect(list.open.find((row: any) => row.active).modified).toBe(true)
      await page.unroute(/\/userdata\//)
      const saved = await cmd('workflow_save')
      expect(saved.ok, saved.error).toBe(true)
      expect(await read()).toEqual([3, uuid])
    } finally {
      release()
      await deleteSavedWorkflow(page, name)
    }
  })
}
