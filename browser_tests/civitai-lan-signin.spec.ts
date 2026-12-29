import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { BrowserContext, Page } from '@playwright/test'
import { stubPublicCivitai, trpc } from './fixtures/civitai'
import { MockBridge } from './fixtures/MockBridge'
import { PanelPage } from './fixtures/PanelPage'
import { test, expect } from './fixtures/panelTest'
import { routeWorktreeSource } from './fixtures/worktreeSource'

// Open the same ComfyUI through a name that is not loopback, as a browser on
// another computer does, and reach comfyui-mcp by such a name too. CivitAI returns
// to 127.0.0.1 on the computer of comfyui-mcp, which is what cannot work there.
const served = new URL(process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:8188')
const lan = `http://comfy-lan.example:${served.port || '80'}`
test.use({
  baseURL: lan,
  launchOptions: {
    args: [`--host-resolver-rules=MAP comfy-lan.example ${served.hostname},MAP mcp-lan.example 127.0.0.1`]
  }
})

/** A comfyui-mcp that holds one sign-in, whose return address is on `port`. */
class SignIn {
  signedIn = false
  attempt = ''
  cancelled: unknown[] = []
  readonly address: string
  constructor(bridge: MockBridge, port: number) {
    const redirect = `http://127.0.0.1:${port}/comfyui_mcp_panel/civitai/oauth/callback`
    this.address = `${redirect}?code=fixture&state=fixture`
    bridge.onCivitai((frame) => {
      switch (frame.op) {
        case 'status': return { signed_in: this.signedIn, refreshable: false, pending: !!this.attempt && !this.signedIn }
        case 'signin_start':
          this.attempt = 'attempt-1'
          return {
            attempt: this.attempt,
            authorize_url: `https://auth.civitai.com/api/auth/oauth/authorize?${new URLSearchParams({ redirect_uri: redirect, state: 'fixture' })}`
          }
        case 'signin_complete':
          if (frame.attempt !== this.attempt || frame.address !== this.address) return { code: 'wrong_address', retryable: true }
          this.signedIn = true
          return {}
        case 'signin_cancel': this.cancelled.push(frame.attempt); return {}
        case 'signout': this.signedIn = false; return {}
        default: return trpc({ items: [], nextCursor: null })
      }
    })
  }
}

async function openSignIn(page: Page, context: BrowserContext, panel: PanelPage, bridge: MockBridge, bridgeUrl: string) {
  await routeWorktreeSource(context)
  await stubPublicCivitai(context)
  const authorize: URL[] = []
  await context.route('https://auth.civitai.com/**', (route) => {
    authorize.push(new URL(route.request().url()))
    return route.fulfill({ contentType: 'text/html', body: '<title>CivitAI fixture</title>' })
  })
  // The shared fixture reads settings from Node, which cannot resolve this name.
  await page.route((url) => /\/(api\/)?settings\/?$/.test(url.pathname), (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({ json: { 'Comfy.TutorialCompleted': true, 'comfyui-mcp.autostartMcp': false } })
      : route.continue())
  await panel.goto()
  await panel.openSidebar()
  // Typed, which is how the user confirms an address on another computer.
  await panel.openConnectionSettings()
  if (!(await panel.bridgeUrlInput.isVisible())) await panel.connectionPopover.locator('button[aria-controls$="-advanced"]').click()
  await panel.bridgeUrlInput.fill(bridgeUrl)
  await panel.reconnectButton.click()
  await panel.waitForStatus('connected')
  await page.keyboard.press('Escape')
  await bridge.command('open_civitai', { query: 'test', dock: true })
  await page.getByTitle('CivitAI account', { exact: true }).first().evaluate((n: HTMLElement) => n.click())
  await expect(page.getByText(/Everyone who opens ComfyUI at this address with this comfyui-mcp shares it/)).toBeVisible()
  const opened = page.waitForEvent('popup')
  await page.getByRole('button', { name: 'Continue to CivitAI' }).click()
  const popup = await opened
  await expect.poll(() => authorize.length).toBe(1)
  return {
    popup,
    input: page.getByLabel('Address from the CivitAI window'),
    finish: page.getByRole('button', { name: 'Finish sign-in' })
  }
}
const remote = (bridge: MockBridge) => `ws://mcp-lan.example:${bridge.port}`

test('a LAN browser signs in with the address CivitAI returned to', async ({ page, context, panel, mockBridge }) => {
  const account = new SignIn(mockBridge, 1)
  const { input, finish } = await openSignIn(page, context, panel, mockBridge, remote(mockBridge))
  await expect(page.getByText(/copy its full address and paste it here/)).toBeVisible()

  // comfyui-mcp refuses this, and the same attempt can still be finished.
  await input.fill('http://127.0.0.1:1/not-this-one')
  await finish.click()
  await expect(page.getByText(/That address is not from this sign-in/)).toBeVisible()

  await input.fill(account.address)
  await finish.click()
  await expect(page.getByText('Signed in to CivitAI.', { exact: true })).toBeVisible()
  await expect(input).toHaveCount(0)
  expect(account.cancelled).toEqual([])

  await page.getByTitle('CivitAI account', { exact: true }).first().evaluate((n: HTMLElement) => n.click())
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await expect(page.getByText('Signed out of CivitAI.', { exact: true })).toBeVisible()
  expect(account.signedIn).toBe(false)
})

test('dismissing the LAN sheet cancels its sign-in', async ({ page, context, panel, mockBridge }) => {
  const account = new SignIn(mockBridge, 1)
  const { input } = await openSignIn(page, context, panel, mockBridge, remote(mockBridge))
  await expect(input).toBeVisible()
  await page.locator('.cmcp-cv-overlay').last().locator('.cmcp-cv-iconbtn').first().click()
  await expect.poll(() => account.cancelled).toEqual(['attempt-1'])
})

test('comfyui-mcp beside the browser finishes the sign-in with nothing to paste', async ({ page, context, panel, mockBridge }) => {
  let account!: SignIn
  const receiver = createServer((req, res) => {
    res.end('Finishing sign-in.')
    if (`http://${req.headers.host}${req.url}` === account.address) account.signedIn = true
  })
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve))
  account = new SignIn(mockBridge, (receiver.address() as AddressInfo).port)
  try {
    // ComfyUI is still on the network. Only the place of comfyui-mcp counts.
    const signIn = await openSignIn(page, context, panel, mockBridge, mockBridge.url)
    await expect(page.getByText(/This panel finishes the rest/)).toBeVisible()
    await expect(signIn.input).toBeHidden()
    // From inside the window, as CivitAI's own redirect does.
    await signIn.popup.evaluate((url) => { location.href = url }, account.address)
    await expect(page.getByText('Signed in to CivitAI.', { exact: true })).toBeVisible()
    expect(account.cancelled).toEqual([])
  } finally {
    receiver.close()
  }
})
