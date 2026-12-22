import { test, expect } from './fixtures/panelTest'
import { claimFreshCanvas } from './fixtures/canvasIdentity'
import { routeWorktreeSource } from './fixtures/worktreeSource'

test('#2179 late progress cannot revive a cancelled job or replace its successor', async ({
  panel, page, mockBridge, context
}) => {
  await routeWorktreeSource(context)
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()

  const workflow_uuid = await claimFreshCanvas(page, mockBridge)
  const add = await mockBridge.command('graph_add_node', { workflow_uuid, class_type: 'EmptyImage' })
  expect(add.ok, add.error).toBe(true)
  const node = String(add.result.added.id)
  const progress = (prompt_id: string, value: number, start = false) =>
    page.evaluate(({ prompt_id, node, value, start }) => {
      // ComfyUI dispatches websocket messages by this API on both frontend
      // generations. Let its own execution store render the bar and title.
      const api = (window as any).comfyAPI.api.api
      if (start) api.dispatchCustomEvent('execution_start', { prompt_id, timestamp: Date.now() })
      const state = {
        prompt_id, node_id: node, display_node_id: node, real_node_id: node, state: 'running', value, max: 100
      }
      api.dispatchCustomEvent('progress_state', { prompt_id, nodes: { [node]: state } })
      api.dispatchCustomEvent('progress', { prompt_id, node, value, max: 100 })
    }, { prompt_id, node, value, start })
  const status = () => page.evaluate(() => ({
    title: document.title,
    values: document.body.innerText.split('\n').filter(line => /^(15|28|36|64)%$/.test(line))
  }))
  const painted = () => page.evaluate(() => new Promise<void>(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  }))
  await progress('cancelled', 28, true)
  await expect.poll(async () => (await status()).values).toContain('28%')
  await page.evaluate(node_id => {
    const api = (window as any).comfyAPI.api.api
    api.dispatchCustomEvent('execution_interrupted', {
      prompt_id: 'cancelled', node_id, node_type: 'EmptyImage', timestamp: Date.now(), executed: []
    })
    api.dispatchCustomEvent('executing', null)
  }, node)
  await expect.poll(async () => (await status()).values).not.toContain('28%')
  const idle = await page.title()
  await progress('cancelled', 36)
  await painted()
  expect((await status()).values).not.toContain('36%')
  expect(await page.title()).toBe(idle)

  await progress('next', 15, true)
  await expect.poll(async () => (await status()).values).toContain('15%')
  await progress('cancelled', 64)
  await painted()
  const active = await status()
  expect(active.values).toContain('15%')
  expect(active.values).not.toContain('64%')
  await page.evaluate(() => {
    const api = (window as any).comfyAPI.api.api
    api.dispatchCustomEvent('execution_success', { prompt_id: 'next', timestamp: Date.now() })
    api.dispatchCustomEvent('executing', null)
  })
  await expect.poll(async () => (await status()).values).not.toContain('15%')
})
