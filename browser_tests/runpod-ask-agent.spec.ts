import { fakeDesktop, seen } from './fixtures/fakeDesktop'
import { test, expect } from './fixtures/panelTest'
import { routeWorktreeSource } from './fixtures/worktreeSource'

test.use({ panelFlags: ['comfyui-mcp.featureFlag.runpod'] })

test.beforeEach(async ({ context }) => {
  await routeWorktreeSource(context)
})

test('Start and Deploy send one message each, as the person, and never act by themselves', async ({ page, panel, mockBridge }) => {
  const calls: any[] = []
  let sent = 0
  mockBridge.onFrame((frame: any) => {
    if (frame.type === 'user_message') sent++
    if (frame.type !== 'call_tool') return
    calls.push(frame.args)
    const text = frame.args?.action === 'list' ? '**My Pod** `abc123` — EXITED · RTX 4090' : 'ok'
    mockBridge.send({ type: 'tool_result', cid: frame.cid, ok: true, result: [{ type: 'text', text }] })
  })
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  await panel.composerInput.fill('my half-written message')
  await panel.root.getByRole('button', { name: 'Cloud' }).click()
  await expect(page.locator('.cmcp-rp-podselect')).toHaveValue('abc123')
  const log = page.locator('.cmcp-rp-log')

  for (const [name, text] of [
    ['Start', 'Start my RunPod pod abc123. Tell me the card and the price per hour, and ask me before you start it.'],
    ['Deploy new pod', 'Create a new RunPod pod for me. Tell me the card and the price per hour, and ask me before you create it.']
  ]) {
    const button = page.getByRole('button', { name, exact: true })
    const received = mockBridge.waitForUserMessage()
    await button.click()
    const message = await received
    expect(message.text).toBe(text)
    await expect(panel.userBubble(text)).toHaveCount(1)
    await expect(log).toContainText('Answer its question in the chat')
    // The agent works on it; the other button must not queue a second request.
    mockBridge.markSeen(message.mid!)
    mockBridge.startTurn()
    await expect(page.getByRole('button', { name: 'Deploy new pod', exact: true })).toBeEnabled({ timeout: 8000 })
    const before = sent
    await page.getByRole('button', { name: 'Deploy new pod', exact: true }).click()
    await expect(log).toContainText('The agent is busy')
    expect(sent).toBe(before)
    mockBridge.turnDone()
    await page.waitForTimeout(500)
  }
  await expect(panel.composerInput).toHaveValue('my half-written message')
  expect(calls.filter((args) => args?.action !== 'list')).toEqual([])
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT })
})

test('without a RunPod key, a pod left running can still be stopped on RunPod itself', async ({ page, panel, mockBridge }) => {
  await page.addInitScript(() => localStorage.setItem('comfyui-mcp.runpod.leftPods', JSON.stringify(['abc123'])))
  mockBridge.onFrame((frame: any) => {
    if (frame.type === 'call_tool') mockBridge.send({ type: 'tool_result', cid: frame.cid, ok: false, result: [{ type: 'text', text: 'No RunPod API key' }] })
  })
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  await panel.root.getByRole('button', { name: 'Cloud' }).click()
  const link = page.getByRole('link', { name: 'Stop it on RunPod' })
  await expect(link).toBeVisible()
  await expect(link).toHaveAttribute('href', 'https://console.runpod.io/pods')
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT })
})

test('without an agent, "Start it on RunPod yourself" opens RunPod', async ({ page, panel }) => {
  await fakeDesktop(page)
  await page.routeWebSocket(/^wss?:\/\/127\.0\.0\.1:(9199|9180)\b/, (ws) => ws.close())
  await panel.goto()
  await panel.openSidebar()
  await panel.root.getByRole('button', { name: 'Cloud' }).click()
  await page.getByRole('button', { name: 'Start it on RunPod yourself' }).click()
  expect((await seen(page)).opened).toEqual(['https://console.runpod.io/deploy?template=bnqtkvcer3&ref=dkx71w9b'])
})
