import { test, expect } from './fixtures/panelTest'
import { claimFreshCanvas } from './fixtures/canvasIdentity'
import { routeWorktreeSource } from './fixtures/worktreeSource'

test('#1331 a queue wrapper can keep the exact requested branch without masking an edit', async ({
  page, context, panel, mockBridge,
}) => {
  await routeWorktreeSource(context)
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  const workflow_uuid = await claimFreshCanvas(page, mockBridge)
  const sent: any[] = []
  await page.route(/\/prompt(?:\?.*)?$/, async route => {
    if (route.request().method() !== 'POST') return route.continue()
    sent.push(route.request().postDataJSON())
    await route.fulfill({ json: { prompt_id: 'filtered-' + sent.length, number: sent.length, node_errors: {} } })
  })
  const cmd = async (action: string, args: Record<string, unknown>) => {
    const reply = await mockBridge.command(action, { ...args, workflow_uuid })
    expect(reply.ok, reply.error).toBe(true)
    return reply.result
  }
  const image = (await cmd('graph_add_node', { class_type: 'EmptyImage' })).added.id
  const preview = (await cmd('graph_add_node', { class_type: 'PreviewImage' })).added.id
  await cmd('graph_connect', { from_node_id: image, from_output: 0, to_node_id: preview, to_input: 'images' })
  const other = (await cmd('graph_add_node', { class_type: 'EmptyImage' })).added.id
  await page.evaluate(({ image, other }) => {
    const w = window as any
    const api = w.comfyAPI.api.api
    const send = api.queuePrompt.bind(api)
    w.testFiltered = []
    api.queuePrompt = (number: number, prompt: any, options: any) => {
      // The frontend wrapper filters data.output in place after graphToPrompt.
      const output = { ...prompt.output }
      w.testFiltered.push(Object.keys(output))
      delete output[other]
      if (w.testChangeWidth) output[image].inputs.width += 16
      prompt.output = output
      return send(number, prompt, options)
    }
  }, { image, other })
  const run = () => cmd('graph_run', { to_node_id: preview })
  expect((await run()).queued).toBe(true)
  expect(sent).toHaveLength(1)
  expect(sent[0].partial_execution_targets.map(String)).toEqual([String(preview)])
  expect(Object.keys(sent[0].prompt).sort()).toEqual([String(image), String(preview)].sort())
  expect(await page.evaluate(() => (window as any).testFiltered[0])).toContain(String(other))

  await page.evaluate(() => { (window as any).testChangeWidth = true })
  const refused = await run()
  expect(refused.queued).toBe(false)
  expect(refused.error).toMatch(/graph CHANGED/)
  expect(sent).toHaveLength(1)

  await page.evaluate(() => { (window as any).testChangeWidth = false })
  await cmd('graph_set_widget', { node_id: image, widget: 'width', value: 80 })
  expect((await run()).queued).toBe(true)
  expect(sent).toHaveLength(2)
  expect(sent[1].prompt[image].inputs.width).toBe(80)
})
