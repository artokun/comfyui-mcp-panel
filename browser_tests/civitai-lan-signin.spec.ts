import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { BrowserContext, Page } from '@playwright/test'
import { MockBridge } from './fixtures/MockBridge'
import { PanelPage } from './fixtures/PanelPage'
import { test, expect } from './fixtures/panelTest'
import { routeWorktreeSource } from './fixtures/worktreeSource'

// Open the same ComfyUI through a name that is not loopback, as a browser on
// another computer does. The return to 127.0.0.1 is what cannot work there.
const served = new URL(process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:8188')
const lan = `http://comfy-lan.example:${served.port || '80'}`
test.use({
  baseURL: lan,
  launchOptions: { args: [`--host-resolver-rules=MAP comfy-lan.example ${served.hostname}`] }
})
// Every test drives the one pending sign-in that a ComfyUI holds.
test.describe.configure({ mode: 'serial' })

async function openSignIn(page: Page, context: BrowserContext, panel: PanelPage, bridge: MockBridge) {
  await routeWorktreeSource(context)
  const authorize: URL[] = []
  await context.route('https://auth.civitai.com/**', (route) => {
    authorize.push(new URL(route.request().url()))
    return route.fulfill({ contentType: 'text/html', body: '<title>CivitAI fixture</title>' })
  })
  await context.route('**/comfyui_mcp_panel/civitai/api', (route) =>
    route.fulfill({ json: { result: { data: { json: { items: [], nextCursor: null } } } } }))
  // The shared fixture reads settings from Node, which cannot resolve this name.
  await page.route((url) => /\/(api\/)?settings\/?$/.test(url.pathname), (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({ json: { 'Comfy.TutorialCompleted': true, 'comfyui-mcp.autostartMcp': false } })
      : route.continue())
  await panel.goto()
  await panel.setBridgeUrl(bridge.url)
  await panel.openSidebar()
  await panel.connect()
  await bridge.command('open_civitai', { query: 'test', dock: true })
  await page.getByTitle('CivitAI account', { exact: true }).first().evaluate((n: HTMLElement) => n.click())
  await expect(page.getByText(/everyone who can open this ComfyUI shares it/)).toBeVisible()
  const opened = page.waitForEvent('popup')
  await page.getByRole('button', { name: 'Continue to CivitAI' }).click()
  const popup = await opened
  await expect.poll(() => authorize.length).toBe(1)
  const params = authorize[0].searchParams
  return {
    popup,
    input: page.getByLabel('Address from the CivitAI window'),
    finish: page.getByRole('button', { name: 'Finish sign-in' }),
    address: `${params.get('redirect_uri')}?code=fixture&state=${encodeURIComponent(params.get('state')!)}`
  }
}

test('a LAN browser signs in with the address CivitAI returned to', async ({ page, context, panel, mockBridge }) => {
  const { input, finish, address } = await openSignIn(page, context, panel, mockBridge)
  expect(new URL(address).hostname).toBe('127.0.0.1')
  // This comfyui-mcp never answered, as an older one would not.
  await expect(page.getByText(/copy its full address and paste it here/)).toBeVisible()

  // The real route refuses this, and the same attempt can still be finished.
  await input.fill('http://127.0.0.1:1/not-this-one')
  await finish.click()
  await expect(page.getByText(/That address is not from this sign-in/)).toBeVisible()

  let signedIn = false
  await context.route('**/oauth/complete', (route) => {
    expect(route.request().postDataJSON().address).toBe(address)
    signedIn = true
    return route.fulfill({ json: { ok: true } })
  })
  await context.route('**/oauth/status**', (route) =>
    route.fulfill({ json: { signed_in: signedIn, pending: !signedIn, refreshable: false } }))
  await input.fill(address)
  await finish.click()
  await expect(page.getByText('Signed in to CivitAI.', { exact: true })).toBeVisible()
  await expect(input).toHaveCount(0)

  // Sign-out reaches the real route from the same LAN page.
  await page.getByTitle('CivitAI account', { exact: true }).first().evaluate((n: HTMLElement) => n.click())
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await expect(page.getByText('Signed out of CivitAI.', { exact: true })).toBeVisible()
})

test('dismissing the LAN sheet cancels its sign-in', async ({ page, context, panel, mockBridge }) => {
  const { input } = await openSignIn(page, context, panel, mockBridge)
  await expect(input).toBeVisible()
  const cancelled = page.waitForResponse((r) => r.url().includes('/oauth/cancel?attempt='))
  await page.locator('.cmcp-cv-overlay').last().locator('.cmcp-cv-iconbtn').first().click()
  expect((await cancelled).status()).toBe(200)
})

test('comfyui-mcp beside the browser finishes the sign-in with nothing to paste', async ({ page, context, panel, mockBridge }) => {
  let cid: unknown
  const receiver = createServer((req, res) => {
    res.end('Finishing sign-in.')
    if (req.url?.includes('code=')) {
      mockBridge.send({ type: 'civitai_return_address', cid, address: `http://${req.headers.host}${req.url}` })
    }
  })
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve))
  const { port } = receiver.address() as AddressInfo
  const stopped = new Promise<void>((resolve) => mockBridge.onFrame((frame) => {
    if (frame.type === 'civitai_return') {
      cid = frame.cid
      mockBridge.send({ type: 'civitai_return_ready', cid, ok: true, port })
    }
    if (frame.type === 'civitai_return_stop' && frame.cid === cid) resolve()
  }))
  try {
    let signedIn = false
    let address = ''
    await context.route('**/oauth/complete', (route) => {
      expect(route.request().postDataJSON().address).toBe(address)
      signedIn = true
      return route.fulfill({ json: { ok: true } })
    })
    const signIn = await openSignIn(page, context, panel, mockBridge)
    address = signIn.address
    // The real route put the receiver's port into CivitAI's return address.
    expect(new URL(address).host).toBe(`127.0.0.1:${port}`)
    await expect(page.getByText(/This panel finishes the rest/)).toBeVisible()
    await expect(signIn.input).toBeHidden()
    await context.route('**/oauth/status**', (route) =>
      route.fulfill({ json: { signed_in: signedIn, pending: !signedIn, refreshable: false } }))
    // From inside the window, as CivitAI's own redirect does.
    await signIn.popup.evaluate((url) => { location.href = url }, address)
    await expect(page.getByText('Signed in to CivitAI.', { exact: true })).toBeVisible()
    await stopped
  } finally {
    receiver.close()
  }
})
