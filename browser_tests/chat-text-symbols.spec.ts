import { test, expect } from './fixtures/panelTest'
import { routeWorktreeSource } from './fixtures/worktreeSource'

test('text symbols change only chat rendering, including existing and new messages', async ({
  context, page, panel, mockBridge
}) => {
  await routeWorktreeSource(context)
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()

  const setPreference = (value: boolean) => page.evaluate(async enabled => {
    const w = window as any
    const app = w.comfyAPI?.app?.app ?? w.app
    await app.ui.settings.setSettingValue('comfyui-mcp.textSymbols', enabled)
  }, value)

  const symbols = '画像 完成 ★✅◐⛔▸'
  const received = mockBridge.waitForUserMessage()
  await panel.sendMessage('Input ' + symbols)
  await received
  mockBridge.say('Output ' + symbols)
  const reply = panel.agentBubbles.filter({ hasText: 'Output ' + symbols })
  const prompt = panel.userBubbles.filter({ hasText: 'Input ' + symbols })
  await expect(reply).toBeVisible()
  await expect(prompt).toBeVisible()
  const original = await reply.elementHandle()
  const originalText = await reply.textContent()

  await expect(reply).toHaveCSS('font-variant-emoji', 'normal')
  await setPreference(true)
  await expect(reply).toHaveCSS('font-variant-emoji', 'text')
  await expect(prompt).toHaveCSS('font-variant-emoji', 'text')
  await expect(panel.composerInput).toHaveCSS('font-variant-emoji', 'normal')
  expect(await original.evaluate(el => el.isConnected)).toBe(true)
  expect(await original.textContent()).toBe(originalText)

  mockBridge.say('Later ' + symbols)
  const later = panel.agentBubbles.filter({ hasText: 'Later ' + symbols })
  await expect(later).toHaveCSS('font-variant-emoji', 'text')
  await setPreference(false)
  await expect(later).toHaveCSS('font-variant-emoji', 'normal')
  await expect(reply).toHaveCSS('font-variant-emoji', 'normal')
  expect(await original.evaluate(el => el.isConnected)).toBe(true)
  expect(await original.textContent()).toBe(originalText)
})
