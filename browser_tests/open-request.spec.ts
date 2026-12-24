/**
 * Tier 1: `?cmcp-open=1` opens the panel with the cursor in the message box, in a real
 * ComfyUI: with a pairing part, with another sidebar tab in use, on a first start, behind
 * one of ComfyUI's own windows, and not again on a reload.
 */
import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/panelTest'
import { routeWorktreeSource } from './fixtures/worktreeSource'

const box = (page: Page) => page.locator('.cmcp-composer-input')
const tab = (page: Page) =>
  page.evaluate(() => {
    const em = (window as any).comfyAPI?.app?.app?.extensionManager
    return em?.sidebarTab?.activeSidebarTabId ?? em?.activeSidebarTabId ?? null
  })
const dialogs = (page: Page) => page.locator('[role="dialog"]:visible, .p-dialog:visible')
/** A profile that has been used before, so ComfyUI shows no first-start window. */
const used = (page: Page) =>
  page.route('**/api/settings', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback()
    const res = await route.fetch()
    await route.fulfill({ response: res, json: { ...(await res.json()), 'Comfy.TutorialCompleted': true, 'Comfy.InstalledVersion': '1.61.21' } })
  })

test.beforeEach(async ({ page, context }) => {
  await routeWorktreeSource(context)
  // Never reach a real agent on the machine running this.
  await page.routeWebSocket(/:(919\d|9180)\b/, (ws) => ws.close())
})

test('opens the panel, focuses the message box, and does nothing else', async ({ page, panel: _ }) => {
  await used(page)
  await page.goto('/?keep=me&cmcp-open=1&text=hello')
  await expect(box(page)).toBeFocused({ timeout: 30_000 })
  await expect(box(page)).toHaveValue('')
  await expect(page.locator('.cmcp-root .cmcp-user')).toHaveCount(0)
  expect(new URL(page.url()).search).toBe('?keep=me&text=hello')
  await page.waitForTimeout(4000)
  expect(await tab(page)).toBe('comfyui-mcp.agent')
  await expect(box(page)).toBeFocused()
})

test('without the parameter nothing opens', async ({ page, panel: _ }) => {
  await used(page)
  await page.goto('/')
  await page.waitForFunction(() => (window as any).comfyAPI?.app?.app?.extensionManager)
  await page.waitForTimeout(4000)
  await expect(page.locator('.cmcp-root')).toHaveCount(0)
})

test('the pairing part is still read', async ({ page, panel: _ }) => {
  await used(page)
  const code = 'A'.repeat(43)
  await page.goto(`/?cmcp-open=1#cmcp-pair=${code}`)
  await expect(box(page)).toBeFocused({ timeout: 30_000 })
  expect(page.url()).not.toMatch(/cmcp-open|cmcp-pair/)
  expect(await page.evaluate((c) => Object.values(localStorage).some((v) => String(v).includes(c)), code)).toBe(true)
})

test('another tab that was open gives way, and a reload leaves the choice alone', async ({ page, panel: _ }) => {
  await used(page)
  await page.goto('/')
  await page.waitForFunction(() => (window as any).comfyAPI?.app?.app?.extensionManager)
  await page.locator('.node-library-tab-button, [data-testid="node-library-tab-button"]').first().click()
  await expect.poll(() => tab(page)).toBe('node-library')
  await page.goto('/?cmcp-open=1')
  await expect(box(page)).toBeFocused({ timeout: 30_000 })
  await page.locator('.node-library-tab-button, [data-testid="node-library-tab-button"]').first().click()
  await expect.poll(() => tab(page)).toBe('node-library')
  await page.waitForTimeout(1000)
  expect(await tab(page), 'the person chose this one').toBe('node-library')
  const before = await tab(page)
  await page.reload()
  await page.waitForFunction(() => (window as any).comfyAPI?.app?.app?.extensionManager)
  await page.waitForTimeout(4000)
  expect([null, before]).toContain(await tab(page))
  await expect(page.locator('.cmcp-root')).toHaveCount(0)
})

test('a ComfyUI that restores its own tab late does not win', async ({ page, panel: _ }) => {
  await used(page)
  await page.goto('/?cmcp-open=1')
  await expect(box(page)).toBeFocused({ timeout: 30_000 })
  await page.evaluate(() => {
    const em = (window as any).comfyAPI.app.app.extensionManager
    ;(em.sidebarTab ?? em).activeSidebarTabId = 'node-library'
  })
  await expect(box(page)).toBeFocused({ timeout: 10_000 })
  expect(await tab(page)).toBe('comfyui-mcp.agent')
})

test('first start: the panel opens behind ComfyUI\'s window and gets the cursor when it closes', async ({ page, panel: _ }) => {
  await page.route('**/api/settings', (route) => (route.request().method() === 'GET' ? route.fulfill({ json: {} }) : route.fallback()))
  await page.goto('/?cmcp-open=1')
  await expect(page.locator('.cmcp-root')).toBeVisible({ timeout: 30_000 })
  await page.waitForTimeout(6000)
  const windows = await dialogs(page).count()
  test.info().annotations.push({ type: 'windows on first start', description: String(windows) })
  await page.screenshot({ path: test.info().outputPath('first-start.png') })
  if (!windows) await page.evaluate(() => (window as any).comfyAPI.app.app.extensionManager.command.execute('Comfy.BrowseTemplates'))
  await expect(dialogs(page).first()).toBeVisible()
  await expect(box(page)).not.toBeFocused()
  await page.keyboard.press('Escape')
  await expect(dialogs(page)).toHaveCount(0)
  await expect(box(page)).toBeFocused({ timeout: 5000 })
})

test('the tab has its own name, and its dot does not land on another "Agent" tab', async ({ page, panel, mockBridge }) => {
  await used(page)
  await page.setViewportSize({ width: 1920, height: 1080 })
  await panel.goto()
  await page.evaluate(() =>
    (window as any).comfyAPI.app.app.extensionManager.registerSidebarTab({
      id: 'someone.else', title: 'Agent', icon: 'pi pi-comments', type: 'custom', render: () => {},
    }))
  await panel.openSidebar()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.connect()
  await panel.waitForStatus('connected')
  const button = (id: string) => page.locator(`[data-testid="${id}-tab-button"], button[class~="${id}-tab-button"]`).first()
  const ours = button('comfyui-mcp.agent')
  await expect(ours).toHaveText('ComfyUI-MCP')
  await expect(ours).toHaveAccessibleName('ComfyUI-MCP Agent')
  await button('someone.else').click()
  mockBridge.startTurn()
  await expect(ours.locator('.cmcp-tab-spinner')).toBeVisible()
  await expect(page.locator('.cmcp-tab-spinner')).toHaveCount(1)
  mockBridge.turnDone()
  await expect(ours.locator('.cmcp-tab-dot')).toBeVisible()
  await expect(page.locator('.cmcp-tab-dot')).toHaveCount(1)
})
