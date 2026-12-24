import { randomUUID } from 'node:crypto'
import { test, expect } from './fixtures/panelTest'
import { claimFreshCanvas } from './fixtures/canvasIdentity'
import { routeWorktreeSource } from './fixtures/worktreeSource'

test('#1847 save a local subgraph, list it and add it to another workflow', async ({
  page, panel, mockBridge, context
}) => {
  await routeWorktreeSource(context)
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  const source = await claimFreshCanvas(page, mockBridge)

  // Exercise ComfyUI's actual publish, registration and deserialization. Keep
  // the single test file in memory so the user's library stays untouched.
  const name = 'cmcp-e2e-' + randomUUID()
  const path = 'subgraphs/' + name + '.json'
  let writes = 0
  let body = ''
  await page.route(url => decodeURIComponent(url.pathname).endsWith('/userdata/' + path), async route => {
    const req = route.request()
    if (req.method() === 'POST') {
      writes++
      body = req.postData() ?? ''
      const info = { path, size: Buffer.byteLength(body), modified: Date.now(), created: Date.now() }
      await route.fulfill({ json: new URL(req.url()).searchParams.get('full_info') === 'true' ? info : path })
    } else if (req.method() === 'GET' && body) {
      await route.fulfill({ body, contentType: 'application/json' })
    } else {
      await route.fulfill({ status: 404 })
    }
  })
  const ok = async (cmd: string, args = {}) => {
    const reply = await mockBridge.command(cmd, args)
    expect(reply.ok, reply.error).toBe(true)
    return reply.result
  }
  // ComfyUI fills its library just after the page opens. A save in that moment can't be told
  // from the entries that arrive with it, and the panel says so instead of guessing.
  let seen = -1
  await expect.poll(async () => {
    const { blueprints } = await ok('graph_list_subgraphs', { limit: 1000 })
    const settled = blueprints.length > 0 && blueprints.length === seen
    seen = blueprints.length
    return settled
  }, { intervals: [700] }).toBe(true)
  const node = await ok('graph_add_node', { class_type: 'EmptyLatentImage' })
  const { subgraph } = await ok('graph_create_subgraph', { node_ids: [Number(node.added.id)] })
  const args = { name, node_id: Number(subgraph.node_id) }
  const { saved } = await ok('graph_save_subgraph', args)
  expect(saved.type).toBeTruthy()
  const { blueprints } = await ok('graph_list_subgraphs', { filter: name })
  expect(blueprints).toEqual([expect.objectContaining({ type: saved.type, is_global: false })])
  const again = await mockBridge.command('graph_save_subgraph', args)
  expect(again.ok).toBe(false)
  expect(again.error).toMatch(/already exists/)
  expect(writes).toBe(1)

  await ok('workflow_new')
  const destination = await mockBridge.activeWorkflowUuid()
  expect(destination).toBeTruthy()
  expect(destination).not.toBe(source)
  const { added } = await ok('graph_add_subgraph', { name: saved.type })
  const { workflow } = await ok('graph_serialize')
  expect(workflow.nodes).toHaveLength(1)
  expect(String(workflow.nodes[0].id)).toBe(String(added.id))
  expect(workflow.definitions.subgraphs).toEqual([expect.objectContaining({
    id: workflow.nodes[0].type,
    nodes: [expect.objectContaining({ type: 'EmptyLatentImage' })]
  })])
  expect(await mockBridge.activeWorkflowUuid()).toBe(destination)
})
