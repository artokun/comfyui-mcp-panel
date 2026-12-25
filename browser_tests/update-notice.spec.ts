/**
 * Tier 1: the panel's update notice stays when the chat is redrawn, and says why when
 * ComfyUI-Manager can't update the panel yet.
 */
import { expect, test } from './fixtures/panelTest'
import { routeWorktreeSource } from './fixtures/worktreeSource'

test('the notice and its message stay when a new chat starts', async ({ page, context, panel, mockBridge }) => {
  await routeWorktreeSource(context)
  const next = { version: '99.0.0', status: 'NodeVersionStatusActive', changelog: '' }
  await page.route('https://api.comfy.org/nodes/comfyui-agent-panel**', (route) =>
    route.fulfill({ json: route.request().url().endsWith('/versions') ? [next] : { latest_version: next } }))
  // ComfyUI-Manager answers, but doesn't know the panel yet.
  await page.route(/\/(v2\/)?(manager|customnode)\//, (route) => {
    return route.fulfill({ status: 500, body: "KeyError: 'comfyui-agent-panel'" })
  })
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  const notice = page.getByTestId('panel-update-available')
  await expect(notice).toContainText('99.0.0', { timeout: 20_000 })
  await notice.getByTestId('panel-update-install').click()
  const status = notice.locator('.cmcp-update-status')
  await expect(status).not.toHaveText('', { timeout: 30_000 })
  const said = await status.textContent()
  await expect(notice.getByTestId('panel-update-install')).toBeEnabled()

  await page.locator('.cmcp-root').getByRole('button', { name: /new chat/i }).first().click()
  await expect(notice).toHaveCount(1)
  await expect(status).toHaveText(said!)
  await notice.getByRole('button', { name: 'Dismiss' }).click()
  await expect(notice).toHaveCount(0)
})
