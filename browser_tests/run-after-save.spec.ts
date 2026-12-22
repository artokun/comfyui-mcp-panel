import { test, expect, deleteSavedWorkflow } from './fixtures/panelTest'
import { claimFreshCanvas } from './fixtures/canvasIdentity'
import { routeWorktreeSource } from './fixtures/worktreeSource'

test('a scoped run can follow the first save or Save As immediately', async ({
  page, context, panel, mockBridge,
}) => {
  await routeWorktreeSource(context)
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  const original = await claimFreshCanvas(page, mockBridge)
  const prefix = 'cmcp-e2e-run-after-save-' + Date.now()
  const names = [prefix, prefix + '-copy']
  const queued: string[][] = []
  await page.route(/\/prompt(?:\?.*)?$/, async route => {
    if (route.request().method() !== 'POST') return route.continue()
    queued.push(route.request().postDataJSON().partial_execution_targets?.map(String) ?? [])
    await route.fulfill({ json: { prompt_id: 'scope-' + queued.length, number: queued.length, node_errors: {} } })
  })
  const command = async (cmd: string, args: Record<string, unknown>) => {
    const reply = await mockBridge.command(cmd, args)
    expect(reply.ok, reply.error).toBe(true)
    return reply.result
  }
  try {
    const image = (await command('graph_add_node', { class_type: 'EmptyImage' })).added.id
    const preview = (await command('graph_add_node', { class_type: 'PreviewImage' })).added.id
    await command('graph_connect', { from_node_id: image, from_output: 0, to_node_id: preview, to_input: 'images' })
    for (const [i, name] of names.entries()) {
      const saved = await command('workflow_save_as', { name, workflow_uuid: original })
      expect(saved.saved).toBe(true)
      const uuid = saved.workflow_uuid
      expect(uuid).toBeTruthy()
      if (i === 0) expect(uuid).toBe(original)
      else expect(uuid).not.toBe(original)
      await command('graph_run', { to_node_id: preview, workflow_uuid: uuid })
      expect(queued).toHaveLength(i + 1)
      expect(queued[i]).toEqual([String(preview)])
    }

    // The old identity cannot run the new copy, even when the target IDs match.
    const stale = await mockBridge.command('graph_run', { to_node_id: preview, workflow_uuid: original })
    expect(stale.ok).toBe(false)
    expect(stale.error).toContain('workflow')
    expect(queued).toHaveLength(2)
  } finally {
    for (const name of names.reverse()) await deleteSavedWorkflow(page, name)
  }
})
