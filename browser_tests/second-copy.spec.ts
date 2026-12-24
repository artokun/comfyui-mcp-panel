/**
 * Tier 1: with two copies of the panel in custom_nodes, a message names the one to rename.
 */
import { expect, test } from './fixtures/panelTest'

for (const second of ['none', 'folder', 'link'] as const) {
  const title = {
    none: 'one copy says nothing',
    folder: 'a second copy is named',
    link: 'the running copy is a link to the other one: the link is the one to rename'
  }[second]
  test(title, async ({ page, panel }) => {
    let own = ''
    await page.route(/\/extensions$/, async (route) => {
      const response = await route.fetch()
      const scripts: string[] = await response.json()
      const mine = scripts.find((path) => path.endsWith('/js/comfyui-mcp-panel.js'))!
      own = mine.split('/')[2]
      await route.fulfill({ response, json: second === 'none' ? scripts : [...scripts, mine.replace(own, 'another-panel')] })
    })
    // The page loads what the list names, so the second copy has to answer something.
    await page.route('**/extensions/another-panel/**', (route) => route.fulfill({ contentType: 'text/javascript', body: '' }))
    await page.route('**/comfyui_mcp_panel/version*', async (route) => {
      const response = await route.fetch()
      const links = second === 'link' ? { linked_copies: { [own]: 'another-panel' } } : {}
      await route.fulfill({ response, json: { ...(await response.json()), ...links } })
    })
    await panel.goto()
    const message = page.getByText('Two copies of this panel')
    if (second === 'none') {
      await page.waitForTimeout(5000)
      await expect(message).toHaveCount(0)
      return
    }
    await expect(message.first()).toBeVisible({ timeout: 15_000 })
    const [keep, rename] = second === 'link' ? ['another-panel', own] : [own, 'another-panel']
    await expect(message.first()).toContainText(
      `Keep custom_nodes/${keep}. Close ComfyUI, rename custom_nodes/${rename} to ${rename}.disabled, then start ComfyUI again.`)
  })
}
