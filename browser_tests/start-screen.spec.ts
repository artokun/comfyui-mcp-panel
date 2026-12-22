import { test, expect } from './fixtures/panelTest'
import { MockBridge } from './fixtures/MockBridge'
import { routeWorktreeSource } from './fixtures/worktreeSource'
import { turnOnCalliope } from './fixtures/calliope'

test.beforeEach(async ({ context }) => {
  await routeWorktreeSource(context)
  // A Calliope running on this machine would open over the canvas instead of in the drawer.
  await context.route(/^http:\/\/127\.0\.0\.1:(8247|5173)\//, (route) => route.abort())
})

test('the start screen stays through connecting and goes with the first message', async ({ panel, page }) => {
  const bridge = new MockBridge({
    greeting: '🟢 comfyui-mcp agent ready — **opus** on your Claude subscription. Ask away.'
  })
  await bridge.start()
  try {
    await panel.goto()
    await panel.setBridgeUrl(bridge.url)
    await panel.openSidebar()
    await panel.connect()
    const start = panel.root.locator('.cmcp-empty')
    await expect(panel.agentBubbles).toHaveCount(1)
    await expect(panel.agentBubbles.last()).toBeHidden()
    await expect(start).toBeVisible()

    // A restored chat that holds only the greeting is still an empty chat.
    await page.reload()
    await panel.openSidebar()
    await expect(panel.agentBubbles.first()).toBeAttached()
    await expect(start).toBeVisible()
    await expect(panel.agentBubbles.first()).toBeHidden()
    if ((await panel.root.getAttribute('data-connection')) !== 'connected') await panel.connect()

    const suggestion = start.locator('.cmcp-example').first()
    const text = await suggestion.textContent()
    await suggestion.click()
    await expect(panel.composerInput).toHaveValue(text!)

    const message = bridge.waitForUserMessage()
    await panel.sendMessage(text!)
    await message
    await expect(start).toHaveCount(0)
  } finally {
    await bridge.close()
  }
})

test('tools sit beside the chat when there is room, and open a drawer that leaves the canvas visible', async ({
  panel, page, mockBridge
}) => {
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  const resize = (width: string) => panel.root.evaluate((root, w) => {
    root.parentElement!.style.width = w
  }, width)
  const tools = panel.root.locator('.cmcp-toolbar')
  await expect(tools.locator('.cmcp-toolbtn:visible')).toHaveCount(5)

  await resize('300px')
  await expect(panel.root).not.toHaveClass(/cmcp-railed/)
  await resize('400px')
  await expect(panel.root).toHaveClass(/cmcp-railed/)
  const rail = (await tools.boundingBox())!
  const chat = (await panel.composerInput.boundingBox())!
  expect(rail.x).toBeGreaterThanOrEqual(chat.x + chat.width)

  await turnOnCalliope(page)
  const drawer = page.locator('.cmcp-sidepanel')
  for (const name of ['Media', 'CivitAI', 'Apps', 'Training', 'Cloud', 'Calliope']) {
    await tools.getByText(name, { exact: true }).click()
    await expect(drawer.locator('.cmcp-sp-title')).toHaveText(name)
    await expect.poll(async () => Math.round((await drawer.boundingBox())!.width)).toBe(380)
    if (name === 'Media') {
      // A select is as wide as its longest option, and folder names can be long.
      await drawer.locator('.cmcp-md-sel').last().evaluate(el =>
        (el as HTMLSelectElement).append(new Option('renders/2026/characters/portraits/final-selects-for-review')))
    }
    for (const part of ['.cmcp-cv-subnav', '.cmcp-cv-body']) {
      const overflow = await drawer.locator(part).evaluate(el => el.scrollWidth - el.clientWidth)
      expect(overflow, `${name} ${part} fits its drawer`).toBeLessThanOrEqual(1)
    }
  }
  await drawer.locator('.cmcp-sp-wide').click()
  await expect.poll(async () => (await drawer.boundingBox())!.width).toBeGreaterThan(500)
})
