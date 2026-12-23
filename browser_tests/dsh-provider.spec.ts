import { test, expect } from './fixtures/panelTest'
import { MockBridge } from './fixtures/MockBridge'
import { routeWorktreeSource } from './fixtures/worktreeSource'

test('DSH groups only intermediate messages and keeps usage with its session', async ({
  page, context, panel
}) => {
  await routeWorktreeSource(context)
  await page.addInitScript(() => {
    localStorage.setItem('comfyui-mcp.panel.backend', 'dsh')
    localStorage.setItem('comfyui-mcp.panel.autoConnect', '0')
  })
  const model = '["fixture","example"]'
  const bridge = new MockBridge({
    backend: 'dsh',
    models: [{ value: model, displayName: 'Fixture · Example' }]
  })
  await bridge.start()
  try {
    await panel.goto()
    await panel.openSidebar()
    await panel.setBridgeUrl(bridge.url)
    await panel.connect()
    await expect(panel.statusText).toContainText('connected')
    const received = bridge.waitForUserMessage()
    await panel.sendMessage('Inspect this workflow')
    const { mid } = await received
    if (mid) bridge.markSeen(mid)
    bridge.startTurn()
    bridge.send({ type: 'session', session_id: 'session-a' })
    const stream = (id: string, phase: string, delta = '') =>
      bridge.send({ type: 'stream', id, phase, delta })
    const status = (session_id: string, used: number) =>
      bridge.send({ type: 'agent_status', session_id, used, context_window: 100000, context_pct: used / 100000, model })
    stream('dsh-thinking', 'think', 'Inspect the canvas')
    stream('dsh-thinking', 'think_end')
    stream('dsh-check', 'text', 'Checking inputs.')
    stream('dsh-check', 'end')
    bridge.say('Checking inputs.', { id: 'dsh-check', streamed: true })
    stream('dsh-check', 'process')
    status('session-a', 12000)
    status('stale-session', 97000)
    stream('dsh-answer', 'text', 'The input is linked.')
    stream('dsh-answer', 'end')
    bridge.say('The input is linked.', { id: 'dsh-answer', streamed: true })
    bridge.turnDone()

    const details = panel.root.locator('.cmcp-execution-process')
    await expect(details).toHaveCount(1)
    await expect(details).toContainText('Checking inputs.')
    await expect(details).not.toHaveAttribute('open')
    await expect(panel.agentBubbles.filter({ hasText: 'The input is linked.' })).toHaveCount(1)
    await expect(details).not.toContainText('The input is linked.')
    await expect(panel.root.locator('.streaming-cursor')).toHaveCount(0)
    await expect(panel.root.locator('.cmcp-ctx').first()).toHaveText('12K/100K')
    expect(bridge.receivedCount).toBe(1)
  } finally {
    await bridge.close()
  }
})
