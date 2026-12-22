import { test, expect } from './fixtures/panelTest'
import { claimFreshCanvas } from './fixtures/canvasIdentity'
import { routeWorktreeSource } from './fixtures/worktreeSource'

test('a busy full run preserves the requested values and ignores a manual post of the same graph', async ({
  page, panel, context, mockBridge
}) => {
  await routeWorktreeSource(context)
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  const uuid = await claimFreshCanvas(page, mockBridge)
  const command = async (name: string, params = {}) => {
    const r = await mockBridge.command(name, { ...params, workflow_uuid: uuid }, 25000)
    expect(r.ok, r.error).toBeTruthy()
    return r.result
  }
  const src = (await command('graph_add_node', { class_type: 'EmptyImage' })).added.id
  const dst = (await command('graph_add_node', { class_type: 'PreviewImage' })).added.id
  await command('graph_connect', { from_node_id: src, from_output: 0, to_node_id: dst, to_input: 'images' })
  await command('graph_set_widget', { node_id: src, widget: 'width', value: 112 })

  // Exercise ComfyUI's actual processor. No requests leave the page.
  await page.evaluate(async () => {
    const w = window as any
    const api = w.comfyAPI.api.api
    const real = api.fetchApi.bind(api)
    const posts: any[] = []
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    api.fetchApi = async (route: string, options: any) => {
      if (route !== '/prompt' || options?.method !== 'POST') return real(route, options)
      const n = posts.push(JSON.parse(options.body))
      if (n === 1) await held
      return new Response(JSON.stringify({ prompt_id: 'post-' + n, number: n, node_errors: {} }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      })
    }
    w.__fullQueue = { posts, release, first: w.app.queuePrompt(0, 1) }
  })
  await page.waitForFunction(() => (window as any).__fullQueue.posts.length === 1)
  const pending = command('graph_run')
  await page.waitForFunction(() => {
    const app = (window as any).app
    return (app.queueSubmission ?? app).queueItems.length === 1
  }, null, { timeout: 5000 })
  await page.evaluate(async id => {
    const w = window as any
    const { posts, release } = w.__fullQueue
    const node = w.app.rootGraph.getNodeById(id)
    await w.comfyAPI.api.api.fetchApi('/prompt', { method: 'POST', body: JSON.stringify(posts[0]) })
    node.widgets.find((widget: any) => widget.name === 'width').value = 320
    release()
  }, src)
  const receipt = await pending
  expect(receipt.queued).toBe(true)
  expect(receipt.prompt_id).toBe('post-3')
  const values = await page.evaluate(async id => {
    const w = window as any
    const { posts, first } = w.__fullQueue
    await first
    return {
      widths: posts.map((body: any) => body.prompt[id].inputs.width),
      marked: posts.map((body: any) => !!body.extra_data?.cmcp_dispatch_id),
      priorities: posts.map((body: any) => body.number ?? 0),
      live: w.app.rootGraph.getNodeById(id).widgets.find((widget: any) => widget.name === 'width').value
    }
  }, src)
  expect(values).toEqual({
    widths: [112, 112, 112],
    marked: [false, false, true],
    priorities: [0, 0, 0],
    live: 320
  })
})
