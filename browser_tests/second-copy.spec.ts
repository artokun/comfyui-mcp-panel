/**
 * Tier 1: with two copies of the panel in custom_nodes, the chat names the one to take out.
 */
import { expect, test } from './fixtures/panelTest'

test('the chat names the other copy until it is dismissed, and says nothing without one', async ({ page, panel }) => {
  let own = ''
  let second = true
  await page.route(/\/extensions$/, async (route) => {
    const response = await route.fetch()
    const scripts: string[] = await response.json()
    const mine = scripts.find((path) => path.endsWith('/js/comfyui-mcp-panel.js'))!
    own = mine.split('/')[2]
    const reply = second ? [...scripts, mine.replace(own, 'another-panel')] : scripts
    await route.fulfill({ response, json: reply })
  })
  // The page loads what the list names, so the second copy has to answer something.
  await page.route('**/extensions/another-panel/**', (route) => route.fulfill({ contentType: 'text/javascript', body: '' }))
  await panel.goto()
  await panel.openSidebar()
  const notice = page.getByTestId('panel-second-copy')
  await expect(notice).toContainText(`This page uses the one in custom_nodes/${own}. Move custom_nodes/another-panel out of`)
  await panel.root.getByRole('button', { name: /new chat/i }).first().click()
  await expect(notice).toHaveCount(1)
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT })
  await notice.getByRole('button', { name: 'Dismiss' }).click()
  await expect(notice).toHaveCount(0)

  second = false
  await page.reload()
  await panel.openSidebar()
  await page.waitForTimeout(2000)
  await expect(notice).toHaveCount(0)
})
