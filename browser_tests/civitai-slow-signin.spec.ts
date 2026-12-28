import type { BrowserContext, Page, Route } from '@playwright/test'
import { PIXEL, trpc } from './fixtures/civitai'
import type { MockBridge } from './fixtures/MockBridge'
import type { PanelPage } from './fixtures/PanelPage'
import { test as base, expect } from './fixtures/panelTest'
import { routeWorktreeSource } from './fixtures/worktreeSource'

// A comfyui-mcp that answers slowly while the gallery is still loading. No account and
// no login file is involved.
const authorizeUrl = 'https://auth.civitai.com/api/auth/oauth/authorize?state=fixture'
const returned = 'http://127.0.0.1:1/comfyui_mcp_panel/civitai/oauth/callback?code=fixture&state=fixture'

class SlowMcp {
  startMs = 0
  statusMs = 0
  startError = ''
  signedIn = false
  starts = 0
  cancelled: unknown[] = []
  waitingMedia: Route[] = []
  servedMedia = 0
  private stuck = true

  constructor(bridge: MockBridge) {
    const later = (value: Record<string, unknown>, ms: number) =>
      new Promise<Record<string, unknown>>((resolve) => setTimeout(() => resolve(value), ms))
    bridge.onCivitai((frame) => {
      switch (frame.op) {
        case 'signin_start':
          this.starts++
          return later(this.startError ? { code: this.startError }
            : { attempt: `attempt-${this.starts}`, authorize_url: authorizeUrl }, this.startMs)
        case 'status':
          return later({ signed_in: this.signedIn, pending: !this.signedIn, refreshable: true }, this.statusMs)
        case 'signin_cancel': this.cancelled.push(frame.attempt); return {}
        case 'signin_complete':
          this.signedIn = frame.address === returned
          return this.signedIn ? {} : { code: 'wrong_address', retryable: true }
        case 'signout': this.signedIn = false; return {}
        default: {
          const items = Array.from({ length: 24 }, (_, i) => ({
            id: 100 + i, type: 'image', username: 'test', url: `fixture-${i}`, width: 240, height: 160, nsfwLevel: 1
          }))
          return trpc({ items, nextCursor: null })
        }
      }
    })
  }

  picture = (route: Route) => {
    if (this.stuck) { this.waitingMedia.push(route); return }
    this.servedMedia++
    return route.fulfill({ contentType: 'image/png', body: PIXEL })
  }

  get mediaStuck() { return this.stuck }
  set mediaStuck(stuck: boolean) {
    this.stuck = stuck
    if (!stuck) for (const route of this.waitingMedia.splice(0)) void Promise.resolve(this.picture(route)).catch(() => {})
  }
}

const test = base.extend<{ mcp: SlowMcp }>({
  mcp: async ({ mockBridge }, use) => { await use(new SlowMcp(mockBridge)) }
})

const press = (page: Page) =>
  page.getByTitle('CivitAI account', { exact: true }).first().evaluate((n: HTMLElement) => n.click())

/** Opens the gallery with its pictures stuck, and the sign-in sheet over it. */
async function openSheet(page: Page, context: BrowserContext, panel: PanelPage, bridge: MockBridge, mcp: SlowMcp) {
  await routeWorktreeSource(context)
  let visits = 0
  await context.route('https://image.civitai.com/**', mcp.picture)
  await context.route('https://auth.civitai.com/**', (route) => {
    visits++
    return route.fulfill({ contentType: 'text/html', body: '<title>CivitAI fixture</title><p>CivitAI fixture</p>' })
  })
  await panel.goto()
  await panel.setBridgeUrl(bridge.url)
  await panel.openSidebar()
  await panel.connect()
  await bridge.command('open_civitai', { query: 'test', dock: true })
  // No picture arrives.
  if (mcp.mediaStuck) await expect.poll(() => mcp.waitingMedia.length).toBeGreaterThan(5)
  await press(page)
  const go = page.getByRole('button', { name: 'Continue to CivitAI' })
  await expect(go).toBeVisible({ timeout: 4_000 })
  return { go, visits: () => visits }
}

for (const [startMs, statusMs] of [[5_000, 0], [15_000, 15_000], [18_000, 0]]) {
  test(`one press signs in when the start takes ${startMs / 1000} s and the gallery is still loading`, async ({
    page, context, panel, mockBridge, mcp
  }) => {
    test.setTimeout(150_000)
    const { go, visits } = await openSheet(page, context, panel, mockBridge, mcp)
    mcp.startMs = startMs
    mcp.statusMs = statusMs
    const opened = page.waitForEvent('popup')
    await go.click()
    const popup = await opened
    await expect(popup.getByText('Opening CivitAI…')).toBeVisible({ timeout: 2_000 })
    expect(await popup.evaluate(() => location.origin)).toBe(new URL(page.url()).origin)
    // The pictures are no obstacle to the start.
    await expect.poll(() => mcp.starts, { timeout: 2_000 }).toBe(1)
    await expect(page.getByText('comfyui-mcp is still answering…')).toBeVisible()
    await expect(popup.getByText('comfyui-mcp is still answering…')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible()

    await expect.poll(visits, { timeout: startMs + 5_000 }).toBe(1)
    mcp.signedIn = true
    mcp.mediaStuck = false
    await expect(page.getByText('Signed in to CivitAI.', { exact: true })).toBeVisible({ timeout: statusMs * 2 + 10_000 })
    expect(mcp.starts).toBe(1)
    expect(mcp.cancelled).toEqual([])
    // The gallery carries on by itself.
    await expect.poll(() => mcp.servedMedia).toBeGreaterThan(5)
    await expect(page.locator('.cmcp-cv-card img').first()).toBeVisible()
  })
}

test('a start that takes longer than the panel waits says so, and can be tried again', async ({
  page, context, panel, mockBridge, mcp
}) => {
  test.setTimeout(60_000)
  const { go, visits } = await openSheet(page, context, panel, mockBridge, mcp)
  mcp.startMs = 23_000
  await go.click()
  await expect(page.getByText('comfyui-mcp took the request but did not finish it in time.')).toBeVisible({ timeout: 22_000 })
  mcp.startMs = 0
  await page.getByRole('button', { name: 'Try again', exact: true }).click()
  await expect.poll(visits).toBe(1)
  mcp.signedIn = true
  await expect(page.getByText('Signed in to CivitAI.', { exact: true })).toBeVisible()
  expect(mcp.starts).toBe(2)
})

test('pressing again keeps the running sign-in and its window', async ({ page, context, panel, mockBridge, mcp }) => {
  const { go, visits } = await openSheet(page, context, panel, mockBridge, mcp)
  mcp.startMs = 4_000
  const opened = page.waitForEvent('popup')
  await go.click()
  const popup = await opened
  await expect.poll(() => mcp.starts).toBe(1)
  await press(page)
  await page.getByRole('button', { name: 'Show the CivitAI window' }).click()
  await expect(popup.getByText(/Opening CivitAI|still answering/)).toBeVisible()
  expect(context.pages().length).toBe(2)

  // With CivitAI loaded the browser no longer lets the panel raise that window.
  // The same sign-in opens again instead.
  await expect.poll(visits).toBe(1)
  await page.getByRole('button', { name: 'Show the CivitAI window' }).click()
  await expect.poll(visits).toBe(2)
  mcp.signedIn = true
  await expect(page.getByText('Signed in to CivitAI.', { exact: true })).toBeVisible({ timeout: 10_000 })
  expect(mcp.starts).toBe(1)
  expect(mcp.cancelled).toEqual([])
})

test('cancelling a slow start closes the window and ends the attempt when it arrives', async ({
  page, context, panel, mockBridge, mcp
}) => {
  const { go, visits } = await openSheet(page, context, panel, mockBridge, mcp)
  mcp.startMs = 5_000
  const opened = page.waitForEvent('popup')
  await go.click()
  const popup = await opened
  await expect(page.getByText('comfyui-mcp is still answering…')).toBeVisible()
  const closed = popup.waitForEvent('close')
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await closed
  await expect(go).toHaveCount(0)
  await expect.poll(() => mcp.cancelled, { timeout: 8_000 }).toEqual(['attempt-1'])
  expect(visits()).toBe(0)
})

test('cancelling while CivitAI is open reaches comfyui-mcp although the gallery is stuck', async ({
  page, context, panel, mockBridge, mcp
}) => {
  const { go, visits } = await openSheet(page, context, panel, mockBridge, mcp)
  await go.click()
  await expect.poll(visits).toBe(1)
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect.poll(() => mcp.cancelled).toEqual(['attempt-1'])
})

test('a failed sign-in keeps its reason in the view, and Try again works', async ({
  page, context, panel, mockBridge, mcp
}) => {
  const { go, visits } = await openSheet(page, context, panel, mockBridge, mcp)
  mcp.startError = 'storage'
  await go.click()
  const reason = page.getByText('comfyui-mcp could not read, save or remove the CivitAI sign-in on its computer.')
  await expect(reason).toBeVisible()
  await page.waitForTimeout(6_000) // longer than a toast stays
  await expect(reason).toBeVisible()
  mcp.startError = ''
  mcp.signedIn = true
  await page.getByRole('button', { name: 'Try again', exact: true }).click()
  await expect(page.getByText('Signed in to CivitAI.', { exact: true })).toBeVisible({ timeout: 10_000 })
  expect(visits()).toBe(1)
  expect(mcp.starts).toBe(2)
})

test('a fast comfyui-mcp: one press, and signing in again after signing out', async ({
  page, context, panel, mockBridge, mcp
}) => {
  mcp.mediaStuck = false
  const { go, visits } = await openSheet(page, context, panel, mockBridge, mcp)
  for (const round of [1, 2]) {
    if (round === 2) {
      await press(page)
      await page.getByRole('button', { name: 'Sign out', exact: true }).click()
      await expect(page.getByText('Signed out of CivitAI.', { exact: true })).toBeVisible()
      await press(page)
    }
    const opened = page.waitForEvent('popup')
    await go.click()
    const popup = await opened
    await expect(popup.getByText('CivitAI fixture')).toBeVisible()
    // CivitAI's page gets no way back to ComfyUI's, and hears nothing about it.
    expect(await popup.evaluate(() => window.opener)).toBeNull()
    await expect(page.getByText(/This panel finishes the rest/)).toBeVisible()
    await expect(page.getByText('comfyui-mcp is still answering…')).toHaveCount(0)
    mcp.signedIn = true
    await expect(page.getByText('Signed in to CivitAI.', { exact: true })).toBeVisible()
    await popup.close() // the return page does this
    await expect(page.getByRole('button', { name: 'Show the CivitAI window' })).toHaveCount(0)
    expect(visits()).toBe(round)
    expect(mcp.starts).toBe(round)
  }
  expect(mcp.cancelled).toEqual([])
})

test('closing the waiting window ends the sign-in and says so', async ({ page, context, panel, mockBridge, mcp }) => {
  const { go, visits } = await openSheet(page, context, panel, mockBridge, mcp)
  mcp.startMs = 4_000
  let opened = page.waitForEvent('popup')
  await go.click()
  await (await opened).close()
  await expect(page.getByText('The CivitAI window was closed before CivitAI opened in it.')).toBeVisible({ timeout: 2_000 })
  mcp.mediaStuck = false
  await expect.poll(() => mcp.cancelled, { timeout: 8_000 }).toEqual(['attempt-1'])
  mcp.startMs = 0
  opened = page.waitForEvent('popup')
  await page.getByRole('button', { name: 'Try again', exact: true }).click()
  await opened
  await expect.poll(visits).toBe(1)
  mcp.signedIn = true
  await expect(page.getByText('Signed in to CivitAI.', { exact: true })).toBeVisible()
})

test('a CivitAI window closed by hand opens the same sign-in again', async ({
  page, context, panel, mockBridge, mcp
}) => {
  const { go, visits } = await openSheet(page, context, panel, mockBridge, mcp)
  let opened = page.waitForEvent('popup')
  await go.click()
  const first = await opened
  await expect.poll(visits).toBe(1)
  await first.close()
  const show = page.getByRole('button', { name: 'Show the CivitAI window' })
  opened = page.waitForEvent('popup')
  await show.click()
  const popup = await opened
  await expect.poll(visits).toBe(2)
  await expect(popup.getByText('CivitAI fixture')).toBeVisible()
  expect(await popup.evaluate(() => window.opener)).toBeNull()
  mcp.signedIn = true
  await expect(page.getByText('Signed in to CivitAI.', { exact: true })).toBeVisible()
  expect(mcp.starts).toBe(1)
  expect(mcp.cancelled).toEqual([])
})

test('a click beside the sheet does not cancel a running sign-in', async ({ page, context, panel, mockBridge, mcp }) => {
  const { go, visits } = await openSheet(page, context, panel, mockBridge, mcp)
  await go.click()
  await expect.poll(visits).toBe(1)
  await page.mouse.click(5, 5)
  await expect(page.getByRole('button', { name: 'Show the CivitAI window' })).toBeVisible()
  mcp.signedIn = true
  await expect(page.getByText('Signed in to CivitAI.', { exact: true })).toBeVisible()
  expect(mcp.cancelled).toEqual([])
})

test('an account check that takes 14 s still counts', async ({ page, context, panel, mockBridge, mcp }) => {
  mcp.mediaStuck = false
  await openSheet(page, context, panel, mockBridge, mcp)
  // The sheet is open already when comfyui-mcp says that the account is signed in.
  await page.locator('.cmcp-cv-overlay').last().locator('.cmcp-cv-iconbtn').first().click()
  mcp.statusMs = 14_000
  mcp.signedIn = true
  await press(page)
  await expect(page.getByRole('button', { name: 'Continue to CivitAI' })).toBeVisible({ timeout: 2_000 })
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible({ timeout: 16_000 })
  expect(mcp.starts).toBe(0)
})

test('a localhost page whose comfyui-mcp is elsewhere takes the address of the window that failed', async ({
  page, context, panel, mockBridge, mcp
}) => {
  const { go, visits } = await openSheet(page, context, panel, mockBridge, mcp)
  await go.click()
  await expect.poll(visits).toBe(1)
  const address = page.getByLabel('Address from the CivitAI window')
  await expect(address).toBeHidden()
  await page.getByText('The window shows an error').click()
  await address.fill(returned)
  await page.getByRole('button', { name: 'Finish sign-in' }).click()
  await expect(page.getByText('Signed in to CivitAI.', { exact: true })).toBeVisible()
})
