import { test, expect, deleteSavedWorkflow } from './fixtures/panelTest'
import { claimFreshCanvas } from './fixtures/canvasIdentity'

test('mcp#2914 the frontend Save As creates an independent file that accepts Ctrl+S', async ({
  page, panel, mockBridge
}) => {
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  await claimFreshCanvas(page, mockBridge)
  const added = await mockBridge.command('graph_add_node', { class_type: 'EmptyLatentImage' })
  expect(added.ok, added.error).toBe(true)
  const id = added.result.added.id
  const change = await mockBridge.command('graph_set_widget', { node_id: id, widget: 'width', value: 704 })
  expect(change.ok, change.error).toBe(true)
  const stem = `cmcp-e2e-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const copy = stem + '-copy'
  const base = await mockBridge.command('workflow_save_as', { name: stem + '-base' })
  expect(base.ok, base.error).toBe(true)
  const saved = await mockBridge.command('workflow_save_as', { name: stem })
  expect(saved.ok, saved.error).toBe(true)
  const uuid = saved.result.workflow_uuid
  const resaved = await mockBridge.command('workflow_save', { workflow_uuid: uuid })
  expect(resaved.ok, resaved.error).toBe(true)
  const read = async (name: string) => {
    const response = await page.request.get(`/api/userdata/${encodeURIComponent('workflows/' + name + '.json')}`)
    expect(response.ok(), await response.text()).toBe(true)
    return response.json()
  }
  const before = await read(stem)
  expect(before.nodes[0].widgets_values[0]).toBe(704)
  expect(before.extra.comfyui_mcp.workflow_uuid).toBe(uuid)
  expect(before.extra.comfyui_mcp.workflow_path).toBe('workflows/' + stem + '.json')
  const native = await page.evaluate(async name => {
    const app = (window as any).comfyAPI.app.app
    const svc = app.extensionManager.workflow
    const source = svc.activeWorkflow
    // Run the native command and only replace its filename prompt.
    const prompt = source.promptSave
    try {
      source.promptSave = async () => name
      await app.extensionManager.command.execute('Comfy.SaveWorkflowAs')
    } finally {
      source.promptSave = prompt
    }
    return svc.activeWorkflow?.path
  }, copy)
  const destination = 'workflows/' + copy + '.json'
  expect(native).toBe(destination)
  mockBridge.forgetWorkflowUuid()
  const listed = await mockBridge.command('workflow_list')
  const copyUuid = listed.result.active.workflow_uuid
  const initial = await read(copy)
  const current = await page.evaluate(async id => {
    const app = (window as any).comfyAPI.app.app
    const node = app.graph.getNodeById(id)
    app.graph.beforeChange()
    node.widgets.find((w: any) => w.name === 'width').value = 832
    app.graph.afterChange()
    await app.extensionManager.command.execute('Comfy.SaveWorkflow')
    return app.extensionManager.workflow.activeWorkflow?.path
  }, id)
  expect(current).toBe(destination)
  const after = await read(copy)
  expect(after.nodes[0].widgets_values[0]).toBe(832)
  expect(initial.extra.comfyui_mcp.workflow_path).toBe(destination)
  expect(initial.extra.comfyui_mcp.workflow_uuid).toBe(copyUuid)
  expect(copyUuid).not.toBe(uuid)
  expect(after.extra.comfyui_mcp).toEqual(initial.extra.comfyui_mcp)
  expect(await read(stem)).toEqual(before)
  await deleteSavedWorkflow(page, copy)
  await deleteSavedWorkflow(page, stem)
  await deleteSavedWorkflow(page, stem + '-base')
})
