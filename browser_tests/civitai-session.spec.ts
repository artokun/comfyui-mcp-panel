import type { Page, Route } from '@playwright/test'
import { MockBridge } from './fixtures/MockBridge'
import { PanelPage } from './fixtures/PanelPage'
import { test, expect, isolatePanelPage } from './fixtures/panelTest'
import { routeWorktreeSource } from './fixtures/worktreeSource'

const collectionKey = 'comfyui-mcp.civitai.likesCollection'
const click = (node: HTMLElement) => node.click()

// The production browser talks only to ComfyUI. Hold individual responses until
// after logout so a fast localhost server can't hide an account-change race.
async function browse(page: Page, panel: PanelPage, bridge: MockBridge, hold = '',
  session = { signedIn: true, offline: false }) {
  await routeWorktreeSource(page.context())
  let release!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  const calls: string[] = []
  const saves: unknown[] = []
  const json = (route: Route, value: unknown) =>
    route.fulfill({ json: { result: { data: { json: value } } } })
  await page.route('**/comfyui_mcp_panel/civitai/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (path.endsWith('/oauth/status')) return session.offline
      ? route.fulfill({ status: 503 })
      : route.fulfill({ json: { signed_in: session.signedIn } })
    if (path.endsWith('/oauth/logout')) {
      session.signedIn = false
      return route.fulfill({ json: { ok: true } })
    }
    if (!path.endsWith('/api')) return route.fulfill({ status: 204 })
    const method = new URL(request.postDataJSON().url).pathname.split('/').pop()!
    const authorized = session.signedIn
    calls.push(method)
    if (method === hold && calls.indexOf(method) === calls.length - 1) await blocked
    if (method === 'collection.upsert' && !authorized) {
      return route.fulfill({ status: 401, json: { error: 'Sign in' } })
    }
    if (method === 'collection.saveItem') {
      saves.push(request.postDataJSON().body.json)
      if (!session.signedIn || hold === 'denied-save') {
        return route.fulfill({ status: 401, json: { error: 'Sign in' } })
      }
    }
    if (!authorized && method === 'reaction.toggle') {
      return route.fulfill({ status: 401, json: { error: 'Sign in' } })
    }
    if (method === 'image.getGenerationData') {
      if (!authorized || hold === 'denied') return route.fulfill({ status: 401, json: { error: 'Sign in' } })
      return json(route, { meta: { prompt: 'private prompt' } })
    }
    if (method === 'collection.getAllUser') return json(route, [{ id: 81, name: 'Favorites' }])
    if (request.postDataJSON().method === 'POST') return json(route, null)
    const item = { id: 54, type: 'image', username: 'test', url: 'fixture', width: 240, height: 160, nsfwLevel: 1 }
    if (hold === 'more' && method === 'semanticImageSearch.search') {
      const params = new URL(request.postDataJSON().url).searchParams
      if (JSON.parse(params.get('input')!).json.cursor) {
        await blocked
        return json(route, { items: [{ ...item, id: 94 }], nextCursor: null })
      }
      const items = Array.from({ length: 40 }, (_, i) => ({ ...item, id: 54 + i }))
      return json(route, { items, nextCursor: 'more' })
    }
    return json(route, { items: [item], nextCursor: null })
  })
  await panel.goto()
  await panel.setBridgeUrl(bridge.url)
  await panel.openSidebar()
  await panel.connect()
  await bridge.command('open_civitai', { query: 'test', dock: true })
  const card = page.locator('.cmcp-cv-card[data-id="54"]').first()
  const heart = card.locator('.cmcp-cv-cardlike')
  await expect(heart).toHaveAttribute('title', 'Like on CivitAI')
  const logout = async () => {
    await page.getByTitle('CivitAI account', { exact: true }).first().evaluate(click)
    await page.getByRole('button', { name: 'Sign out', exact: true }).click()
    await expect(page.getByText('Signed out of CivitAI.', { exact: true })).toBeVisible()
  }
  const count = (method: string) => calls.filter(m => m === method).length
  const finish = async () => {
    const response = page.waitForResponse(r => r.url().endsWith('/civitai/api') &&
      r.request().postDataJSON().url.includes(hold))
    release()
    await (await response).finished()
    // Let the response handler run, including any second network write.
    await page.evaluate(() => new Promise<void>(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  }
  return { card, heart, count, saves, logout, release, finish }
}

test('opening the final post once fetches generation data once', async ({ page, panel, mockBridge }) => {
  const { card, count } = await browse(page, panel, mockBridge)
  await card.evaluate(click)
  await expect(page.locator('.cmcp-cv-lb-prompt')).toHaveText('private prompt')
  await page.keyboard.press('Escape')
  await card.evaluate(click)
  await expect(page.locator('.cmcp-cv-lb-prompt')).toHaveText('private prompt')
  expect(count('image.getGenerationData')).toBe(1)
})

test('logout clears cached generation data and painted hearts', async ({ page, panel, mockBridge }) => {
  const { card, heart, logout } = await browse(page, panel, mockBridge)
  await heart.evaluate(click)
  await expect(heart).toHaveClass(/\bon\b/)
  await card.evaluate(click)
  await expect(page.locator('.cmcp-cv-lb-prompt')).toHaveText('private prompt')
  await page.keyboard.press('Escape')
  await logout()
  await card.evaluate(click)
  await expect(page.locator('.cmcp-cv-lb-muted').filter({ hasText: 'No generation data' })).toBeVisible()
  await expect(page.locator('.cmcp-cv-lb-prompt')).toHaveCount(0)
  await expect(heart).not.toHaveClass(/\bon\b/)
  await expect(heart).toHaveAttribute('title', 'Sign in to CivitAI to like')
})

test('generation data arriving after logout cannot refill the cache', async ({ page, panel, mockBridge }) => {
  const method = 'image.getGenerationData'
  const fx = await browse(page, panel, mockBridge, method)
  try {
    await fx.card.evaluate(click)
    await expect.poll(() => fx.count(method)).toBeGreaterThan(0)
    await page.keyboard.press('Escape')
    await fx.logout()
    await fx.finish()
    await fx.card.evaluate(click)
    await expect(page.locator('.cmcp-cv-lb-muted').filter({ hasText: 'No generation data' })).toBeVisible()
    await expect(page.locator('.cmcp-cv-lb-prompt')).toHaveCount(0)
  } finally { fx.release() }
})

for (const logout of [false, true]) {
  test(`slow Favorites writes ${logout ? 'stop at logout' : 'follow Like then Unlike in order'}`, async ({ page, panel, mockBridge }) => {
    const fx = await browse(page, panel, mockBridge, 'collection.saveItem')
    try {
      await page.evaluate(key => localStorage.setItem(key, JSON.stringify({ id: 81, name: 'Favorites' })), collectionKey)
      await fx.heart.evaluate(click)
      await expect.poll(() => fx.count('collection.saveItem')).toBe(1)
      await fx.card.evaluate(click)
      const heart = page.locator('.cmcp-cv-lb .cmcp-cv-like')
      await expect(heart).toHaveClass(/\bon\b/)
      const unlike = page.waitForResponse(r => r.url().endsWith('/civitai/api') &&
        r.request().postDataJSON().url.endsWith('/reaction.toggle'))
      await heart.evaluate(click)
      await (await unlike).finished()
      await expect(heart).not.toHaveClass(/\bon\b/)
      if (logout) {
        await page.keyboard.press('Escape')
        await fx.logout()
      }
      await fx.finish()
      const added = { imageId: 54, type: 'Image', collections: [{ collectionId: 81 }] }
      const removed = { imageId: 54, type: 'Image', collections: [], removeFromCollectionIds: [81] }
      await expect.poll(() => fx.saves).toEqual(logout ? [added] : [added, removed])
      expect(fx.count('reaction.toggle')).toBe(2)
      expect(fx.count('collection.saveItem')).toBe(logout ? 1 : 2)
      await expect(fx.heart).not.toHaveClass(/\bon\b/)
    } finally { fx.release() }
  })
}

for (const expired of [false, true]) {
  test(`denied collection update preserves Like unless the session expired (${expired})`, async ({ page, panel, mockBridge }) => {
    const session = { signedIn: true, offline: false }
    const fx = await browse(page, panel, mockBridge, expired ? 'collection.saveItem' : 'denied-save', session)
    try {
      await page.evaluate(key => localStorage.setItem(key, JSON.stringify({ id: 81, name: 'Favorites' })), collectionKey)
      await fx.heart.evaluate(click)
      await expect.poll(() => fx.count('collection.saveItem')).toBe(1)
      if (expired) {
        session.signedIn = false
        await fx.finish()
        await expect(fx.heart).toHaveAttribute('title', 'Sign in to CivitAI to like')
        await expect(fx.heart).not.toHaveClass(/\bon\b/)
        expect(await page.evaluate(key => localStorage.getItem(key), collectionKey)).toBeNull()
      } else {
        await expect(page.getByText(/Couldn't update collection/)).toBeVisible()
        await expect(fx.heart).toHaveClass(/\bon\b/)
      }
      expect(fx.count('collection.saveItem')).toBe(1)
      expect(fx.count('reaction.toggle')).toBe(1)
    } finally { fx.release() }
  })
}

test('expiry when creating Favorites clears the account without repeating the write', async ({ page, panel, mockBridge }) => {
  const session = { signedIn: true, offline: false }
  const fx = await browse(page, panel, mockBridge, '', session)
  await page.getByTitle('CivitAI account', { exact: true }).first().evaluate(click)
  const create = page.getByRole('button', { name: '+ New…', exact: true })
  await expect(create).toBeVisible()
  session.signedIn = false
  page.once('dialog', dialog => dialog.accept('Favorites'))
  await create.evaluate(click)
  await expect.poll(() => fx.count('collection.upsert')).toBe(1)
  await expect(fx.heart).toHaveAttribute('title', 'Sign in to CivitAI to like')
  await expect(create).toHaveCount(0)
  expect(await page.evaluate(key => localStorage.getItem(key), collectionKey)).toBeNull()
  expect(fx.count('collection.upsert')).toBe(1)
})

test('a late Like cannot write to a collection after logout', async ({ page, panel, mockBridge }) => {
  const fx = await browse(page, panel, mockBridge, 'reaction.toggle')
  try {
    await page.evaluate(key => localStorage.setItem(key, JSON.stringify({ id: 81, name: 'Favorites' })), collectionKey)
    await fx.heart.evaluate(click)
    await expect.poll(() => fx.count('reaction.toggle')).toBe(1)
    await fx.logout()
    const old = await page.evaluate(key => localStorage.getItem(key), collectionKey)
    // Another login can already have picked a different collection by now.
    await page.evaluate(key => localStorage.setItem(key, JSON.stringify({ id: 99, name: 'New' })), collectionKey)
    await fx.finish()
    expect(fx.count('collection.saveItem')).toBe(0)
    expect(fx.count('reaction.toggle')).toBe(1)
    expect(old).toBeNull()
    await expect(fx.heart).not.toHaveClass(/\bon\b/)
  } finally { fx.release() }
})

test('logout removes private Favorites and reloads the signed-out view', async ({ page, panel, mockBridge }) => {
  const fx = await browse(page, panel, mockBridge)
  await page.locator('.cmcp-cv-tab').filter({ hasText: 'Favorites' }).evaluate(click)
  await expect(fx.heart).toHaveClass(/\bon\b/)
  await fx.logout()
  await expect(page.getByText('Sign in to see your favorites.', { exact: true })).toBeVisible()
  await expect(fx.card).toHaveCount(0)
  expect(await page.evaluate(key => localStorage.getItem(key), collectionKey)).toBeNull()
})

test('logout in one ComfyUI tab clears an open prompt in another tab', async ({
  page, panel, mockBridge, context
}) => {
  const session = { signedIn: true, offline: false }
  const first = await browse(page, panel, mockBridge, '', session)
  await first.card.evaluate(click)
  await expect(page.locator('.cmcp-cv-lb-prompt')).toHaveText('private prompt')
  const other = await context.newPage()
  await isolatePanelPage(other)
  const bridge = await new MockBridge().start()
  try {
    const second = await browse(other, new PanelPage(other), bridge, '', session)
    await second.logout()
    await expect(page.locator('.cmcp-cv-lb-prompt')).toHaveCount(0)
    await expect(first.heart).toHaveAttribute('title', 'Sign in to CivitAI to like')
    await first.card.evaluate(click)
    await expect(page.locator('.cmcp-cv-lb-muted').filter({ hasText: 'No generation data' })).toBeVisible()
  } finally {
    await other.close()
    await bridge.close()
  }
})

for (const challenge of ['prompt', 'Like']) {
  test(`confirmed CivitAI expiry after a rejected ${challenge} clears both tabs`, async ({
    page, panel, mockBridge, context
  }) => {
    const session = { signedIn: true, offline: false }
    const first = await browse(page, panel, mockBridge, '', session)
    await first.card.evaluate(click)
    await expect(page.locator('.cmcp-cv-lb-prompt')).toHaveText('private prompt')
    const other = await context.newPage()
    await isolatePanelPage(other)
    const bridge = await new MockBridge().start()
    try {
      const second = await browse(other, new PanelPage(other), bridge, '', session)
      session.signedIn = false
      await (challenge === 'prompt' ? second.card : second.heart).evaluate(click)
      await expect(page.locator('.cmcp-cv-lb-prompt')).toHaveCount(0)
      await expect(second.heart).toHaveAttribute('title', 'Sign in to CivitAI to like')
      await expect(first.heart).toHaveAttribute('title', 'Sign in to CivitAI to like')
      await first.card.evaluate(click)
      await expect(page.locator('.cmcp-cv-lb-muted').filter({ hasText: 'No generation data' })).toBeVisible()
      expect(first.count('image.getGenerationData')).toBe(2)
      expect(second.count('reaction.toggle')).toBe(challenge === 'Like' ? 1 : 0)
      expect(second.count('image.getGenerationData')).toBe(challenge === 'prompt' ? 1 : 0)
    } finally {
      await other.close()
      await bridge.close()
    }
  })
}

for (const offline of [false, true]) {
  test(`a denied prompt keeps the account when status is ${offline ? 'offline' : 'signed in'}`, async ({
    page, panel, mockBridge
  }) => {
    const session = { signedIn: true, offline: false }
    const fx = await browse(page, panel, mockBridge, 'denied', session)
    session.offline = offline
    await fx.card.evaluate(click)
    await expect(page.locator('.cmcp-cv-lb-muted').filter({ hasText: 'No generation data' })).toBeVisible()
    await expect(fx.heart).toHaveAttribute('title', 'Like on CivitAI')
    expect(fx.count('image.getGenerationData')).toBe(1)
  })
}

test('late Favorites discovery cannot restore an old collection after logout', async ({ page, panel, mockBridge }) => {
  const method = 'collection.getAllUser'
  const fx = await browse(page, panel, mockBridge, method)
  try {
    await page.locator('.cmcp-cv-tab').filter({ hasText: 'Favorites' }).evaluate(click)
    await expect.poll(() => fx.count(method)).toBe(1)
    await fx.logout()
    await fx.finish()
    expect(await page.evaluate(key => localStorage.getItem(key), collectionKey)).toBeNull()
    expect(fx.count('image.getInfinite')).toBe(0)
  } finally { fx.release() }
})

test('a temporary status error preserves the selected collection and normal Like', async ({ page, panel, mockBridge }) => {
  const session = { signedIn: true, offline: false }
  const fx = await browse(page, panel, mockBridge, '', session)
  await page.evaluate(key => localStorage.setItem(key, JSON.stringify({ id: 81, name: 'Favorites' })), collectionKey)
  session.offline = true
  await page.getByTitle('CivitAI account', { exact: true }).first().evaluate(click)
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible()
  await page.locator('.cmcp-cv-overlay .cmcp-modal > .cmcp-cv-iconbtn').last().evaluate(click)
  session.offline = false
  await fx.heart.evaluate(click)
  await expect.poll(() => fx.count('collection.saveItem')).toBe(1)
  expect(fx.count('reaction.toggle')).toBe(1)
  await expect(fx.heart).toHaveClass(/\bon\b/)
})

test('the next page updates the counter without replacing open media', async ({ page, panel, mockBridge }) => {
  const fx = await browse(page, panel, mockBridge, 'more')
  try {
    await page.locator('.cmcp-cv-card[data-id="93"]').first().evaluate(click)
    const count = page.locator('.cmcp-cv-lb-muted').first()
    await expect(count).toContainText('40 / 40+')
    await expect(page.locator('.cmcp-cv-lb-prompt')).toHaveText('private prompt')
    const media = page.locator('.cmcp-cv-lb-stage img')
    await media.evaluate(node => node.setAttribute('data-original', 'true'))
    fx.release()
    await expect(count).toContainText('40 / 41')
    await expect(media).toHaveAttribute('data-original', 'true')
    await page.keyboard.press('ArrowRight')
    await expect(count).toContainText('41 / 41')
    await expect.poll(() => fx.count('image.getGenerationData')).toBe(2)
  } finally { fx.release() }
})

// Exercise the real chat delivery boundary. Neither the media nor the
// upload leaves Playwright, and the receiving bridge is local to this test.
for (const logout of [false, true]) {
  test(logout ? 'a pending share cannot send private settings after logout'
    : 'sharing a post delivers its image and generation settings once',
  async ({ page, panel, mockBridge }) => {
    const fx = await browse(page, panel, mockBridge)
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    let uploads = 0
    await page.route('**/civitai/media*', route => route.fulfill({
      contentType: 'image/png',
      body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
    }))
    await page.route('**/upload/image', async route => {
      uploads++
      await blocked
      return route.fulfill({ json: { name: 'fixture.png', type: 'input' } })
    })
    try {
      await fx.card.evaluate(click)
      await expect(page.locator('.cmcp-cv-lb-prompt')).toHaveText('private prompt')
      await page.getByRole('button', { name: 'Share with agent', exact: true }).click()
      await expect.poll(() => uploads).toBe(1)
      if (logout) {
        await page.keyboard.press('Escape')
        await fx.logout()
        const uploaded = page.waitForResponse('**/upload/image')
        release()
        await (await uploaded).finished()
        await fx.card.evaluate(click)
        await expect(page.locator('.cmcp-cv-lb-muted').filter({ hasText: 'No generation data' })).toBeVisible()
        expect(mockBridge.receivedCount).toBe(0)
      } else {
        const message = mockBridge.waitForUserMessage()
        release()
        const sent = await message
        expect(sent.text).toContain('private prompt')
        expect(sent.images).toEqual([expect.objectContaining({ filename: 'fixture.png' })])
        expect(mockBridge.receivedCount).toBe(1)
      }
    } finally { release() }
  })
}
