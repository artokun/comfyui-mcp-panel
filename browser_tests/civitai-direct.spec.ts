/**
 * CivitAI must not learn the address of this ComfyUI from the pictures, videos and public
 * reads of the CivitAI tab. The modules run in a small page of this file's own, so this
 * needs no ComfyUI:
 *
 *   PLAYWRIGHT_BASE_URL=http://127.0.0.1:9 npx playwright test civitai-direct
 */
import type { Page, Route } from '@playwright/test'
import { PIXEL, watchCivitaiHeaders } from './fixtures/civitai'
import { expect, test } from './fixtures/modulePage'

const CDN = 'https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA'
const CORS = { 'access-control-allow-origin': '*' }

/** Reads through the frame and says what came back. */
const read = (page: Page, kind: string, values: unknown) => page.evaluate(async ([kind, values]) => {
  const { civitaiDirect } = await import('/lib/civitai-direct.js' as string)
  try {
    const { status, type, bytes } = await civitaiDirect(kind, values)
    return { status, type, text: new TextDecoder().decode(bytes) }
  } catch (e: any) { return { code: e.code } }
}, [kind, values] as const)

test('the watch notices a request that names the page', async ({ page, context, host }) => {
  const naming = watchCivitaiHeaders(context, () => page.url())
  await context.route('https://civitai.red/**', (route) => route.fulfill({ headers: CORS, json: {} }))
  await context.route(`${CDN}/**`, (route) => route.fulfill({ headers: CORS, contentType: 'image/png', body: PIXEL }))
  await page.goto(host)
  await page.evaluate(async (cdn) => {
    await fetch('https://civitai.red/api/v1/images')
    await new Promise((done) => { const img = new Image(); img.onload = done; img.src = `${cdn}/a/width=450/x.jpeg` })
    const video = document.createElement('video')
    video.setAttribute('referrerpolicy', 'no-referrer') // means nothing on a video
    video.src = `${cdn}/a/width=450/x.mp4`
    await new Promise((done) => { video.onerror = done })
  }, CDN)
  expect(naming.filter((line) => line.includes('/api/v1/'))).toHaveLength(1)
  expect(naming.filter((line) => line.includes('.jpeg'))).toHaveLength(1)
  expect(naming.filter((line) => line.includes('.mp4')).length).toBeGreaterThan(0)
})

test('public reads, pictures and videos name no page', async ({ page, context, host }) => {
  const naming = watchCivitaiHeaders(context, () => page.url())
  const asked: { url: string, origin?: string }[] = []
  await context.route(/^https:\/\/(civitai\.red|image\.civitai\.com)\//, (route) => {
    asked.push({ url: route.request().url(), origin: route.request().headers().origin })
    return /\.jpeg$/.test(route.request().url())
      ? route.fulfill({ headers: CORS, contentType: 'image/png', body: PIXEL })
      : route.fulfill({ headers: CORS, contentType: 'video/mp4', body: '{"items":[]}' })
  })
  await page.goto(host)
  expect(await read(page, 'images', { query: [['limit', '1']] })).toMatchObject({ status: 200, text: '{"items":[]}' })
  expect(await read(page, 'model', { id: 7 })).toMatchObject({ status: 200 })
  expect(await read(page, 'download', { id: 9 })).toMatchObject({ status: 200 })
  const shown = await page.evaluate(async (cdn) => {
    const { showMedia } = await import('/lib/civitai-media.js' as string)
    const img = new Image()
    const video = document.createElement('video')
    document.body.append(img, video)
    const loaded = new Promise((done) => { img.onload = done })
    showMedia(img, `${cdn}/a/width=450/x.jpeg`)
    showMedia(video, `${cdn}/a/width=450/x.mp4`)
    await loaded
    while (!video.src) await new Promise((done) => setTimeout(done, 10))
    return { width: img.naturalWidth, src: video.src }
  }, CDN)
  expect(shown).toEqual({ width: 1, src: expect.stringMatching(/^blob:/) })
  expect(asked).toHaveLength(5)
  expect(asked.filter(({ url }) => !url.endsWith('.jpeg')).map(({ origin }) => origin)).toEqual(['null', 'null', 'null', 'null'])
  expect(naming).toEqual([])
})

test('a ComfyUI that allows no other sites is named as the reason', async ({ page, context, host }) => {
  // What ComfyUI sends when it was started with --disable-api-nodes.
  const policy = "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self'; connect-src 'self' data: blob:; frame-src 'self'; object-src 'self';"
  await context.route(host, async (route) => {
    const answer = await route.fetch()
    await route.fulfill({ response: answer, headers: { ...answer.headers(), 'content-security-policy': policy } })
  })
  let asked = 0
  await context.route('https://civitai.red/**', (route) => { asked++; return route.fulfill({ headers: CORS, json: {} }) })
  await page.goto(host)
  expect(await read(page, 'model', { id: 7 })).toEqual({ code: 'blocked' })
  expect(await read(page, 'download', { id: 7 })).toEqual({ code: 'blocked' })
  expect(asked).toBe(0)
})

test('the sign-in window names no page, and cannot reach this one', async ({ page, context, host }) => {
  const told: (string | undefined)[] = []
  await context.route('https://auth.civitai.com/**', (route) => {
    told.push(route.request().headers().referer)
    return route.fulfill({ contentType: 'text/html', body: '<p>CivitAI fixture</p>' })
  })
  await page.goto(host)
  await page.evaluate(async () => {
    const { signInWindow } = await import('/lib/civitai-login.js' as string)
    const button = document.createElement('button')
    let window: any
    button.onclick = () => {
      if (window) { window.show(); return }
      window = signInWindow('Opening')
      window.open()
      // The address arrives later, as from comfyui-mcp.
      setTimeout(() => window.location.replace('https://auth.civitai.com/api/auth/oauth/authorize'), 100)
    }
    document.body.append(button)
  })
  for (const count of [1, 2]) { // and the same sign-in in another window
    const opened = page.waitForEvent('popup')
    await page.locator('button').click()
    const popup = await opened
    await expect(popup.getByText('CivitAI fixture')).toBeVisible()
    expect(await popup.evaluate(() => [document.referrer, window.opener])).toEqual(['', null])
    expect(told).toEqual(Array(count).fill(undefined))
  }
})

test('a hover that ends first stops the video, and a finished one is freed', async ({ page, context, host }) => {
  const held: Route[] = []
  let hold = true
  await context.route(`${CDN}/**`, (route) => hold ? void held.push(route)
    : route.fulfill({ headers: CORS, contentType: 'video/mp4', body: 'x' }))
  await page.goto(host)
  await page.evaluate(async (address) => {
    const { showMedia, dropMedia } = await import('/lib/civitai-media.js' as string)
    const video = document.createElement('video')
    Object.assign(window, { video, dropMedia, again: () => showMedia(video, address) })
    showMedia(video, address)
  }, `${CDN}/a/width=450/x.mp4`)
  await expect.poll(() => held.length).toBe(1)
  const failed = page.waitForEvent('requestfailed')
  await page.evaluate(() => (window as any).dropMedia((window as any).video))
  expect((await failed).url()).toBe(`${CDN}/a/width=450/x.mp4`)
  expect(await page.evaluate(() => (window as any).video.src)).toBe('')

  hold = false
  await page.evaluate(() => (window as any).again())
  await expect.poll(() => page.evaluate(() => (window as any).video.src)).toMatch(/^blob:/)
  expect(await page.evaluate(async () => {
    const { video, dropMedia } = window as any
    const size = (await (await fetch(video.src)).blob()).size
    dropMedia(video)
    return [size, await fetch(video.src).then(() => 'kept', () => 'freed')]
  })).toEqual([1, 'freed'])
})

test('an address the browser may not read is told apart from no answer', async ({ page, context, host }) => {
  await context.route('https://civitai.red/api/download/models/**', (route) => /\/8$/.test(route.request().url())
    ? route.abort() : route.fulfill({ status: 307, headers: { location: 'https://civitai.red/login' } }))
  await context.route('https://civitai.red/login', (route) => route.fulfill({ contentType: 'text/html', body: 'login' }))
  await page.goto(host)
  expect(await read(page, 'download', { id: 7 })).toEqual({ code: 'redirected' })
  expect(await read(page, 'download', { id: 8 })).toEqual({ code: 'no_answer' })
})

test('a page that forbids the frame gets an error and no request', async ({ page, context, host }) => {
  test.setTimeout(30_000)
  const asked: string[] = []
  context.on('request', (request) => { if (request.url().includes('civitai.')) asked.push(request.url()) })
  await page.route(`${host}/`, (route) => route.fulfill({
    contentType: 'text/html', headers: { 'content-security-policy': "script-src 'self'" }, body: '<body></body>' }))
  await page.goto(host)
  // Loaded by address: this page allows no script of the test's own.
  const result = await page.evaluate(async () => {
    const { civitaiDirect } = await import('/lib/civitai-direct.js' as string)
    return civitaiDirect('model', { id: 7 }).catch((e: any) => ({ code: e.code, message: e.message }))
  })
  expect(result).toEqual({ code: 'frame', message: expect.stringContaining('nothing was requested') })
  expect(asked).toEqual([])
})
