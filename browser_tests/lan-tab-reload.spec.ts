import { test, expect, type Page } from '@playwright/test'
import { routeWorktreeSource } from './fixtures/worktreeSource'

// A routed, non-loopback HTTP origin gives Chromium the same APIs as a LAN
// ComfyUI without running a LAN listener or sending anything to the network.
const host = 'http://panel.test/'
const boot = `<!doctype html><script type="module">
  import { createRestartTabIdentity } from '/extensions/test/js/lib/restart-tab-identity.js'
  const randomUUID = () => Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-')
  const create = (storage) => createRestartTabIdentity({ storage, randomUUID })
  const raw = sessionStorage.getItem('comfyui-mcp.panel.reload.v1')
  const identity = create(sessionStorage)
  window.id = await identity.resolve()
  window.again = await identity.resolve()
  window.ticket = raw
  window.claim = (text) => create({ getItem: () => text, removeItem() {} }).resolve()
</script>`

async function id(page: Page) {
  await page.waitForFunction(() => (window as any).again)
  const data = await page.evaluate(() => {
    const w = window as any
    return [w.id, w.again, w.isSecureContext, typeof navigator.locks]
  })
  expect(data).toEqual([expect.any(String), data[0], false, 'undefined'])
  return data[0] as string
}

test.beforeEach(async ({ context }) => {
  await context.route(host + '**', route => route.fulfill({ body: boot, contentType: 'text/html' }))
  await routeWorktreeSource(context)
})

test('a real HTTP reload retains its route while a copied session gets a different route', async ({ page }) => {
  await page.goto(host)
  const original = await id(page)
  await page.evaluate(() => {
    sessionStorage.setItem('comfyui-mcp.panel.tabSessionId', 'copied')
    window.dispatchEvent(new PageTransitionEvent('pagehide'))
  })
  expect(await page.evaluate(() => sessionStorage.getItem('comfyui-mcp.panel.reload.v1'))).toBeNull()

  const popup = page.waitForEvent('popup')
  await page.evaluate(() => { window.open(location.href) })
  const copy = await popup
  const second = await id(copy)
  expect(await copy.evaluate(() => sessionStorage.getItem('comfyui-mcp.panel.tabSessionId'))).toBe('copied')
  expect(second).not.toBe('copied')
  expect(second).not.toBe(original)
  await Promise.all([page.reload(), copy.reload()])
  expect(await id(page)).toBe(original)
  expect(await id(copy)).toBe(second)
  const replay = await page.evaluate(() => (window as any).claim((window as any).ticket))
  expect(replay).not.toBe(original)
  await page.goto(host + 'elsewhere')
  expect(await id(page)).not.toBe(original)
})

test('two consumers of a single reload can recover the prior ID at most once', async ({ page, context }) => {
  await page.goto(host)
  const original = await id(page)
  await context.route(host, route => route.fulfill({
    contentType: 'text/html',
    body: boot.replace('window.id = await identity.resolve()', `
      const contender = create({ getItem: () => raw, removeItem() {} })
      window.both = await Promise.all([identity.resolve(), contender.resolve()])
      window.id = window.both[0]
    `)
  }))
  await page.reload()
  await id(page)
  const ids = await page.evaluate(() => (window as any).both as string[])
  expect(ids.filter(x => x === original)).toHaveLength(1)
  expect(new Set(ids).size).toBe(2)
})

test('stale, malformed and foreign-entry handoffs never reclaim a live route', async ({ page, context }) => {
  await page.goto(host)
  const original = await id(page)
  await context.route(host, route => route.fulfill({
    contentType: 'text/html',
    body: boot.replace('window.id = await identity.resolve()', `
      const claim = text => create({ getItem: () => text, removeItem() {} }).resolve()
      const data = JSON.parse(raw)
      window.rejected = await Promise.all([
        claim('{'),
        claim(JSON.stringify({ ...data, key: 'other' })),
        claim(JSON.stringify({ ...data, departed: performance.timeOrigin - 1000 })),
        claim(JSON.stringify({ ...data, departed: performance.timeOrigin + 1000000 })),
      ])
      window.id = await identity.resolve()
    `)
  }))
  await page.reload()
  expect(await id(page)).toBe(original)
  const rejected = await page.evaluate(() => (window as any).rejected as string[])
  expect(new Set([original, ...rejected]).size).toBe(5)
})
