import { createServer, request as httpRequest } from 'node:http'
import type { ServerResponse } from 'node:http'
import { connect } from 'node:net'
import type { AddressInfo, Socket } from 'node:net'
import type { BrowserContext, Page } from '@playwright/test'
import type { MockBridge } from './fixtures/MockBridge'
import type { PanelPage } from './fixtures/PanelPage'
import { test as base, expect } from './fixtures/panelTest'
import { routeWorktreeSource } from './fixtures/worktreeSource'

// A ComfyUI that answers slowly while its gallery is still loading. This is a real
// server in front of the real one: a response that Playwright fulfils never takes
// one of the browser's six connections, so it cannot show what a busy gallery does.
// The login routes are answered here, so no account and no login file is involved.
const served = new URL(process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:8188')
const authorizeUrl = 'https://auth.civitai.com/api/auth/oauth/authorize?state=fixture'
const returned = 'http://127.0.0.1:1/comfyui_mcp_panel/civitai/oauth/callback?code=fixture&state=fixture'
const pixel = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')

class SlowComfy {
  url = ''
  startMs = 0
  statusMs = 0
  startCode = 200
  signedIn = false
  starts = 0
  statusReads = 0
  cancelled: string[] = []
  waitingMedia = new Set<ServerResponse>()
  servedMedia = 0
  mediaStuck = true
  private sockets = new Set<Socket>()
  private timers = new Set<NodeJS.Timeout>()
  private server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://x')
    const json = (value: unknown, ms = 0, code = 200) => {
      const timer = setTimeout(() => {
        res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(value))
      }, ms)
      this.timers.add(timer)
    }
    if (url.pathname.endsWith('/civitai/oauth/start')) {
      const attempt = `attempt-${++this.starts}`
      return json({ attempt, authorize_url: authorizeUrl }, this.startMs, this.startCode)
    }
    if (url.pathname.endsWith('/civitai/oauth/status')) {
      this.statusReads++
      return json({ signed_in: this.signedIn, pending: !this.signedIn, refreshable: true }, this.statusMs)
    }
    if (url.pathname.endsWith('/civitai/oauth/cancel')) {
      this.cancelled.push(url.searchParams.get('attempt')!)
      return json({ ok: true })
    }
    if (url.pathname.endsWith('/civitai/oauth/complete')) {
      let body = ''
      req.on('data', (chunk) => { body += chunk })
      req.on('end', () => {
        this.signedIn = JSON.parse(body).address === returned
        json({ ok: this.signedIn }, 0, this.signedIn ? 200 : 422)
      })
      return
    }
    if (url.pathname.endsWith('/civitai/oauth/logout')) {
      this.signedIn = false
      return json({ ok: true })
    }
    if (url.pathname.endsWith('/civitai/media')) {
      if (!this.mediaStuck) {
        this.servedMedia++
        return res.writeHead(200, { 'content-type': 'image/png' }).end(pixel)
      }
      this.waitingMedia.add(res)
      res.on('close', () => this.waitingMedia.delete(res))
      return
    }
    if (url.pathname.endsWith('/civitai/api')) {
      const items = Array.from({ length: 24 }, (_, i) => ({
        id: 100 + i, type: 'image', username: 'test', url: `fixture-${i}`, width: 240, height: 160, nsfwLevel: 1
      }))
      return json({ result: { data: { json: { items, nextCursor: null } } } })
    }
    const up = httpRequest({ host: served.hostname, port: served.port, path: req.url, method: req.method, headers: req.headers },
      (answer) => { res.writeHead(answer.statusCode!, answer.headers); answer.pipe(res) })
    up.on('error', () => res.destroy())
    req.pipe(up)
  })

  async start() {
    this.server.on('connection', (socket) => {
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
    })
    this.server.on('upgrade', (req, socket, head) => {
      const up = connect(Number(served.port || 80), served.hostname, () => {
        const headers = []
        for (let i = 0; i < req.rawHeaders.length; i += 2) headers.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`)
        up.write(`${req.method} ${req.url} HTTP/1.1\r\n${headers.join('\r\n')}\r\n\r\n`)
        up.write(head)
        up.pipe(socket).pipe(up)
      })
      up.on('error', () => socket.destroy())
      socket.on('error', () => up.destroy())
      socket.on('close', () => up.destroy())
    })
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve))
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
    return this
  }

  stop() {
    for (const timer of this.timers) clearTimeout(timer)
    for (const socket of this.sockets) socket.destroy()
    this.server.close()
  }
}

const test = base.extend<{ comfy: SlowComfy }>({
  comfy: async ({}, use) => {
    const comfy = await new SlowComfy().start()
    await use(comfy)
    comfy.stop()
  },
  baseURL: async ({ comfy }, use) => { await use(comfy.url) }
})

const press = (page: Page) =>
  page.getByTitle('CivitAI account', { exact: true }).first().evaluate((n: HTMLElement) => n.click())

/** Opens the gallery with its pictures stuck, and the sign-in sheet over it. */
async function openSheet(page: Page, context: BrowserContext, panel: PanelPage, bridge: MockBridge, comfy: SlowComfy) {
  await routeWorktreeSource(context)
  let visits = 0
  await context.route('https://auth.civitai.com/**', (route) => {
    visits++
    return route.fulfill({ contentType: 'text/html', body: '<title>CivitAI fixture</title><p>CivitAI fixture</p>' })
  })
  await panel.goto()
  await panel.setBridgeUrl(bridge.url)
  await panel.openSidebar()
  await panel.connect()
  await bridge.command('open_civitai', { query: 'test', dock: true })
  // Every connection the browser allows is taken by a picture.
  if (comfy.mediaStuck) await expect.poll(() => comfy.waitingMedia.size).toBe(6)
  await press(page)
  const go = page.getByRole('button', { name: 'Continue to CivitAI' })
  await expect(go).toBeVisible({ timeout: 4_000 })
  return { go, visits: () => visits }
}

for (const [startMs, statusMs] of [[5_000, 0], [15_000, 15_000], [30_000, 0]]) {
  test(`one press signs in when the start takes ${startMs / 1000} s and the gallery is still loading`, async ({
    page, context, panel, mockBridge, comfy
  }) => {
    test.setTimeout(150_000)
    const { go, visits } = await openSheet(page, context, panel, mockBridge, comfy)
    comfy.startMs = startMs
    comfy.statusMs = statusMs
    const opened = page.waitForEvent('popup')
    await go.click()
    const popup = await opened
    await expect(popup.getByText('Opening CivitAI…')).toBeVisible({ timeout: 2_000 })
    expect(await popup.evaluate(() => location.href)).toContain(comfy.url)
    // The pictures gave their connections back, so the start got through at once.
    await expect.poll(() => comfy.starts, { timeout: 2_000 }).toBe(1)
    await expect(page.getByText('ComfyUI is still answering…')).toBeVisible()
    await expect(popup.getByText('ComfyUI is still answering…')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible()

    await expect.poll(visits, { timeout: startMs + 5_000 }).toBe(1)
    comfy.signedIn = true
    comfy.mediaStuck = false
    await expect(page.getByText('Signed in to CivitAI.', { exact: true })).toBeVisible({ timeout: statusMs * 2 + 10_000 })
    expect(comfy.starts).toBe(1)
    expect(comfy.cancelled).toEqual([])
    // The gallery carries on by itself.
    await expect.poll(() => comfy.servedMedia).toBeGreaterThan(5)
    await expect(page.locator('.cmcp-cv-card img').first()).toBeVisible()
  })
}

test('pressing again keeps the running sign-in and its window', async ({ page, context, panel, mockBridge, comfy }) => {
  const { go, visits } = await openSheet(page, context, panel, mockBridge, comfy)
  comfy.startMs = 4_000
  const opened = page.waitForEvent('popup')
  await go.click()
  const popup = await opened
  await expect.poll(() => comfy.starts).toBe(1)
  await press(page)
  await page.getByRole('button', { name: 'Show the CivitAI window' }).click()
  await expect(popup.getByText(/Opening CivitAI|still answering/)).toBeVisible()
  expect(context.pages().length).toBe(2)

  // With CivitAI loaded the browser no longer lets the panel raise that window.
  // The same sign-in opens again instead.
  await expect.poll(visits).toBe(1)
  await page.getByRole('button', { name: 'Show the CivitAI window' }).click()
  await expect.poll(visits).toBe(2)
  comfy.signedIn = true
  await expect(page.getByText('Signed in to CivitAI.', { exact: true })).toBeVisible({ timeout: 10_000 })
  expect(comfy.starts).toBe(1)
  expect(comfy.cancelled).toEqual([])
})

test('cancelling a slow start closes the window and ends the attempt when it arrives', async ({
  page, context, panel, mockBridge, comfy
}) => {
  const { go, visits } = await openSheet(page, context, panel, mockBridge, comfy)
  comfy.startMs = 5_000
  const opened = page.waitForEvent('popup')
  await go.click()
  const popup = await opened
  await expect(page.getByText('ComfyUI is still answering…')).toBeVisible()
  // The gallery loads again after a cancel. If its pictures never arrived, they
  // would hold every connection and the late cancel would wait behind them.
  comfy.mediaStuck = false
  const closed = popup.waitForEvent('close')
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await closed
  await expect(go).toHaveCount(0)
  await expect.poll(() => comfy.cancelled, { timeout: 8_000 }).toEqual(['attempt-1'])
  expect(visits()).toBe(0)
})

test('cancelling while CivitAI is open reaches ComfyUI although the gallery is stuck', async ({
  page, context, panel, mockBridge, comfy
}) => {
  const { go, visits } = await openSheet(page, context, panel, mockBridge, comfy)
  await go.click()
  await expect.poll(visits).toBe(1)
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect.poll(() => comfy.cancelled).toEqual(['attempt-1'])
})

test('a failed sign-in keeps its reason in the view, and Try again works', async ({
  page, context, panel, mockBridge, comfy
}) => {
  const { go, visits } = await openSheet(page, context, panel, mockBridge, comfy)
  comfy.startCode = 500
  await go.click()
  const reason = page.getByText('ComfyUI could not start the sign-in (error 500).')
  await expect(reason).toBeVisible()
  await page.waitForTimeout(6_000) // longer than a toast stays
  await expect(reason).toBeVisible()
  comfy.startCode = 200
  comfy.signedIn = true
  await page.getByRole('button', { name: 'Try again', exact: true }).click()
  await expect(page.getByText('Signed in to CivitAI.', { exact: true })).toBeVisible({ timeout: 10_000 })
  expect(visits()).toBe(1)
  expect(comfy.starts).toBe(2)
})

test('a fast ComfyUI: one press, and signing in again after signing out', async ({
  page, context, panel, mockBridge, comfy
}) => {
  comfy.mediaStuck = false
  const { go, visits } = await openSheet(page, context, panel, mockBridge, comfy)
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
    await expect(page.getByText('ComfyUI is still answering…')).toHaveCount(0)
    comfy.signedIn = true
    await expect(page.getByText('Signed in to CivitAI.', { exact: true })).toBeVisible()
    await popup.close() // ComfyUI's return page does this
    await expect(page.getByRole('button', { name: 'Show the CivitAI window' })).toHaveCount(0)
    expect(visits()).toBe(round)
    expect(comfy.starts).toBe(round)
  }
  expect(comfy.cancelled).toEqual([])
})

test('closing the waiting window ends the sign-in and says so', async ({ page, context, panel, mockBridge, comfy }) => {
  const { go, visits } = await openSheet(page, context, panel, mockBridge, comfy)
  comfy.startMs = 4_000
  let opened = page.waitForEvent('popup')
  await go.click()
  await (await opened).close()
  await expect(page.getByText('The CivitAI window was closed before CivitAI opened in it.')).toBeVisible({ timeout: 2_000 })
  comfy.mediaStuck = false
  await expect.poll(() => comfy.cancelled, { timeout: 8_000 }).toEqual(['attempt-1'])
  comfy.startMs = 0
  opened = page.waitForEvent('popup')
  await page.getByRole('button', { name: 'Try again', exact: true }).click()
  await opened
  await expect.poll(visits).toBe(1)
  comfy.signedIn = true
  await expect(page.getByText('Signed in to CivitAI.', { exact: true })).toBeVisible()
})

test('a CivitAI window closed by hand opens the same sign-in again', async ({
  page, context, panel, mockBridge, comfy
}) => {
  const { go, visits } = await openSheet(page, context, panel, mockBridge, comfy)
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
  comfy.signedIn = true
  await expect(page.getByText('Signed in to CivitAI.', { exact: true })).toBeVisible()
  expect(comfy.starts).toBe(1)
  expect(comfy.cancelled).toEqual([])
})

test('a click beside the sheet does not cancel a running sign-in', async ({ page, context, panel, mockBridge, comfy }) => {
  const { go, visits } = await openSheet(page, context, panel, mockBridge, comfy)
  await go.click()
  await expect.poll(visits).toBe(1)
  await page.mouse.click(5, 5)
  await expect(page.getByRole('button', { name: 'Show the CivitAI window' })).toBeVisible()
  comfy.signedIn = true
  await expect(page.getByText('Signed in to CivitAI.', { exact: true })).toBeVisible()
  expect(comfy.cancelled).toEqual([])
})

test('an account check that takes 14 s still counts', async ({ page, context, panel, mockBridge, comfy }) => {
  comfy.mediaStuck = false
  await openSheet(page, context, panel, mockBridge, comfy)
  // The sheet is open already when ComfyUI says that the account is signed in.
  await page.locator('.cmcp-cv-overlay').last().locator('.cmcp-cv-iconbtn').first().click()
  comfy.statusMs = 14_000
  comfy.signedIn = true
  await press(page)
  await expect(page.getByRole('button', { name: 'Continue to CivitAI' })).toBeVisible({ timeout: 2_000 })
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible({ timeout: 16_000 })
  expect(comfy.starts).toBe(0)
})

test('a localhost page whose ComfyUI is elsewhere takes the address of the window that failed', async ({
  page, context, panel, mockBridge, comfy
}) => {
  const { go, visits } = await openSheet(page, context, panel, mockBridge, comfy)
  await go.click()
  await expect.poll(visits).toBe(1)
  const address = page.getByLabel('Address from the CivitAI window')
  await expect(address).toBeHidden()
  await page.getByText('The window shows an error').click()
  await address.fill(returned)
  await page.getByRole('button', { name: 'Finish sign-in' }).click()
  await expect(page.getByText('Signed in to CivitAI.', { exact: true })).toBeVisible()
})
