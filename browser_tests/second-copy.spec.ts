/**
 * Tier 1: with two copies of the panel in custom_nodes, a message names the one to rename.
 */
import { expect, test } from './fixtures/panelTest'

for (const second of ['none', 'folder', 'link', 'unsure', 'failed', 'withheld', 'withheld, older'] as const) {
  const title = {
    none: 'one copy says nothing',
    folder: 'a second copy is named',
    link: 'the running copy is a link to the other one: the link is the one to rename',
    unsure: 'one is a link, but which one is not certain: neither is named as the one to rename',
    failed: 'the server does not answer about links: no folder is named as the one to rename',
    withheld: 'the server leaves the links out: no folder is named as the one to rename',
    'withheld, older': 'no answer about links, but the other copy is older: it is the one to rename'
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
    if (second === 'withheld, older') {
      await page.route('**/extensions/another-panel/changelog.json', (route) => route.fulfill({ json: { releases: [{ version: '1.2.2' }] } }))
    } else {
      await page.route('**/extensions/another-panel/changelog.json', (route) =>
        route.continue({ url: route.request().url().replace('another-panel', own) }))
    }
    await page.route('**/comfyui_mcp_panel/version*', async (route) => {
      if (second === 'failed') return route.fulfill({ status: 502, body: 'Bad Gateway' })
      const response = await route.fetch()
      const links = second === 'link' ? { linked_copies: { [own]: 'another-panel' } }
        : second === 'unsure' ? { linked_copies: { [own]: null, 'another-panel': null } }
        : second.startsWith('withheld') ? { linked_copies: undefined } : { linked_copies: {} }
      await route.fulfill({ response, json: { ...(await response.json()), ...links } })
    })
    await panel.goto()
    const message = page.getByText(second === 'unsure' ? 'are the same folder'
      : second === 'failed' || second === 'withheld' ? 'This panel is in custom_nodes twice' : 'Two copies of this panel')
    if (second === 'none') {
      await page.waitForTimeout(5000)
      await expect(message).toHaveCount(0)
      return
    }
    await expect(message.first()).toBeVisible({ timeout: 15_000 })
    if (second === 'unsure') {
      await expect(message.first()).toContainText(
        `custom_nodes/${own} and custom_nodes/another-panel are the same folder; one is a link to the other. ` +
        'Close ComfyUI, rename only the link by adding .disabled to its name, then start ComfyUI again.')
      return
    }
    if (second === 'failed' || second === 'withheld') {
      await expect(message.first()).toContainText(
        `${own} and another-panel. Close ComfyUI. If one of the two is a link to the other, rename only the link; ` +
        "otherwise rename the one you don't need. Add .disabled to the end of its name, then start ComfyUI again.")
      return
    }
    const [keep, rename] = second === 'link' ? ['another-panel', own] : [own, 'another-panel']
    await expect(message.first()).toContainText(
      `Keep custom_nodes/${keep}. Close ComfyUI, rename custom_nodes/${rename} to ${rename}.disabled, then start ComfyUI again.`)
  })
}
