import { test, expect } from './fixtures/panelTest'
import { claimFreshCanvas } from './fixtures/canvasIdentity'
import { routeWorktreeSource } from './fixtures/worktreeSource'

test('#1654 an audio reference survives the first queue after each connection change', async ({
  page, panel, context, mockBridge,
}) => {
  await routeWorktreeSource(context)
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  await claimFreshCanvas(page, mockBridge)

  const available = await page.evaluate(() =>
    !!(window as any).LiteGraph.registered_node_types.MiniMaxH3ReferenceToVideo
  )
  test.skip(!available, 'This ComfyUI build predates the core MiniMax H3 reference node')

  // Exercise ComfyUI's own dynamic inputs and serializer. Capture the final
  // request without requiring a video, a checkpoint or any model execution.
  const posted: Record<string, { inputs: Record<string, unknown> }>[] = []
  await page.route(/\/prompt(?:\?.*)?$/, async route => {
    if (route.request().method() !== 'POST') return route.continue()
    posted.push(route.request().postDataJSON().prompt)
    await route.fulfill({ json: { prompt_id: 'h3-' + posted.length, number: posted.length, node_errors: {} } })
  })
  const command = async (cmd: string, args: Record<string, unknown>) => {
    const reply = await mockBridge.command(cmd, args, 30_000)
    expect(reply.ok, reply.error).toBe(true)
    return reply.result
  }
  const add = async (class_type: string) => (await command('graph_add_node', { class_type })).added.id
  const load = await add('LoadVideo')
  const parts = await add('GetVideoComponents')
  const h3 = await add('MiniMaxH3ReferenceToVideo')
  // A default dynamic format on another node used to break the same queue.
  const save = await add('SaveVideo')
  const video = 'ref_videos.ref_video_0'
  const audio = 'ref_video_audios.ref_video_audio_0'
  await command('graph_connect', { from_node_id: load, from_output: 0, to_node_id: parts, to_input: 'video' })
  await command('graph_connect', { from_node_id: parts, from_output: 0, to_node_id: h3, to_input: video })
  for (const connected of [true, false, true]) {
    if (connected) {
      await command('graph_connect', { from_node_id: parts, from_output: 1, to_node_id: h3, to_input: audio })
    } else {
      await command('graph_disconnect', { node_id: h3, input: audio })
    }
    const before = posted.length
    await command('graph_run', {})
    expect(posted).toHaveLength(before + 1)
    const prompt = posted[before]
    expect(prompt[h3].inputs[video]).toEqual([String(parts), 0])
    expect(prompt[h3].inputs[audio]).toEqual(connected ? [String(parts), 1] : undefined)
    // Some releases declare another hidden top-level codec for compatibility.
    expect(prompt[save].inputs['format.codec']).toBe('auto')
  }
})
