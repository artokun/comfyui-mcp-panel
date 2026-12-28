/**
 * Which pictures and videos in an agent's reply load by themselves: this ComfyUI's own
 * files and CivitAI's pictures and videos. One from any other address is a link.
 */
import type { Page } from '@playwright/test'

import { watchCivitaiHeaders } from './fixtures/civitai'
import { expect, test } from './fixtures/panelTest'
import { COMFY_BASE_URL } from './global-workflow-litter'

const HERE = COMFY_BASE_URL.replace(/\/$/, '')
const POD = 'https://abc123-8188.proxy.example'
const LAN = `http://comfy.test:${new URL(HERE).port}`
const FOREIGN = 'https://pictures.example'
const CDN = 'https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/0a1b2c3d-1111-2222-3333-444455556666'
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==', 'base64')

test.use({
  // The config's own rule, which keeps real agents out of reach, stays in.
  launchOptions: async ({ launchOptions }, use) => use({
    ...launchOptions,
    args: (launchOptions.args ?? []).map((arg) => arg.replace(/^(--host-resolver-rules=.*)$/, '$1,MAP comfy.test 127.0.0.1'))
  })
})

/** A picture and a video that this ComfyUI really made. */
async function results() {
  const prompt = {
    1: { class_type: 'EmptyImage', inputs: { width: 64, height: 64, batch_size: 4, color: 255 } },
    2: { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: 'reply/picture' } },
    3: { class_type: 'SaveWEBM', inputs: { images: ['1', 0], filename_prefix: 'reply/clip', codec: 'vp9', fps: 4, crf: 40 } }
  }
  const sent = await fetch(`${HERE}/prompt`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt }) })
  const { prompt_id: id } = await sent.json()
  let outputs: Record<string, any> = {}
  await expect.poll(async () => {
    outputs = (await (await fetch(`${HERE}/history/${id}`)).json())[id]?.outputs ?? {}
    return Object.keys(outputs).length
  }, { timeout: 60_000 }).toBe(2)
  const view = (node: string) => `/view?${new URLSearchParams(outputs[node].images[0])}`
  return { picture: view('2'), video: view('3') }
}

/** Serves the page under another address: a pod's https one, or one on the network. */
async function servedAs(base: string, page: Page) {
  if (base === POD) await page.context().grantPermissions(['local-network-access']) // else Chrome asks before it dials
  // The browser finds the name on the network by itself; only the fixture's own fetch can't.
  await page.route(base === POD ? `${base}/**` : /\/api\/settings$/, async (route) => {
    const real = await route.fetch({ url: route.request().url().replace(base, HERE) }).catch(() => null)
    if (!real) return route.abort()
    if (!/\/api\/settings$/.test(route.request().url()) || route.request().method() !== 'GET') return route.fulfill({ response: real })
    const json = Object.fromEntries(Object.entries(await real.json()).filter(([k]) => !k.startsWith('comfyui-mcp.')))
    return route.fulfill({ json: { ...json, 'comfyui-mcp.autostartMcp': false } })
  })
  await page.route('**/comfyui_mcp_panel/status*', (route) => route.fulfill({ json: { running: false } }))
  await page.route('**/comfyui_mcp_panel/bridge_url*', (route) => route.fulfill({ json: { url: null } }))
}

for (const [where, base] of [['this computer', HERE], ['the network', LAN], ['a pod', POD]] as const) {
  test.describe(`ComfyUI on ${where}`, () => {
    test.use({ baseURL: base })
    test.afterEach(({ page }) => page.unrouteAll({ behavior: 'ignoreErrors' }))

    test('own results, CivitAI pictures and attached files load; a foreign picture is a link', async ({ context, page, panel, mockBridge }) => {
      const made = await results()
      const clip = Buffer.from(await (await fetch(`${HERE}${made.video}`)).arrayBuffer())
      const foreign: { url: string, headers: Record<string, string> }[] = []
      await context.route(`${FOREIGN}/**`, async (route) => {
        foreign.push({ url: route.request().url(), headers: await route.request().allHeaders() })
        await route.fulfill({ contentType: 'text/html', body: '<title>foreign</title>' })
      })
      const cdn: string[] = []
      const naming = watchCivitaiHeaders(context, () => page.url())
      await context.route('https://image.civitai.com/**', (route) => {
        cdn.push(route.request().url())
        return route.fulfill({
          headers: { 'access-control-allow-origin': '*' },
          ...(/\.mp4$/.test(route.request().url()) ? { contentType: 'video/webm', body: clip } : { contentType: 'image/png', body: PNG })
        })
      })
      if (base !== HERE) await servedAs(base, page)
      await panel.goto()
      await panel.setBridgeUrl(mockBridge.url)
      await panel.openSidebar()
      await panel.connect()

      await panel.root.locator('input[type="file"][multiple]').first().setInputFiles({ name: 'attached.png', mimeType: 'image/png', buffer: PNG })
      await expect(panel.root.locator('.cmcp-attach-chip')).toBeVisible()
      const received = mockBridge.waitForUserMessage()
      await panel.composerInput.press('End')
      await panel.composerInput.pressSequentially('look')
      await panel.composerInput.press('Enter')
      const sent = await received
      const file = JSON.stringify(sent).match(/attached[^"\\/&]*?\.png/)![0]

      mockBridge.say([
        'Pictures:',
        `![result](${made.picture})`,
        `![full address](${base}/api${made.picture})`,
        `<video controls src="${made.video}"></video>`,
        '![civitai](/comfyui_mcp_panel/civitai/media?uuid=a)', // how an older chat names it
        `<video muted src="${CDN}/original=true/cat.mp4"></video>`,
        `![attached](/view?filename=${encodeURIComponent(file)}&type=input)`,
        `![civitai cdn](${CDN}/width=450/cat.jpeg)`,
        `![gone](${FOREIGN}/view?filename=gone.png&type=output)`,
        `![a cat](${FOREIGN}/cat.png)`,
        `<video src="${FOREIGN}/cat.mp4" poster="${FOREIGN}/poster.png"></video>`
      ].join('\n\n'))
      const reply = panel.agentBubbles.filter({ hasText: 'Pictures:' })
      for (const alt of ['result', 'full address', 'civitai', 'civitai cdn', 'attached']) {
        const img = reply.locator(`img[alt="${alt}"]`)
        await expect(img, alt).toBeVisible()
        await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth), { message: alt }).toBeGreaterThan(0)
      }
      await expect.poll(() => reply.locator('video[controls]').evaluate((el: HTMLVideoElement) => el.videoWidth)).toBe(64)

      const link = reply.getByRole('link', { name: 'a cat' })
      await expect(link).toHaveAttribute('href', `${FOREIGN}/cat.png`)
      await expect(reply.getByRole('link', { name: `${FOREIGN}/cat.mp4` })).toBeVisible()
      await expect(reply.getByRole('link', { name: 'gone' })).toHaveAttribute('href', `${FOREIGN}/view?filename=gone.png&type=output`)
      const clipHere = reply.locator('video[muted]')
      await clipHere.scrollIntoViewIfNeeded()
      await expect.poll(() => clipHere.evaluate((el: HTMLVideoElement) => el.videoWidth)).toBe(64)
      expect(await clipHere.evaluate((el: HTMLVideoElement) => el.src)).toMatch(/^blob:/)
      await page.waitForTimeout(1000)
      expect(new Set(cdn)).toEqual(new Set([
        `${CDN.replace(/[^/]+$/, 'a')}/width=450/x.jpeg`, `${CDN}/width=450/x.jpeg`, `${CDN}/original=true/x.mp4`]))
      expect(naming, 'CivitAI does not learn where this ComfyUI is').toEqual([])
      expect(foreign, 'nothing is loaded before the click').toEqual([])

      const opened = context.waitForEvent('page')
      await link.click()
      const tab = await opened
      await tab.waitForLoadState()
      expect(tab.url()).toBe(`${FOREIGN}/cat.png`)
      expect(await tab.evaluate(() => [document.referrer, window.opener])).toEqual(['', null])
      expect(new URL(page.url()).origin).toBe(base)
      expect(foreign[0].url).toBe(`${FOREIGN}/cat.png`)
      for (const { url, headers } of foreign) {
        const told = JSON.stringify([url, headers])
        for (const own of [new URL(base).host, new URL(HERE).host, 'referer']) expect(told).not.toContain(own)
      }
    })
  })
}

const LOCALHOST = HERE.replace('127.0.0.1', 'localhost')
for (const base of new Set([HERE, LOCALHOST, LAN, POD])) {
  test.describe(`page open at ${base.replace(/:\d+$/, '')}`, () => {
    test.use({ baseURL: base })
    test.afterEach(({ page }) => page.unrouteAll({ behavior: 'ignoreErrors' }))

    test('a result loads from the page, whichever address the agent wrote', async ({ context, page, panel, mockBridge }) => {
      const made = await results()
      const elsewhere: string[] = []
      context.on('request', (request) => {
        if (/\/view\?/.test(request.url()) && new URL(request.url()).origin !== base) elsewhere.push(request.url())
      })
      if (base === LAN || base === POD) await servedAs(base, page)
      await panel.goto()
      await panel.setBridgeUrl(mockBridge.url)
      await panel.openSidebar()
      await panel.connect()
      const written = [HERE, LOCALHOST, LAN, POD, 'http://192.168.1.9:8188', 'http://127.0.0.1:8188']
      mockBridge.say(['Pictures:', ...written.flatMap((from, i) => [`![view${i}](${from}${made.picture})`, `![api${i}](${from}/api${made.picture})`]),
        `<video controls src="${LAN}${made.video}"></video>`].join('\n\n'))
      const reply = panel.agentBubbles.filter({ hasText: 'Pictures:' })
      for (const alt of written.flatMap((_, i) => [`view${i}`, `api${i}`])) {
        const img = reply.locator(`img[alt="${alt}"]`)
        await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth), { message: alt }).toBe(64)
      }
      await expect.poll(() => reply.locator('video').evaluate((el: HTMLVideoElement) => el.videoWidth)).toBe(64)
      expect(elsewhere).toEqual([])
    })
  })
}
