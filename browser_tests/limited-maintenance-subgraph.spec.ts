import { test, expect } from './fixtures/panelTest'
import { routeWorktreeSource } from './fixtures/worktreeSource'
import type { MockBridge } from './fixtures/MockBridge'

async function command(bridge: MockBridge, cmd: string, args: Record<string, unknown> = {}) {
  const reply = await bridge.command(cmd, args, 20000) as unknown as { ok: boolean; result: any; error?: string }
  if (!reply.ok) throw new Error(reply.error)
  return reply.result
}
test.beforeEach(async ({ context }) => { await routeWorktreeSource(context) })

test('conversion retry has live provenance and unpack follows reminted identities', async ({ panel, mockBridge, page }) => {
  await panel.goto(); await page.keyboard.press('Escape'); await panel.setBridgeUrl(mockBridge.url); await panel.openSidebar(); await panel.connect()
  await command(mockBridge, 'graph_clear')
  const add = async (type: string) => Number((await command(mockBridge, 'graph_add_node', { class_type: type })).added.id)
  const source = await add('EmptyLatentImage'), middle = await add('LatentUpscale'), target = await add('VAEDecode')
  await command(mockBridge, 'graph_connect', { from_node_id: source, from_output: 0, to_node_id: middle, to_input: 'samples' })
  await command(mockBridge, 'graph_connect', { from_node_id: middle, from_output: 0, to_node_id: target, to_input: 'samples' })
  const first = await command(mockBridge, 'graph_create_subgraph', { node_ids: [middle] })
  const retry = await command(mockBridge, 'graph_create_subgraph', { node_ids: [middle] })
  expect(retry.subgraph.node_id).toBe(first.subgraph.node_id)
  expect(retry.subgraph.recovered).toBe(true)
  // A dynamic rebuild can put a live wire on a different, type-compatible
  // input. Use real slot APIs so this is the same failure on both frontends.
  // Assigning input.link = null now DELETES the edge from the topology store.
  await page.evaluate(async () => {
    const { app } = await import('/scripts/app.js' as string)
    const graph = app.graph, original = graph.unpackSubgraph
    graph.unpackSubgraph = function (...args: any[]) {
      const before = new Set(this._nodes)
      const result = original.apply(this, args)
      const child = this._nodes.find((n: any) => !before.has(n) && n.type === 'LatentUpscale')
      const decoder = this._nodes.find((n: any) => n.type === 'VAEDecode')
      for (const node of [child, decoder]) {
        const slot = node.inputs.findIndex((s: any) => s.name === 'samples')
        const link = node.getInputLink(slot)
        const source = this.getNodeById(link.origin_id)
        const out = link.origin_slot
        node.disconnectInput(slot)
        node.addInput('dynamic_wrong_slot', 'LATENT')
        const wrong = node.inputs.findIndex((s: any) => s.name === 'dynamic_wrong_slot')
        source.connect(out, node, wrong)
        if (!node.getInputLink(wrong) || node.getInputLink(slot)) throw new Error('wire was not scrambled')
      }
      return result
    }
  })
  const unpacked = await command(mockBridge, 'graph_unpack_subgraph', { node_id: first.subgraph.node_id })
  expect(unpacked.unpacked.external_links_identity_ok).toBe(true)
  expect(unpacked.unpacked.external_links_reseated).toBe(2)
  const state = await page.evaluate(async () => {
    const { app } = await import('/scripts/app.js' as string)
    const child = app.graph._nodes.find((n: any) => n.type === 'LatentUpscale')
    const slot = child.inputs.findIndex((s: any) => s.name === 'samples')
    const link = app.graph.links.get(child.inputs[slot].link)
    return { id: child.id, slot, targetSlot: link.target_slot, origin: link.origin_id,
      wrong: child.inputs.find((s: any) => s.name === 'dynamic_wrong_slot')?.link ?? null,
      properties: child.properties, targetOrigin: app.graph.links.get(app.graph._nodes.find((n: any) => n.type === 'VAEDecode').inputs[0].link).origin_id }
  })
  expect(String(state.id)).not.toBe(String(middle))
  expect(state.wrong).toBeNull()
  expect(state.targetSlot).toBe(state.slot)
  expect(String(state.origin)).toBe(String(source))
  expect(state.targetOrigin).toBe(state.id)
  expect(state.properties).not.toHaveProperty('__comfyui_mcp_unpack_identity')
  // Wait for the native undo load to settle before redo. The host can
  // already be visible while the previous workflow is still being restored.
  await page.evaluate(async () => {
    const { app } = await import('/scripts/app.js' as string)
    await app.extensionManager.command.execute('Comfy.Undo')
  })
  await expect.poll(async () => page.evaluate(async () => {
    const { app } = await import('/scripts/app.js' as string)
    const host = app.graph._nodes.find((n: any) => n.subgraph)
    return host ? { count: app.graph._nodes.length, markers: host.subgraph._nodes.some((n: any) => Object.hasOwn(n.properties ?? {}, '__comfyui_mcp_unpack_identity')) } : null
  })).toEqual({ count: 3, markers: false })
  await page.evaluate(async () => {
    const { app } = await import('/scripts/app.js' as string)
    await app.extensionManager.command.execute('Comfy.Redo')
  })
  await expect.poll(async () => page.evaluate(async () => {
    const { app } = await import('/scripts/app.js' as string)
    const child = app.graph._nodes.find((n: any) => n.type === 'LatentUpscale')
    if (!child) return false
    const decoder = app.graph._nodes.find((n: any) => n.type === 'VAEDecode')
    const source = app.graph._nodes.find((n: any) => n.type === 'EmptyLatentImage')
    return [[source, child], [child, decoder]].every(([origin, target]) => {
      if (!target || !origin) return false
      const i = target.inputs.findIndex((s: any) => s.name === 'samples')
      const link = target.getInputLink(i)
      return link?.target_slot === i && link.origin_id === origin.id &&
        target.inputs.find((s: any) => s.name === 'dynamic_wrong_slot')?.link == null
    })
  })).toBe(true)
})

test('unprovable unpack rolls back the complete workflow without duplicating conversion', async ({ panel, mockBridge, page }) => {
  await panel.goto(); await page.keyboard.press('Escape'); await panel.setBridgeUrl(mockBridge.url); await panel.openSidebar(); await panel.connect()
  await command(mockBridge, 'graph_clear')
  const source = Number((await command(mockBridge, 'graph_add_node', { class_type: 'EmptyLatentImage' })).added.id)
  const child = Number((await command(mockBridge, 'graph_add_node', { class_type: 'LatentUpscale' })).added.id)
  await command(mockBridge, 'graph_connect', { from_node_id: source, from_output: 0, to_node_id: child, to_input: 'samples' })
  const created = await command(mockBridge, 'graph_create_subgraph', { node_ids: [child] })
  await page.evaluate(async () => {
    const { app } = await import('/scripts/app.js' as string)
    const graph = app.graph, original = graph.unpackSubgraph
    graph.unpackSubgraph = function (...args: any[]) {
      const before = new Set(this._nodes)
      const result = original.apply(this, args)
      for (const node of this._nodes.filter((n: any) => !before.has(n))) delete node.properties.__comfyui_mcp_unpack_identity
      return result
    }
  })
  await expect(command(mockBridge, 'graph_unpack_subgraph', { node_id: created.subgraph.node_id })).rejects.toThrow(/refused[\s\S]*pre-unpack snapshot/)
  const result = await page.evaluate(async () => {
    const { app } = await import('/scripts/app.js' as string)
    const host = app.graph._nodes.find((n: any) => n.subgraph)
    return { nodes: app.graph._nodes.length, hosts: app.graph._nodes.filter((n: any) => n.subgraph).length,
      inputLink: host.inputs[0].link, markers: host.subgraph._nodes.some((n: any) => Object.hasOwn(n.properties ?? {}, '__comfyui_mcp_unpack_identity')) }
  })
  expect(result.nodes).toBe(2); expect(result.hosts).toBe(1); expect(result.inputLink).not.toBeNull(); expect(result.markers).toBe(false)
  // Rollback loads a new graph inventory; old provenance must never claim success.
  await expect(command(mockBridge, 'graph_create_subgraph', { node_ids: [child] })).rejects.toThrow(/NOT run|NOT retried/)
})

test('generated widget configuration gets serialized state and cannot acknowledge an overwritten value', async ({ panel, mockBridge, page }) => {
  await panel.goto(); await page.keyboard.press('Escape'); await panel.setBridgeUrl(mockBridge.url); await panel.openSidebar(); await panel.connect()
  await command(mockBridge, 'graph_clear')
  const id = Number((await command(mockBridge, 'graph_add_node', { class_type: 'EmptyLatentImage' })).added.id)
  await page.evaluate(async (id) => {
    const { app } = await import('/scripts/app.js' as string)
    const n = app.graph.getNodeById(id)
    n.widgets.find((w: any) => w.name === 'width').hidden = true
    n.addCustomWidget({ name: 'maintenance_generated_row', type: 'custom', options: { serialize: false },
      value: 'not a backend value', computeSize: () => [100, 20], draw: () => {} })
    n.onConfigure = function (info: any) {
      // Reproduce the reported pack hook's unconditional widgets_values read.
      this.properties.maintenanceSeen = info.widgets_values[0]
      if (this.properties.maintenanceOverwrite) this.widgets.find((w: any) => w.name === 'width').value = 512
    }
  }, id)
  const set = await command(mockBridge, 'graph_set_widget', { node_id: id, widget: 'width', value: 1024 })
  expect(set.set ?? set).not.toHaveProperty('generated_widgets_refresh_failed')
  expect(await page.evaluate(async id => {
    const { app } = await import('/scripts/app.js' as string)
    return app.graph.getNodeById(id).properties.maintenanceSeen
  }, id)).toBe(1024)
  await page.evaluate(async id => {
    const { app } = await import('/scripts/app.js' as string)
    app.graph.getNodeById(id).properties.maintenanceOverwrite = true
  }, id)
  await expect(command(mockBridge, 'graph_set_widget', { node_id: id, widget: 'width', value: 1536 })).rejects.toThrow(/retain|persist|overwrit|requested value/i)
})

test('error scan refuses detached nodes even when the live graph reuses their IDs', async ({ panel, mockBridge, page }) => {
  await panel.goto(); await page.keyboard.press('Escape'); await panel.setBridgeUrl(mockBridge.url); await panel.openSidebar(); await panel.connect()
  await command(mockBridge, 'graph_clear')
  const id = Number((await command(mockBridge, 'graph_add_node', { class_type: 'EmptyLatentImage' })).added.id)
  let release!: () => void, reached!: () => void
  const gate = new Promise<void>(r => { release = r }), held = new Promise<void>(r => { reached = r })
  await page.route(/\/(api\/)?system_stats(?:\?.*)?$/, async route => {
    reached(); await gate; await route.continue()
  })
  const scan = command(mockBridge, 'graph_get_errors')
  await held
  await page.evaluate(async id => {
    const { app } = await import('/scripts/app.js' as string)
    const old = app.graph.getNodeById(id), saved = old.serialize()
    app.graph.remove(old)
    const replacement = (window as any).LiteGraph.createNode(saved.type)
    replacement.configure(saved); replacement.id = id; app.graph.add(replacement)
    if (replacement === old) throw new Error('fixture must replace the node object')
  }, id)
  release()
  await expect(scan).rejects.toThrow(/DIFFERENT workflows|active workflow changed/i)
})
