import { test, expect } from './fixtures/panelTest'
import { setCalliope, turnOnCalliope } from './fixtures/calliope'
import { routeWorktreeSource } from './fixtures/worktreeSource'

const ADDRESS = 'http://127.0.0.1:8247'
// The page side of Calliope's embed mode, reduced to its messages.
const PAGE = `<!doctype html><h1>Film</h1><button>Draft</button><p id=got></p><script>
  const host = new URLSearchParams(location.search).get('embed')
  const send = (type, data) => parent.postMessage({ type: 'calliope:' + type, ...data }, host)
  let context = { path: location.pathname }
  addEventListener('message', (e) => {
    got.textContent += e.data.type + ' ' + (e.data.review?.items[0].name ?? '') + ';'
    if (e.data.type === 'calliope:navigate') {
      context = { path: e.data.path, projectId: 3 }
      send('context', { context })
    }
  })
  document.querySelector('button').onclick = () => send('ask', { text: 'Draft the storyline.', context })
  send('ready', { context })
</script>`

const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

test('Calliope takes over the canvas area and works with the panel agent', async ({
  panel, page, context, mockBridge
}) => {
  await page.setViewportSize({ width: 1400, height: 850 })
  await routeWorktreeSource(context)
  const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }
  let running = false
  let called: any = null
  await context.route('http://127.0.0.1:5173/**', (r) => r.abort())
  await context.route(`${ADDRESS}/**`, (r) => {
    if (!running) return r.abort()
    const { pathname } = new URL(r.request().url())
    if (r.request().method() === 'OPTIONS') return r.fulfill({ headers })
    if (pathname === '/api/health') return r.fulfill({ headers, json: { status: 'ok', version: '1.8.0', dry_run: false } })
    if (pathname === '/api/host/tools') return r.fulfill({ headers, json: { protocol: 1, guide: 'Write it yourself.', tools: [] } })
    if (pathname === '/api/jobs/1') return r.fulfill({ headers, json: { id: 1, kind: 'image', status: 'done', output_paths: ['/x.png'] } })
    if (pathname === '/api/file') return r.fulfill({ headers, contentType: 'image/png', body: PIXEL })
    if (pathname === '/api/host/call') {
      called = r.request().postDataJSON()
      return r.fulfill({ headers, json: { ok: true, awaiting_review: true, review: {
        kind: 'image', items: [{ id: 1, entity: 'character', name: 'Mara', prompt: 'red coat' }] } } })
    }
    return r.fulfill({ contentType: 'text/html', body: PAGE })
  })
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()

  // Off until the user turns it on, for the agent too; then the button appears at once.
  const button = panel.root.locator('.cmcp-toolbar').getByText('Calliope', { exact: true })
  await setCalliope(page, false)
  await expect(button).toBeHidden()
  const off = await mockBridge.command('calliope', { action: 'open' })
  expect(off.error).toContain('Show Calliope')
  await turnOnCalliope(page)
  await expect(button).toBeVisible()

  const closed = await mockBridge.command('calliope', { action: 'state' })
  expect(closed.error).toContain('not open')

  await panel.root.locator('.cmcp-toolbar').getByText('Calliope', { exact: true }).click()
  const drawer = page.locator('.cmcp-sidepanel')
  await expect(drawer.getByText(`Calliope isn't running at ${ADDRESS}.`)).toBeVisible()
  expect((await drawer.boundingBox())!.width).toBeLessThan(400)

  running = true
  const opened = await mockBridge.command('calliope', { action: 'open', path: '/project/3' })
  // The agent gets Calliope's guide once, when it opens, and not in every chat.
  expect(opened.result).toMatchObject({ ok: true, path: '/project/3', projectId: 3, guide: 'Write it yourself.' })
  expect((await mockBridge.command('calliope', { action: 'state' })).result.guide).toBeUndefined()
  const seen = await mockBridge.command('calliope', { action: 'look', job_id: 1 })
  expect(seen.result).toMatchObject({ ok: true, job_id: 1, mimeType: 'image/jpeg' })
  const film = page.frameLocator('.cmcp-cal-frame')
  await expect(film.locator('#got')).toContainText('calliope:theme')
  // It reaches from the chat to the far edge, and the chat stays usable.
  const box = (await page.locator('.cmcp-cal-frame').boundingBox())!
  expect(box.width).toBeGreaterThan(900)
  await expect(panel.root.locator('textarea').first()).toBeVisible()

  const asked = mockBridge.waitForUserMessage()
  await film.getByRole('button', { name: 'Draft' }).click()
  const message = await asked
  expect(message.text).toBe('In Calliope: Draft the storyline.')
  expect(message.context).toContain('project 3). If you have a Calliope tool')

  const render = await mockBridge.command('calliope', { action: 'call', tool: 'enqueue_asset_jobs' })
  expect(called).toMatchObject({ tool: 'enqueue_asset_jobs', project_id: 3 })
  expect(render.result).toMatchObject({ queued: false, shown: [{ name: 'Mara' }] })
  await expect(film.locator('#got')).toContainText('calliope:review Mara')

  await mockBridge.command('calliope', { action: 'close' })
  await expect(page.locator('.cmcp-cal-frame')).toHaveCount(0)
})

test('Calliope installs from the panel, shows each step and opens by itself', async ({
  panel, page, context, mockBridge
}) => {
  await routeWorktreeSource(context)
  const headers = { 'access-control-allow-origin': '*' }
  const status = { version: '1.8.0', address: ADDRESS, installed: false, running: false, step: null as string | null, error: null as string | null }
  const actions: string[] = []
  mockBridge.onFrame((frame: any) => {
    if (frame.type !== 'call_tool' || frame.tool !== 'calliope_app') return
    actions.push(frame.args.action)
    if (frame.args.action === 'install') Object.assign(status, { step: 'download', error: null })
    mockBridge.send({ type: 'tool_result', cid: frame.cid, ok: true, result: { ...status } })
  })
  await context.route('http://127.0.0.1:5173/**', (r) => r.abort())
  await context.route(`${ADDRESS}/**`, (r) => {
    if (!status.running) return r.abort()
    const { pathname } = new URL(r.request().url())
    if (pathname === '/api/health') return r.fulfill({ headers, json: { status: 'ok', version: '1.8.0', dry_run: false } })
    if (pathname === '/api/host/tools') return r.fulfill({ headers, json: { protocol: 1, tools: [] } })
    return r.fulfill({ contentType: 'text/html', body: PAGE })
  })
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  await turnOnCalliope(page)
  await panel.root.locator('.cmcp-toolbar').getByText('Calliope', { exact: true }).click()

  const drawer = page.locator('.cmcp-sidepanel')
  await drawer.getByRole('button', { name: 'Install Calliope v1.8.0' }).click()
  expect(actions).toEqual(['status', 'install'])
  const now = drawer.locator('[aria-current=step]')
  await expect(now).toHaveText('Download')

  // A failure says why and can be tried again.
  Object.assign(status, { step: 'install', error: 'No space left on device' })
  await expect(drawer.getByText('No space left on device')).toBeVisible()
  await drawer.getByRole('button', { name: 'Try again' }).click()
  await expect(now).toHaveText('Download')
  Object.assign(status, { step: 'start', installed: true })
  await expect(now).toHaveText('Start')
  Object.assign(status, { step: null, running: true })
  await expect(drawer.getByText('Installed!')).toBeVisible()
  await expect(page.locator('.cmcp-cal-frame')).toBeVisible()
})
