import type { Page } from '@playwright/test'
import { MockBridge, type CivitaiFrame } from './fixtures/MockBridge'
import { PanelPage } from './fixtures/PanelPage'
import { stubPublicCivitai, trpc } from './fixtures/civitai'
import { test, expect, isolatePanelPage } from './fixtures/panelTest'
import { routeWorktreeSource } from './fixtures/worktreeSource'

const collectionKey = 'comfyui-mcp.civitai.likesCollection'
const click = (node: HTMLElement) => node.click()

// Hold individual answers until after logout so a fast bridge can't hide an
// account-change race.
async function browse(page: Page, panel: PanelPage, bridge: MockBridge, hold = '',
  session = { signedIn: true, offline: false }) {
  await routeWorktreeSource(page.context())
  await stubPublicCivitai(page)
  let release!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  const calls: string[] = []
  const answered: string[] = []
  const saves: unknown[] = []
  const signIn = { code: 'not_signed_in' }
  const answer = async ({ call: method = '', input }: CivitaiFrame) => {
    const authorized = session.signedIn
    calls.push(method)
    if (method === hold && calls.indexOf(method) === calls.length - 1) await blocked
    if (method === 'collection.upsert' && !authorized) return signIn
    if (method === 'collection.saveItem') {
      saves.push(input.json)
      if (!session.signedIn || hold === 'denied-save') return signIn
    }
    if (!authorized && method === 'reaction.toggle') return signIn
    if (method === 'image.getGenerationData') {
      if (!authorized || hold === 'denied') return signIn
      return trpc({ meta: { prompt: 'private prompt' } })
    }
    if (method === 'collection.getAllUser') return trpc([{ id: 81, name: 'Favorites' }])
    if (/^(reaction|collection)\./.test(method)) return trpc(null)
    const item = { id: 54, type: 'image', username: 'test', url: 'fixture', width: 240, height: 160, nsfwLevel: 1 }
    if (hold === 'more' && method === 'semanticImageSearch.search') {
      if (input.json.cursor) {
        await blocked
        return trpc({ items: [{ ...item, id: 94 }], nextCursor: null })
      }
      const items = Array.from({ length: 40 }, (_, i) => ({ ...item, id: 54 + i }))
      return trpc({ items, nextCursor: 'more' })
    }
    return trpc({ items: [item], nextCursor: null })
  }
  bridge.onCivitai(async frame => {
    if (frame.op === 'status') return session.offline ? { code: 'storage' } : { signed_in: session.signedIn }
    if (frame.op === 'signout') {
      session.signedIn = false
      return {}
    }
    const result = await answer(frame)
    setTimeout(() => answered.push(frame.call!), 0) // after the bridge sent it
    return result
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
  const answers = (method: string) => answered.filter(m => m === method).length
  const finish = async () => {
    const before = answers(hold)
    release()
    await expect.poll(() => answers(hold)).toBeGreaterThan(before)
    // Let the response handler run, including any second network write.
    await page.evaluate(() => new Promise<void>(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  }
  return { card, heart, count, answers, saves, logout, release, finish }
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
      await heart.evaluate(click)
      await expect.poll(() => fx.answers('reaction.toggle')).toBe(2)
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

test('a comfyui-mcp that connects while the tab is open is asked for the account again', async ({ page, panel, mockBridge }) => {
  const session = { signedIn: false, offline: true }
  await routeWorktreeSource(page.context())
  await stubPublicCivitai(page)
  mockBridge.onCivitai(({ op }) => {
    if (op !== 'status') return trpc({ items: [], nextCursor: null })
    return session.offline ? { code: 'storage' } : { signed_in: session.signedIn }
  })
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  await mockBridge.command('open_civitai', { tab: 'favorites', dock: true })
  // Nobody said "signed out", so neither does the tab.
  await expect(page.getByText(/could not read, save or remove the CivitAI sign-in/)).toBeVisible()
  await expect(page.getByText('Sign in to see your favorites.', { exact: true })).toHaveCount(0)
  session.offline = false
  mockBridge.disconnectClients()
  await expect(page.getByText('Sign in to see your favorites.', { exact: true })).toBeVisible({ timeout: 20_000 })
})

test('with an older comfyui-mcp the account sheet says so and offers no sign-in', async ({ page, panel, mockBridge }) => {
  await routeWorktreeSource(page.context())
  const asked = await stubPublicCivitai(page)
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  await mockBridge.command('open_civitai', { dock: true })
  await expect.poll(() => asked.some(url => url.startsWith('https://civitai.red/api/v1/'))).toBe(true)
  await page.waitForTimeout(6_000) // the panel waits 5 s for a receipt, once
  await page.getByTitle('CivitAI account', { exact: true }).first().evaluate(click)
  await expect(page.getByText(/update comfyui-mcp and connect again/)).toBeVisible({ timeout: 2_000 })
  await expect(page.getByRole('button', { name: 'Continue to CivitAI' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toHaveCount(0)
})
