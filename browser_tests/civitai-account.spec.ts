/**
 * What the CivitAI tab says about the account when comfyui-mcp can or cannot be asked.
 * The tab runs alone in a small page, so this needs no ComfyUI:
 *
 *   PLAYWRIGHT_BASE_URL=http://127.0.0.1:9 npx playwright test civitai-account
 */
import type { Page } from '@playwright/test'
import { stubPublicCivitai } from './fixtures/civitai'
import { expect, test } from './fixtures/modulePage'

/** Opens the tab. `status` is what the account read says: a code, or signed in or not. */
async function open(page: Page, host: string, status: string | boolean, tab = 'images') {
  const asked = await stubPublicCivitai(page)
  await page.goto(host)
  await page.evaluate(async ([status, tab]) => {
    const { openCivitaiModal } = await import('/cmcp-civitai-ui.js' as string)
    const { CivitaiBridgeError } = await import('/lib/civitai-bridge.js' as string)
    const bridge = { status, ops: [] as string[], connected: () => {} }
    Object.assign(window, { bridge })
    openCivitaiModal({
      isMuted: () => false,
      isBlind: () => false,
      civitaiBridgeIsLocal: () => true,
      onBridgeConnected(told: () => void) { bridge.connected = told; return () => {} },
      async civitaiRequest(op: string) {
        bridge.ops.push(op)
        if (typeof bridge.status === 'string') throw new CivitaiBridgeError(bridge.status)
        if (op === 'api') return { status: 200, body: '{"result":{"data":{"json":{"items":[],"nextCursor":null}}}}' }
        return { signed_in: bridge.status }
      }
    }, { tab })
  }, [status, tab] as const)
  return asked
}
/** comfyui-mcp connects, and says this from now on. */
const connect = (page: Page, status: string | boolean) => page.evaluate((status) => {
  const { bridge } = window as any
  bridge.status = status
  bridge.connected()
}, status)
const account = (page: Page) => page.getByTitle('CivitAI account', { exact: true }).first().click()

for (const [code, sentence] of [
  ['not_connected', /need a connection to comfyui-mcp\. Browsing works without it\./],
  ['unsupported', /Update comfyui-mcp and connect again/],
  ['disabled', /CivitAI is switched off in comfyui-mcp/]
] as const) {
  test(`${code}: browsing works, and the sheet says why there is no sign-in`, async ({ page, host }) => {
    const asked = await open(page, host, code)
    await expect.poll(() => asked.some((url) => url.startsWith('https://civitai.red/api/v1/images'))).toBe(true)
    await account(page)
    await expect(page.getByText(sentence)).toBeVisible({ timeout: 1_000 })
    await expect(page.getByRole('button', { name: 'Continue to CivitAI' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toHaveCount(0)
  })
}

test('an account that could not be read is not called signed out, and is read again on connect', async ({ page, host }) => {
  await open(page, host, 'storage', 'favorites')
  await expect(page.getByText(/could not read, save or remove the CivitAI sign-in/)).toBeVisible()
  const signedOut = page.getByText('Sign in to see your favorites.', { exact: true })
  await expect(signedOut).toHaveCount(0)
  await connect(page, false)
  await expect(signedOut).toBeVisible()
  await connect(page, true)
  await expect(signedOut).toHaveCount(0)
  await account(page)
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible()
})

test('a sheet that is open when the answer changes is replaced', async ({ page, host }) => {
  await open(page, host, false)
  await account(page)
  await expect(page.getByRole('button', { name: 'Continue to CivitAI' })).toBeVisible()
  await expect(page.getByText(/Everyone who uses this panel with this comfyui-mcp shares it/)).toBeVisible()
  await page.evaluate(() => { (window as any).bridge.status = 'unsupported' })
  await page.context().route('https://auth.civitai.com/**', (route) => route.abort())
  await page.getByRole('button', { name: 'Continue to CivitAI' }).click()
  await expect(page.getByText(/Update comfyui-mcp and connect again/)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Continue to CivitAI' })).toHaveCount(0)
})
