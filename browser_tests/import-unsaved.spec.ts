import { test, expect, deleteSavedWorkflow } from './fixtures/panelTest'
import { claimFreshCanvas } from './fixtures/canvasIdentity'
import { routeWorktreeSource } from './fixtures/worktreeSource'

for (const format of ['UI', 'API', 'unchanged']) {
  test(`an in-place ${format} import is compared with the last saved workflow on close`, async ({
    context, page, panel, mockBridge
  }) => {
    await routeWorktreeSource(context)
    await panel.goto()
    await panel.setBridgeUrl(mockBridge.url)
    await panel.openSidebar()
    await panel.connect()
    let workflow_uuid = await claimFreshCanvas(page, mockBridge)
    const cmd = (action: string, args = {}) => mockBridge.command(action, { ...args, workflow_uuid })
    const ok = async (action: string, args = {}) => {
      const reply = await cmd(action, args)
      expect(reply.ok, reply.error).toBe(true)
      return reply.result
    }
    let graph: any = { '1': { class_type: 'EmptyImage', inputs: { width: 384, height: 416, batch_size: 1, color: 0 } } }
    if (format === 'UI') {
      await ok('graph_add_node', { class_type: 'EmptyImage' })
      graph = (await ok('graph_serialize')).workflow
      workflow_uuid = (await ok('workflow_new')).workflow_uuid
    }
    const name = 'cmcp-e2e-import-' + Date.now()
    const read = () => page.evaluate(async path => {
      const api = (window as any).comfyAPI.api.api
      const response = await api.fetchApi('/userdata/' + encodeURIComponent(path))
      return response.json()
    }, 'workflows/' + name + '.json')
    try {
      await ok('graph_add_node', { class_type: 'PreviewImage' })
      await ok('workflow_save', { name })
      const file = await read()
      expect(file.nodes[0].type).toBe('PreviewImage')
      await ok('graph_load', { graph: format === 'unchanged' ? file : graph })
      if (format !== 'unchanged') {
        // No intervening widget edit. The import itself must keep the tab open.
        const close = await cmd('workflow_close')
        expect(close.ok).toBe(false)
        expect(close.error).toMatch(/unsaved changes/i)
        expect(await read()).toEqual(file)
        await ok('workflow_save')
        expect((await read()).nodes[0].type).toBe('EmptyImage')
      }
      await ok('workflow_close')
    } finally {
      await deleteSavedWorkflow(page, name)
    }
  })
}
