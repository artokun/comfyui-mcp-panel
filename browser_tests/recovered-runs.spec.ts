import { test, expect } from './fixtures/panelTest'
import { routeWorktreeSource } from './fixtures/worktreeSource'

test('#2272 a reconnect sends stale outcomes together and preserves the urgent live error path', async ({
  panel, page, mockBridge, context
}) => {
  await routeWorktreeSource(context)
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()

  const frames: Record<string, unknown>[] = []
  const count = 12
  let reads = 0
  let beforeLastRead = 0
  const outcomes = ['success', 'error', 'interrupted'] as const
  const eventNames = { success: 'execution_success', error: 'execution_error', interrupted: 'execution_interrupted' }
  const finished = Date.now() - 5 * 3600 * 1000
  await page.route(/\/history\/prior-\d+(?:\?.*)?$/, async route => {
    const id = new URL(route.request().url()).pathname.split('/').pop()!
    const index = Number(id.slice('prior-'.length))
    const outcome = outcomes[index % outcomes.length]
    if (index === 1) await new Promise(resolve => setTimeout(resolve, 300))
    reads++
    beforeLastRead = frames.length
    await route.fulfill({ json: { [id]: {
      status: {
        completed: outcome === 'success',
        status_str: outcome === 'success' ? 'success' : 'error',
        messages: [[eventNames[outcome], { timestamp: finished + index }]]
      },
      outputs: { '1': { images: [{ filename: 'expired.png', type: 'output' }] } }
    } } })
  })
  mockBridge.onFrame(frame => {
    if (frame.type === 'agent_event') frames.push(frame)
  })
  // Missing all terminal events leaves the tracked prompts pending.
  await page.evaluate(count => {
    const api = (window as any).comfyAPI.api.api
    for (let i = 0; i < count; i++) {
      api.dispatchCustomEvent('execution_start', { prompt_id: 'prior-' + i, timestamp: Date.now() })
    }
  }, count)
  mockBridge.disconnectClients()
  await expect.poll(() => frames.length, { timeout: 25_000 }).toBe(count)
  expect(reads).toBe(count)
  expect(beforeLastRead).toBe(0)
  for (const [i, frame] of frames.entries()) {
    expect(frame).toMatchObject({
      prompt_id: 'prior-' + i, kind: 'executed', reconciled: true,
      recoveryOutcome: outcomes[i % 3], finishedAt: new Date(finished + i).toISOString()
    })
    expect(frame.images).toBeUndefined()
  }
  await page.evaluate(() => {
    const api = (window as any).comfyAPI.api.api
    const prompt_id = 'live'
    api.dispatchCustomEvent('execution_start', { prompt_id, timestamp: Date.now() })
    api.dispatchCustomEvent('execution_error', {
      prompt_id, timestamp: Date.now(), node_id: '1', node_type: 'EmptyImage', executed: [],
      exception_message: 'Live failure', exception_type: 'RuntimeError', traceback: [],
      current_inputs: {}, current_outputs: []
    })
  })
  await expect.poll(() => frames.length).toBe(count + 1)
  expect(frames.at(-1)).toMatchObject({ kind: 'run_error', error: expect.stringContaining('Live failure') })
})
