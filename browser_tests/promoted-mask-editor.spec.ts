import { randomUUID } from 'node:crypto'
import { test, expect } from './fixtures/panelTest'
import { claimFreshCanvas, settleCanvas } from './fixtures/canvasIdentity'
import { routeWorktreeSource } from './fixtures/worktreeSource'

function sharedLoadImage(original: string) {
  const type = randomUUID()
  const common = { flags: {}, order: 0, mode: 0, size: [360, 300] }
  const input = { name: 'image', type: 'COMBO', widget: { name: 'image' } }
  const host = (id: number) => ({
    ...common, id, type, pos: [(id - 76) * 420, 0], inputs: [{ ...input, link: null }], outputs: [],
    properties: { proxyWidgets: [['68', 'image'], ['68', 'upload']] }, widgets_values: [original]
  })
  const inner = {
    ...common, id: 68, type: 'LoadImage', pos: [0, 0], inputs: [{ ...input, link: 1 }],
    outputs: ['IMAGE', 'MASK'].map(name => ({ name, type: name, links: null })),
    properties: {}, widgets_values: [original, 'image']
  }
  const subgraph = {
    id: type, version: 1, revision: 0, config: {}, name: 'Mask source',
    state: { lastGroupId: 0, lastNodeId: 68, lastLinkId: 1, lastRerouteId: 0 },
    inputNode: { id: -10, bounding: [-300, 0, 120, 90] },
    outputNode: { id: -20, bounding: [500, 0, 120, 90] },
    inputs: [{ name: 'image', id: randomUUID(), linkIds: [1], type: 'COMBO', pos: [0, 0] }],
    outputs: [], widgets: [], groups: [], nodes: [inner], extra: {},
    links: [{ id: 1, origin_id: -10, origin_slot: 0, target_id: 68, target_slot: 0, type: 'COMBO' }]
  }
  return {
    version: 0.4, last_node_id: 77, last_link_id: 0, nodes: [host(76), host(77)],
    links: [], groups: [], config: {}, extra: {}, definitions: { subgraphs: [subgraph] }
  }
}

test('#435 native MaskEditor loads and updates only the chosen instance', async ({
  page, panel, mockBridge, context
}) => {
  await routeWorktreeSource(context)
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  await claimFreshCanvas(page, mockBridge)

  // Different dimensions expose a stale editor source. Keep inputs and all
  // generated layers in memory, including when testing against a user's server.
  const original = 'cmcp-e2e-original.png'
  const selected = 'cmcp-e2e-selected.png'
  const images = await page.evaluate(() => [[111, 205], [276, 192]].map(([width, height]) => {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    canvas.getContext('2d')!.fillRect(0, 0, width, height)
    return canvas.toDataURL().split(',')[1]
  }))
  await page.route(url => url.pathname.endsWith('/view'), route => {
    const file = new URL(route.request().url()).searchParams.get('filename')
    if (file !== original && file !== selected) return route.fallback()
    return route.fulfill({ body: Buffer.from(images[file === original ? 0 : 1], 'base64'), contentType: 'image/png' })
  })
  let uploads = 0
  await page.route(url => /\/upload\/(image|mask)$/.test(url.pathname), route => {
    const name = 'cmcp-e2e-mask-' + ++uploads + '.png'
    return route.fulfill({ json: { name, subfolder: '', type: 'input' } })
  })
  const ok = async (cmd: string, args = {}) => {
    const reply = await mockBridge.command(cmd, args, 25_000)
    expect(reply.ok, reply.error).toBe(true)
    return reply.result
  }
  await ok('graph_load', { graph: sharedLoadImage(original) })
  await settleCanvas(page)
  const { promoted_terminals } = await ok('graph_get_subgraph', { node_id: 76 })
  const image = promoted_terminals.filter((entry: any) => entry.widget === 'image')
  expect(image).toHaveLength(1)
  expect(String(image[0].terminal_node_id)).toBe('68')
  const perInstance = !!image[0].parent_rail.widget_id
  const args = { node_id: 76, widget: 'image', value: selected }
  if (!perInstance) {
    // ComfyUI 0.21.1 / frontend 1.43 has only a definition-wide image.
    const refused = await mockBridge.command('graph_set_widget', args)
    expect(refused.error).toMatch(/would also change its siblings/)
    const unchanged = (await ok('graph_serialize')).workflow
    expect(unchanged.definitions.subgraphs[0].nodes[0].widgets_values[0]).toBe(original)
    const single = sharedLoadImage(original)
    single.nodes.pop()
    await ok('graph_load', { graph: single })
    await settleCanvas(page)
  }
  const { set } = await ok('graph_set_widget', args)
  if (perInstance) expect(set.promoted_from.mask_editor_scope).toBe('instance')
  else expect(set.promoted_from.value_scope).toBe('subgraph_definition')
  await ok('graph_enter_subgraph', { node_id: 76 })
  await page.evaluate(() => {
    const w = window as any
    const canvas = (w.comfyAPI?.app?.app || w.app).canvas
    const menu: any[] = []
    canvas.graph.getNodeById(68).getExtraMenuOptions(canvas, menu)
    const item = menu.find(entry => /mask\s*editor/i.test(entry?.content))
    if (!item) throw new Error('MaskEditor menu item missing')
    item.callback()
  })
  const dialog = page.getByRole('dialog').filter({ hasText: /Mask Editor/i }).last()
  await expect(dialog.locator('canvas[width="276"][height="192"]').first()).toBeAttached()
  // A compatibility toast can overlap the toolbar in older frontend builds.
  await dialog.getByRole('button', { name: /Save$/ }).press('Enter')
  await expect(dialog).toBeHidden()
  expect(uploads).toBeGreaterThan(0)
  await ok('graph_exit_subgraph')
  const { workflow } = await ok('graph_serialize')
  const value = (id: number) => workflow.nodes.find((n: any) => n.id === id).widgets_values[0]
  const saved = /(cmcp-e2e-mask-|clipspace).*\.png/
  const shared = workflow.definitions.subgraphs[0].nodes[0].widgets_values[0]
  if (perInstance) {
    expect(value(76)).toMatch(saved)
    expect(value(77)).toBe(original)
    expect(shared).toBe(original)
  } else {
    expect(shared).toMatch(saved)
  }
})
