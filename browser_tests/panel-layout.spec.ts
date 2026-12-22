import { readFileSync } from 'node:fs'
import { test, expect } from './fixtures/panelTest'
import { claimFreshCanvas, settleCanvas } from './fixtures/canvasIdentity'
import { routeWorktreeSource } from './fixtures/worktreeSource'
import type { Locator } from '@playwright/test'

test.beforeEach(async ({ context }) => {
  await routeWorktreeSource(context)
})

async function expectInsidePanel(root: Locator, surface: Locator) {
  await expect(surface).toBeVisible()
  const box = await root.boundingBox()
  const rect = await surface.boundingBox()
  expect(rect!.x).toBeGreaterThanOrEqual(box!.x - 1)
  expect(rect!.x + rect!.width).toBeLessThanOrEqual(box!.x + box!.width + 1)
  expect(rect!.y).toBeGreaterThanOrEqual(box!.y - 1)
  expect(rect!.y + rect!.height).toBeLessThanOrEqual(box!.y + box!.height + 1)
}

test('the model picker filters the live catalog and sends keyboard selections to MCP', async ({
  panel, mockBridge
}) => {
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  const options: Record<string, unknown>[] = []
  mockBridge.onFrame(frame => {
    if (frame.type === 'set_options') options.push(frame)
  })
  const picker = panel.root.locator('.cmcp-chip')
  const search = panel.root.locator('.cmcp-modelsearch-input')
  await picker.click()
  await expect(search).toBeFocused()
  await search.fill('unknown-model')
  await expect(panel.root.locator('.cmcp-modelempty')).toBeVisible()
  await search.fill('opus')
  await expect(panel.root.locator('.cmcp-modelresults .cmcp-modelrow .lbl')).toHaveText('Mock Opus')
  await search.press('Enter')
  await expect(picker).toContainText('Mock Opus')
  await expect.poll(() => options.at(-1)?.model).toBe('claude-mock-opus')
  await picker.click()
  await panel.root.locator('.cmcp-model-nav [data-view="effort"]').click()
  const high = panel.root.locator('.cmcp-model-option').filter({ hasText: 'High' })
  await high.press('Enter')
  await expect.poll(() => options.at(-1)?.effort).toBe('high')
  await expect(picker).toContainText('High')
  await picker.click()
  await expect(panel.root.locator('.cmcp-modelrecents')).toContainText('Mock Opus')
  await search.press('Escape')
  await expect(picker).toBeFocused()
  await expect(picker).toHaveAttribute('aria-expanded', 'false')
})

test('a model refresh keeps a selected Claude version until the provider stops listing it', async ({
  panel, mockBridge
}) => {
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  const messages: Record<string, unknown>[] = []
  mockBridge.onFrame(frame => {
    if (frame.type === 'set_options') messages.push(frame)
  })
  const pin = { value: 'claude-opus-5-5', displayName: 'Opus 5.5' }
  const alias = { value: 'opus', resolvedModel: 'claude-opus-5-6', displayName: 'Opus 5.6' }
  const picker = panel.root.locator('.cmcp-chip')
  mockBridge.send({ type: 'models', backend: 'claude', models: [pin] })
  await picker.click()
  const labels = panel.root.locator('.cmcp-modelresults .cmcp-modelrow .lbl')
  await labels.filter({ hasText: pin.displayName }).click()
  await expect.poll(() => messages.at(-1)?.model).toBe(pin.value)

  messages.length = 0
  mockBridge.send({ type: 'models', backend: 'claude', models: [alias, pin], current: alias.value })
  await expect.poll(() => messages.at(-1)?.model).toBe(pin.value)
  await expect(picker).toContainText(pin.displayName)
  await picker.click()
  await expect(labels.filter({ hasText: alias.displayName })).toBeVisible()
  await panel.root.locator('.cmcp-modelsearch-input').press('Escape')

  mockBridge.send({ type: 'models', backend: 'claude', models: [alias], current: alias.value })
  await expect.poll(() => messages.at(-1)?.model).toBeNull()
  await expect(picker).toContainText('Auto')
})

test('a workflow snapshot opens without changing the graph, and command details stay readable', async ({
  panel, page, mockBridge
}) => {
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  await claimFreshCanvas(page, mockBridge)
  const nodeId = await page.evaluate(() => {
    const w = window as any
    const app = w.comfyAPI?.app?.app || w.app
    const latent = w.LiteGraph.createNode('EmptyLatentImage')
    const sampler = w.LiteGraph.createNode('KSampler')
    app.graph.add(latent)
    app.graph.add(sampler)
    sampler.pos = [400, 0]
    latent.connect(0, sampler, sampler.findInputSlot('latent_image'))
    return latent.id
  })
  await settleCanvas(page)
  const message = mockBridge.waitForUserMessage()
  await panel.sendMessage('Set the latent width to 832')
  await message
  const change = await mockBridge.command('graph_set_widget', { node_id: nodeId, widget: 'width', value: 832 })
  expect(change.ok, change.error).toBe(true)
  const card = panel.root.locator('details.cmcp-activity').filter({ hasText: '832' }).last()
  await expect(card.locator('.cmcp-card-detail')).toBeHidden()
  await card.locator('summary').press('Enter')
  await expect(card.locator('.cmcp-card-detail')).toBeVisible()
  const invalid = await mockBridge.command('graph_set_widget', { node_id: nodeId, widget: 'absent', value: 0 })
  expect(invalid.ok).toBe(false)
  await expect(panel.root.locator('.cmcp-activity.error .cmcp-card-detail').last()).toBeVisible()
  mockBridge.turnDone()

  const graphState = () => page.evaluate(() => {
    const w = window as any
    const { nodes, links } = (w.comfyAPI?.app?.app || w.app).graph.serialize()
    return { nodes, links }
  })
  const before = await graphState()
  const snapshot = panel.userBubbles.last().locator('details.cmcp-workflow-version')
  await expect(snapshot).toContainText('2 nodes')
  await expect(snapshot.locator('svg')).toHaveCount(0)
  await snapshot.locator('summary').click()
  await expect(snapshot.locator('svg')).toBeVisible()
  await expect(snapshot.locator('svg g')).toHaveCount(2)
  await expect(snapshot.locator('svg path')).toHaveCount(1)
  await snapshot.locator('summary').click()
  await expect(snapshot.locator('svg')).toBeHidden()
  expect(await graphState()).toEqual(before)
})

test('Escape closes an open menu without interrupting the turn, and Stop sends one interrupt', async ({
  panel, mockBridge, page
}) => {
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  let interrupts = 0
  mockBridge.onFrame(frame => {
    if (frame.type === 'interrupt') interrupts++
  })
  const stop = panel.root.locator('.cmcp-stop')
  await expect(stop).toBeHidden()
  const next = mockBridge.waitForUserMessage()
  await panel.sendMessage('Inspect the current workflow')
  await next
  mockBridge.startTurn()
  await expect(stop).toBeVisible()
  const picker = panel.root.locator('.cmcp-chip')
  await picker.click()
  await expect(picker).toHaveAttribute('aria-expanded', 'true')
  await page.keyboard.press('Escape')
  await expect(picker).toHaveAttribute('aria-expanded', 'false')
  await expect(stop).toBeEnabled()
  expect(interrupts).toBe(0)
  await stop.click()
  await expect(stop).toBeHidden()
  await expect.poll(() => interrupts).toBe(1)
  await expect(panel.composerInput).toBeEditable()
})

test('image results show dimensions, support keyboard zoom, and restore focus after dismissal', async ({
  panel, mockBridge, page
}) => {
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  const dataUrl = `data:image/png;base64,${readFileSync('assets/icon.png').toString('base64')}`
  const result = await mockBridge.command('show_media', {
    items: [{ kind: 'image', dataUrl, filename: 'icon.png' }]
  })
  expect(result.ok, result.error).toBe(true)
  const card = panel.root.locator('.cmcp-imgcard').last()
  const image = card.locator('img')
  const lightbox = page.locator('.cmcp-lightbox')
  await expect(card.locator('.cmcp-media-caption')).toContainText('400 × 400')
  await image.press('Enter')
  await expect(lightbox).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(lightbox).toBeHidden()
  await expect(image).toBeFocused()
  await card.locator('.cmcp-media-collapse').press('Enter')
  await expect(image).toBeHidden()
  await card.locator('.cmcp-media-stub').click()
  await expect(image).toBeVisible()
})

test('a mounted panel and open model picker follow changes to the host palette', async ({
  panel, mockBridge
}) => {
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  await panel.root.locator('.cmcp-chip').click()
  const picker = panel.root.locator('.cmcp-model-pop')
  const search = panel.root.locator('.cmcp-modelsearch-input')
  for (const [bg, fg] of [['rgb(20, 20, 20)', 'rgb(248, 248, 248)'], ['rgb(255, 255, 255)', 'rgb(24, 24, 24)']]) {
    // Set ComfyUI's inherited palette variables without changing user settings.
    await panel.root.evaluate((root, [background, foreground]) => {
      root.parentElement!.style.setProperty('--comfy-menu-bg', background)
      root.parentElement!.style.setProperty('--fg-color', foreground)
    }, [bg, fg])
    await expect(panel.root).toHaveCSS('background-color', bg)
    await expect(search).toHaveCSS('color', fg)
    await expect(search).toBeFocused()
    await expectInsidePanel(panel.root, picker)
  }
})

test.describe('resizable dock', () => {
  test.use({ panelFlags: ['comfyui-mcp.featureFlag.apps', 'comfyui-mcp.featureFlag.training',
    'comfyui-mcp.featureFlag.runpod', 'comfyui-mcp.mobileAppBeta'] })

  test('short, narrow docks keep the composer, settings and searchable history accessible', async ({
    panel, page, mockBridge
  }) => {
    await panel.goto()
    await panel.setBridgeUrl(mockBridge.url)
    await panel.openSidebar()
    await panel.connect()
    const message = mockBridge.waitForUserMessage()
    await panel.sendMessage('Review portrait settings')
    await message
    mockBridge.replyStreamed('No graph changes.')
    await expect(panel.agentBubbles.last()).toContainText('No graph changes.')
    // Resize the ComfyUI mount, not the browser viewport. The panel may be
    // narrow even on a wide desktop and cannot rely on viewport breakpoints.
    await panel.root.evaluate(root => {
      Object.assign(root.parentElement!.style, { width: '268px', height: '456px' })
    })
    await expect(panel.root).toHaveCSS('width', '268px')
    for (const control of [panel.statusPill, panel.composerInput, panel.sendButton]) {
      await expectInsidePanel(panel.root, control)
    }
    await panel.openConnectionSettings()
    const advanced = panel.connectionPopover.locator('button[aria-controls$="-advanced"]')
    await advanced.click()
    await expect(advanced).toHaveAttribute('aria-expanded', 'true')
    await expect(panel.bridgeUrlInput).toBeVisible()
    await expectInsidePanel(panel.root, panel.connectionPopover)
    await page.keyboard.press('Escape')
    await expect(panel.statusPill).toBeFocused()

    const history = panel.root.getByRole('button', { name: 'Chat history', exact: true })
    await history.click()
    const search = panel.root.getByTestId('history-search')
    await expect(search).toBeFocused()
    await search.fill('missing-conversation')
    await expect(panel.root.locator('.cmcp-hist-row')).toHaveCount(0)
    await search.fill('portrait')
    await expectInsidePanel(panel.root, panel.root.locator('.cmcp-history-pop'))
    await panel.root.getByRole('button', { name: 'Pin chat', exact: true }).click()
    await expect(panel.root.getByRole('button', { name: 'Unpin chat' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(history).toBeFocused()
    await expect(panel.root.locator('.cmcp-history-pop')).toBeHidden()
  })
})
