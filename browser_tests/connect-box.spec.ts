/**
 * Tier 1: the connection box when nobody opened it. With an agent already connected, or
 * connecting a moment later, it must not stand open or offer a terminal command.
 */
import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/panelTest'
import { routeWorktreeSource } from './fixtures/worktreeSource'

test.use({ panelAutostartMcp: true })

test.beforeEach(async ({ context }) => {
  await routeWorktreeSource(context)
})

type Agent = { __agentUp: boolean; __boxSeen: boolean; __commandSeen: boolean }

/** An agent only the dial can find: nothing advertises it and ComfyUI reports none,
 *  as when ComfyUI runs on another computer. */
async function agentHere(page: Page, url: string, up: boolean) {
  await page.addInitScript(
    ({ url, up }) => {
      const w = window as unknown as Agent
      Object.assign(w, { __agentUp: up, __boxSeen: false, __commandSeen: false })
      const Real = window.WebSocket
      window.WebSocket = new Proxy(Real, {
        construct: (T, [to, ...rest]) =>
          new T(/:(919\d|9180)\b/.test(String(to)) ? (w.__agentUp && /:9199\b/.test(String(to)) ? url : 'ws://127.0.0.1:1') : to, ...rest)
      })
      const look = () => {
        const box = document.querySelector<HTMLElement>('.cmcp-conn-pop')
        if (box && !box.hidden) w.__boxSeen = true
        if (document.querySelector('.cmcp-log')?.textContent?.includes('npx')) w.__commandSeen = true
      }
      new MutationObserver(look).observe(document, { subtree: true, childList: true, attributes: true })
    },
    { url, up }
  )
}
const seen = (page: Page) =>
  page.evaluate(() => {
    const { __boxSeen, __commandSeen } = window as unknown as Agent
    return { box: __boxSeen, command: __commandSeen }
  })
const agentStarts = (page: Page) => page.evaluate(() => void ((window as unknown as Agent).__agentUp = true))

test('first open with an agent running: no box and no command, even briefly', async ({ page, panel, mockBridge }) => {
  await agentHere(page, mockBridge.url, true)
  await panel.goto()
  await panel.openSidebar()
  await expect.poll(() => panel.status(), { timeout: 15_000 }).toBe('connected')
  await page.waitForTimeout(2500)
  expect(await seen(page)).toEqual({ box: false, command: false })
})

test('a box the panel opened closes when the connection arrives just after', async ({ page, panel, mockBridge }) => {
  await agentHere(page, mockBridge.url, false)
  await panel.goto()
  await panel.openSidebar()
  await expect(panel.root).toContainText("The agent isn't running", { timeout: 15_000 })
  await panel.composerInput.fill('hello')
  await panel.composerInput.press('Enter')
  await expect(panel.connectionPopover).toBeVisible()
  await agentStarts(page)
  await expect.poll(() => panel.status(), { timeout: 30_000 }).toBe('connected')
  await expect(panel.connectionPopover).toBeHidden()
  await expect(panel.root.locator('.cmcp-log')).not.toContainText('npx')
})

test('a box the user opened stays open, without the advice', async ({ page, panel, mockBridge }) => {
  await agentHere(page, mockBridge.url, false)
  await panel.goto()
  await panel.openSidebar()
  await panel.openConnectionSettings()
  await expect(panel.connectionPopover.locator('.cmcp-help')).toBeVisible()
  await agentStarts(page)
  await expect.poll(() => panel.status(), { timeout: 30_000 }).toBe('connected')
  await expect(panel.connectionPopover).toBeVisible()
  await expect(panel.connectionPopover.locator('.cmcp-help')).toBeHidden()
})

test('nothing running: Connect comes first and the command stays folded', async ({ page, panel, mockBridge }) => {
  await agentHere(page, mockBridge.url, false)
  await panel.goto()
  await panel.openSidebar()
  const advice = panel.root.locator('.cmcp-log .cmcp-get-app')
  await expect(advice).toContainText('Connect opens the ComfyUI MCP app', { timeout: 15_000 })
  await expect(advice.getByRole('button', { name: 'Connect', exact: true })).toBeVisible()
  await expect(advice.locator('details')).not.toHaveAttribute('open')
  await expect(advice.getByText('npx -y comfyui-mcp@latest')).toBeHidden()
  expect((await seen(page)).box).toBe(false)
})
