/**
 * Tier 1: with two copies of the panel in custom_nodes, a message names the one to take out.
 */
import { expect, test } from './fixtures/panelTest'

for (const second of [true, false]) {
  test(second ? 'a second copy is named' : 'one copy says nothing', async ({ page, panel }) => {
    let own = ''
    await page.route(/\/extensions$/, async (route) => {
      const response = await route.fetch()
      const scripts: string[] = await response.json()
      const mine = scripts.find((path) => path.endsWith('/js/comfyui-mcp-panel.js'))!
      own = mine.split('/')[2]
      await route.fulfill({ response, json: second ? [...scripts, mine.replace(own, 'another-panel')] : scripts })
    })
    // The page loads what the list names, so the second copy has to answer something.
    await page.route('**/extensions/another-panel/**', (route) => route.fulfill({ contentType: 'text/javascript', body: '' }))
    await panel.goto()
    const message = page.getByText('Two copies of this panel')
    if (second) {
      await expect(message.first()).toBeVisible({ timeout: 15_000 })
      await expect(message.first()).toContainText(`Keep custom_nodes/${own}. Move custom_nodes/another-panel out of custom_nodes (folder or link)`)
    } else {
      await page.waitForTimeout(5000)
      await expect(message).toHaveCount(0)
    }
  })
}
