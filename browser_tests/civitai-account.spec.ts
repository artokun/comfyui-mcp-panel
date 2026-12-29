/**
 * What the CivitAI tab says about the account when comfyui-mcp can or cannot be asked.
 * The tab runs alone in a small page, so this needs no ComfyUI:
 *
 *   PLAYWRIGHT_BASE_URL=http://127.0.0.1:9 npx playwright test civitai-account
 */
import type { Page } from '@playwright/test'
import { PIXEL, stubPublicCivitai, watchCivitaiHeaders } from './fixtures/civitai'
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
        return { signed_in: bridge.status, ...(bridge.status ? {} : { never: (window as any).never === true }) }
      },
      civitaiFile: () => Promise.reject(Object.assign(new Error('no file'), { code: (window as any).fileCode ?? 'no_token' }))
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
  ['unsupported', /update comfyui-mcp and connect again/],
  ['disabled', /CivitAI is switched off in comfyui-mcp/],
  ['other_comfyui', /works with another ComfyUI/]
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
  await expect(page.getByText(/could not use the folder ~\/\.comfyui-mcp/)).toBeVisible()
  const signedOut = page.getByText('Sign in to see your favorites.', { exact: true })
  await expect(signedOut).toHaveCount(0)
  await connect(page, false)
  await expect(signedOut).toBeVisible()
  await connect(page, true)
  await expect(signedOut).toHaveCount(0)
  await account(page)
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible()
})

test('someone who was signed in before comfyui-mcp kept the sign-in is told once', async ({ page, host }) => {
  const line = page.getByText('Sign in to CivitAI again. The sign-in is now kept by ComfyUI-MCP.')
  const visit = async (never: boolean, collection: boolean) => {
    await page.goto(host)
    await page.evaluate((collection) => {
      if (collection) localStorage.setItem('comfyui-mcp.civitai.likesCollection', '{"id":5,"name":"Likes"}')
      else localStorage.removeItem('comfyui-mcp.civitai.likesCollection')
    }, collection)
    await page.addInitScript((never) => { (window as any).never = never }, never)
    await open(page, host, false)
    await expect.poll(() => page.evaluate(() => (window as any).bridge.ops)).toContain('status')
    await page.waitForTimeout(200)
  }
  await visit(true, false) // never signed in here
  await expect(line).toHaveCount(0)
  await visit(false, true) // comfyui-mcp had a sign-in already
  await expect(line).toHaveCount(0)
  await visit(true, true)
  await expect(line).toBeVisible()
  await page.locator('[role=status]').filter({ has: line }).getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('button', { name: 'Continue to CivitAI' })).toBeVisible()
  await connect(page, true)
  await expect(line).toHaveCount(0)
  await visit(true, true) // once
  await expect(line).toHaveCount(0)
})

test('a sheet that is open when the answer changes is replaced', async ({ page, host }) => {
  await open(page, host, false)
  await account(page)
  await expect(page.getByRole('button', { name: 'Continue to CivitAI' })).toBeVisible()
  await expect(page.getByText(/Everyone who opens ComfyUI at this address with this comfyui-mcp shares it/)).toBeVisible()
  await page.evaluate(() => { (window as any).bridge.status = 'unsupported' })
  await page.context().route('https://auth.civitai.com/**', (route) => route.abort())
  await page.getByRole('button', { name: 'Continue to CivitAI' }).click()
  await expect(page.getByText(/update comfyui-mcp and connect again/)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Continue to CivitAI' })).toHaveCount(0)
})

for (const [status, sentence, fileCode] of [
  [false, /Sign in to CivitAI \(the account/],
  // A token is saved, so adding one is no advice.
  [false, /Sign in to CivitAI on this tab .* used only with the ComfyUI that comfyui-mcp started with/, 'token_withheld'],
  [true, /refused this download with your sign-in\. The file may need early access/, 'signin_refused'],
  // An older comfyui-mcp has no sign-in to send the user to.
  ['unsupported', /Connect an up-to-date comfyui-mcp, then try again/],
  ['other_comfyui', /Open the CivitAI tab in that ComfyUI/]
] as [string | boolean, RegExp, string?][]) {
  test(`a workflow file that nobody could get names the way that works (${status}${fileCode ? `, ${fileCode}` : ''})`, async ({ page, host }) => {
    const headers = { 'access-control-allow-origin': '*' }
    const file = { name: 'flow.json', sizeKB: 1, type: 'Archive', metadata: {} }
    const picture = { url: 'https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/00000000-0000-4000-8000-000000000000/width=450/x.jpeg', type: 'image', nsfwLevel: 1 }
    const model = { id: 7, name: 'A flow', type: 'Workflows', modelVersions: [{ id: 9, name: 'v1', files: [file], images: [picture] }] }
    await open(page, host, status)
    await page.evaluate((code) => { (window as any).fileCode = code }, fileCode)
    await page.route('https://image.civitai.com/**', (route) => route.fulfill({ headers, contentType: 'image/png', body: PIXEL }))
    await page.route(/civitai\.red\/api\/v1\/models\?/, (route) => route.fulfill({ headers, json: { items: [model], metadata: {} } }))
    await page.route(/civitai\.red\/api\/v1\/models\/7/, (route) => route.fulfill({ headers, json: model }))
    await page.route(/civitai\.red\/api\/download\//, (route) => route.abort())
    await page.locator('.cmcp-cv-tab').filter({ hasText: 'Workflows' }).click()
    await page.locator('.cmcp-cv-card[data-id="7"]').click()
    await page.getByRole('button', { name: /onto canvas/ }).first().click()
    await expect(page.getByText(sentence).first()).toBeVisible()
    if (fileCode) await expect(page.getByText(/add your CivitAI token/)).toHaveCount(0)
    if (fileCode === 'signin_refused') await expect(page.getByText(/CivitAI token/)).toHaveCount(0)
  })
}

test('no request of the tab names the page it came from', async ({ page, context, host }) => {
  const naming = watchCivitaiHeaders(context, () => page.url())
  const asked = await open(page, host, false)
  const media = 'https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/00000000-0000-4000-8000-000000000000/width=450/x.jpeg'
  const headers = { 'access-control-allow-origin': '*' }
  await page.route(/civitai\.red\/api\/v1\/models\?/, (route) => {
    asked.push(route.request().url())
    return route.fulfill({ headers, json: { items: [{ id: 7, name: 'A LoRA', type: 'LORA', modelVersions: [{ id: 9, name: 'v1', files: [], images: [{ url: media, type: 'image', nsfwLevel: 1 }] }] }], metadata: {} } })
  })
  for (const tab of ['Images', 'Videos', 'LoRAs', 'Workflows']) {
    const before = asked.length
    await page.locator('.cmcp-cv-tab').filter({ hasText: tab }).click()
    if (tab !== 'Images') await expect.poll(() => asked.length).toBeGreaterThan(before)
  }
  await expect.poll(() => asked.some((url) => url.startsWith('https://image.civitai.com/'))).toBe(true)
  expect(naming).toEqual([])
})
