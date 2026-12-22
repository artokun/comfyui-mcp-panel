import { test, expect } from './fixtures/panelTest'
import { claimFreshCanvas } from './fixtures/canvasIdentity'
import { routeWorktreeSource } from './fixtures/worktreeSource'

test('#517 retry after read traffic preserves a single node in a native subgraph', async ({
  page, context, panel, mockBridge
}) => {
  test.setTimeout(60000)
  await routeWorktreeSource(context)
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  await claimFreshCanvas(page, mockBridge)

  const seed = await mockBridge.command('graph_add_node', { class_type: 'EmptyLatentImage' })
  expect(seed.ok, seed.error).toBe(true)
  const grouped = await mockBridge.command('graph_create_subgraph', { node_ids: [seed.result.added.id] })
  expect(grouped.ok, grouped.error).toBe(true)
  const entered = await mockBridge.command('graph_enter_subgraph', { node_id: grouped.result.subgraph.node_id })
  expect(entered.ok, entered.error).toBe(true)
  const count = () => page.evaluate(() => {
    const w = window as any
    const app = w.comfyAPI?.app?.app || w.app
    return app.canvas.graph._nodes.filter((n: any) => n.type === 'LoraLoaderModelOnly').length
  })
  const inspect = async () => {
    for (let i = 0; i < 205; i++) {
      const read = await mockBridge.command('graph_outline')
      expect(read.ok, read.error).toBe(true)
    }
  }
  const add = { class_type: 'LoraLoaderModelOnly' }
  const first = await mockBridge.command('graph_add_node', add)
  expect(first.ok, first.error).toBe(true)
  expect(await count()).toBe(1)
  await inspect()
  const retry = await mockBridge.command('graph_add_node', { ...add, retry_of: first.rid })
  expect(retry.ok, retry.error).toBe(true)
  expect(await count()).toBe(1)
  expect(retry.result.added.id).toBe(first.result.added.id)

  const remove = { node_id: first.result.added.id }
  const gone = await mockBridge.command('graph_remove_node', remove)
  expect(gone.ok, gone.error).toBe(true)
  await inspect()
  const confirmed = await mockBridge.command('graph_remove_node', { ...remove, retry_of: gone.rid })
  expect(confirmed.ok, confirmed.error).toBe(true)
  expect(confirmed.result.removed).toEqual(gone.result.removed)
  expect(await count()).toBe(0)

  const unknown = await mockBridge.command('graph_add_node', { ...add, retry_of: 'unseen' })
  expect(unknown.ok).toBe(false)
  expect(unknown.error).toMatch(/outcome.*unknown/i)
  expect(await count()).toBe(0)
  const intentional = await mockBridge.command('graph_add_node', add)
  expect(intentional.ok, intentional.error).toBe(true)
  expect(await count()).toBe(1)
})

test('#517 a missing reply can be fetched without submitting another graph command', async ({
  page, context, panel, mockBridge
}) => {
  await routeWorktreeSource(context)
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  const uuid = await claimFreshCanvas(page, mockBridge)
  const replies: unknown[] = []
  const extra: unknown[] = []
  const off = mockBridge.onFrame(frame => {
    if (frame.type === 'mutation_reply') replies.push(frame.reply)
    if (frame.rid === 'extra') extra.push(frame)
  })
  try {
    mockBridge.send({ type: 'session_epoch', epoch: 'session-1' })
    const added = await mockBridge.command('graph_add_node', { class_type: 'EmptyLatentImage' })
    expect(added.ok, added.error).toBe(true)
    const read = await mockBridge.command('graph_outline')
    const request = { type: 'request_mutation_reply', request_id: added.rid }
    mockBridge.send({ ...request, request_id: read.rid })
    mockBridge.send({ ...request, request_id: 'missing' })
    mockBridge.send({ ...request, rid: 'extra', cmd: 'graph_add_node', workflow_uuid: uuid, class_type: 'EmptyLatentImage' })
    mockBridge.send(request)
    await expect.poll(() => replies.length).toBe(1)
    expect(replies[0]).toEqual(added)
    mockBridge.send({ type: 'session_epoch', epoch: 'session-2' })
    mockBridge.send(request)
    const final = await mockBridge.command('graph_outline')
    expect(final.ok, final.error).toBe(true)
    expect(final.result.node_count).toBe(1)
    expect(replies).toHaveLength(1)
    expect(extra).toHaveLength(0)
  } finally {
    off()
  }
})
