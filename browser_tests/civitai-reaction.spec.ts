import { test, expect } from './fixtures/panelTest'
import { routeWorktreeSource } from './fixtures/worktreeSource'

test('CivitAI sends one Like at a time and offers sign-in when renewal is no longer possible', async ({
  page, panel, mockBridge, context
}) => {
  await routeWorktreeSource(context)
  let signedIn = true
  const writes: unknown[] = []
  await page.route('**/comfyui_mcp_panel/civitai/**', route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (path.endsWith('/oauth/status')) return route.fulfill({ json: { signed_in: signedIn } })
    if (!path.endsWith('/api')) return route.fulfill({ status: 204 })
    const spec = request.postDataJSON()
    if (spec.method === 'POST') {
      writes.push(spec)
      signedIn = false
      return route.fulfill({ status: 401, json: { error: 'Sign in to CivitAI before reacting.' } })
    }
    const item = { id: 54, type: 'image', url: 'fixture', width: 240, height: 160, nsfwLevel: 1 }
    return route.fulfill({ json: { result: { data: { json: { items: [item], nextCursor: null } } } } })
  })
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  await mockBridge.command('open_civitai', { query: 'test', dock: true })
  const like = page.locator('.cmcp-cv-card[data-id="54"] .cmcp-cv-cardlike').first()
  await expect(like).toHaveAttribute('title', 'Like on CivitAI')
  await like.evaluate((button: HTMLButtonElement) => { button.click(); button.click() })
  await expect.poll(() => writes.length).toBeGreaterThan(0)
  await expect(like).toHaveAttribute('title', 'Sign in to CivitAI to like', { timeout: 5000 })
  await expect(like).not.toHaveClass(/\bon\b/)
  await like.evaluate((button: HTMLButtonElement) => button.click())
  await expect(page.getByRole('button', { name: 'Continue to CivitAI' })).toBeVisible()
  expect(writes).toEqual([{
    auth: true, method: 'POST', url: 'https://civitai.red/api/trpc/reaction.toggle',
    body: { json: { entityType: 'image', entityId: 54, reaction: 'Like' } }
  }])
})
