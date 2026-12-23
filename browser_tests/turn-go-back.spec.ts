/**
 * Go back restores everything a turn changed, and never throws away a person's own edit
 * without asking. Real ComfyUI graph: groups, reroutes and a subgraph included.
 */
import type { Page } from '@playwright/test'
import { test, expect } from './fixtures/panelTest'
import type { MockBridge } from './fixtures/MockBridge'
import type { PanelPage } from './fixtures/PanelPage'
import { routeWorktreeSource } from './fixtures/worktreeSource'

/** The saved workflow, without the view and the counters that only ever go up. */
const saved = (page: Page) =>
  page.evaluate(() => {
    const data = JSON.parse(JSON.stringify((window as any).comfyAPI.app.app.graph.serialize()))
    const { ds, frontendVersion, comfyui_mcp, ...extra } = data.extra ?? {}
    const clean = (g: any) => {
      for (const key of ['last_node_id', 'last_link_id', 'state', 'revision']) delete g[key]
      g.nodes.sort((a: any, b: any) => a.id - b.id)
      for (const n of g.nodes) delete n.order
    }
    clean(data)
    for (const d of data.definitions?.subgraphs ?? []) clean(d)
    return { ...data, extra }
  })

const EDITS: Record<string, string> = {
  move: `node('KSampler').pos = [node('KSampler').pos[0] + 140, node('KSampler').pos[1] + 60]`,
  resize: `node('KSampler').setSize([node('KSampler').size[0] + 120, node('KSampler').size[1] + 90])`,
  colour: `node('KSampler').color = '#322'; node('KSampler').bgcolor = '#533'`,
  collapse: `node('KSampler').collapse(true)`,
  pin: `node('KSampler').pin(true)`,
  rename: `node('KSampler').title = 'My sampler'`,
  bypass: `node('KSampler').mode = 4`,
  mute: `node('KSampler').mode = 2`,
  property: `node('KSampler').properties.note = 'mine'`,
  widget: `node('KSampler').widgets.find((w) => w.name === 'cfg').value = 3`,
  seed: `node('KSampler').widgets.find((w) => w.name === 'seed').value = 4242`,
  'group title': `graph._groups[0].title = 'Mine'`,
  'group place and colour': `graph._groups[0].pos = [900, 900]; graph._groups[0].color = '#a00'`,
  'pin group': `graph._groups[0].pin(true)`,
  'new group': `const g = new LiteGraph.LGraphGroup('Second'); graph.add(g)`,
  connect: `node('EmptyLatentImage').connect(0, node('KSampler'), 'latent_image')`,
  disconnect: `node('KSampler').disconnectInput(0)`,
  'add node': `const n = LiteGraph.createNode('VAEDecode'); graph.add(n)`,
  'remove node': `graph.remove(node('EmptyLatentImage'))`,
  'move reroute': `[...graph.reroutes.values()][0].pos = [333, 444]`,
  'new reroute': `graph.createReroute([350, 90], graph.links.get(node('KSampler').inputs[0].link))`,
  'move inside subgraph': `inner().pos = [inner().pos[0] + 77, inner().pos[1] + 5]`,
  'widget inside subgraph': `inner().widgets[0].value = 'mine'`,
  'subgraph input wire': `const s = [...graph.subgraphs.values()][0]; s.inputNode.slots[0].disconnect()`,
  'subgraph description': `[...graph.subgraphs.values()][0].extra.BlueprintDescription = 'mine'`,
  'rename subgraph': `[...graph.subgraphs.values()][0].name = 'Mine'`,
}

/** Queue through ComfyUI's own code. Only the server's answer is made up. */
async function run(page: Page, partial = false, meanwhile?: () => Promise<void>) {
  await page.route('**/prompt', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    await meanwhile?.()
    await route.fulfill({ json: { prompt_id: 'p1', number: 1, node_errors: {} } })
  })
  await page.evaluate(async (part) => {
    const { app } = (window as any).comfyAPI.app
    const id = app.graph._nodes.find((n: any) => n.type === 'KSampler').id
    const queued = new Promise((r) => (window as any).comfyAPI.api.api.addEventListener('promptQueued', r, { once: true }))
    await app.queuePrompt(0, 1, part ? [String(id)] : undefined)
    await queued
  }, partial)
}

const edit = (page: Page, code: string) =>
  page.evaluate((body) => {
    const app = (window as any).comfyAPI.app.app
    const graph = app.graph
    const node = (type: string) => graph._nodes.find((n: any) => n.type === type)
    const inner = () => [...graph.subgraphs.values()][0]._nodes[0]
    new Function('graph', 'node', 'inner', 'LiteGraph', body)(graph, node, inner, (window as any).LiteGraph)
    app.canvas.setDirty(true, true)
  }, code)

async function open(page: Page, panel: PanelPage, bridge: MockBridge) {
  await routeWorktreeSource(page.context())
  await panel.goto()
  await panel.setBridgeUrl(bridge.url)
  await panel.openSidebar()
  await panel.connect()
  // The first command ties the canvas to its tab, which later commands need.
  await ok(bridge.command('graph_add_node', { class_type: 'KSampler', type: 'KSampler', pos: [400, 200] }))
  await page.evaluate(() => {
    const app = (window as any).comfyAPI.app.app
    const LG = (window as any).LiteGraph
    const graph = app.graph
    for (const n of [...graph._nodes]) graph.remove(n)
    const add = (type: string, pos: number[]) => {
      const n = LG.createNode(type)
      n.pos = pos
      graph.add(n)
      return n
    }
    const loader = add('CheckpointLoaderSimple', [40, 120])
    const sampler = add('KSampler', [600, 120])
    add('EmptyLatentImage', [40, 400])
    const text = add('CLIPTextEncode', [300, 500])
    const link = loader.connect(0, sampler, 'model')
    graph.createReroute([420, 130], link)
    const group = new LG.LGraphGroup('Stage')
    group.pos = [20, 40]
    group.size = [360, 320]
    graph.add(group)
    graph.convertToSubgraph(new Set([text]))
  })
  const shape = await page.evaluate(() => {
    const g = (window as any).comfyAPI.app.app.graph
    return [g._nodes.length, g._groups.length, g.reroutes.size, g.subgraphs.size]
  })
  expect(shape).toEqual([4, 1, 1, 1])
}

const samplerId = (page: Page) =>
  page.evaluate(() => (window as any).comfyAPI.app.app.graph._nodes.find((n: any) => n.type === 'KSampler').id)
async function ok(reply: Promise<any>) {
  const r = await reply
  expect(r.ok, JSON.stringify(r)).toBe(true)
}
const setSteps = async (page: Page, bridge: MockBridge, value: number) =>
  ok(bridge.command('graph_set_widget', { node_id: await samplerId(page), widget_name: 'steps', widget: 'steps', value }))
/** The card still waiting for a choice. The chat may drop a settled one when the graph reloads. */
const openCard = (panel: PanelPage) =>
  panel.root.locator('.cmcp-turn-changes').filter({ has: panel.page.getByRole('button', { name: /^(Keep|Go back anyway)$/ }) })

test.describe('Go back', () => {
  test('asks before it removes any edit made by hand, and Cancel leaves all of it', async ({ page, panel, mockBridge }) => {
    test.setTimeout(180_000)
    await open(page, panel, mockBridge)
    const start = await saved(page)
    for (const [name, code] of Object.entries(EDITS)) {
      mockBridge.startTurn()
      await setSteps(page, mockBridge, 28)
      mockBridge.turnDone()
      const card = openCard(panel)
      await expect(card, name).toHaveCount(1)
      await edit(page, code)
      const mine = await saved(page)

      await card.getByRole('button', { name: 'Go back' }).click()
      await expect.soft(card, `${name}: asks`).toContainText('The graph has changed since then', { timeout: 3000 })
      const cancel = card.getByRole('button', { name: 'Cancel' })
      if (await cancel.count()) {
        await cancel.click()
        expect.soft(await saved(page), `${name}: Cancel`).toEqual(mine)
        await card.getByRole('button', { name: 'Go back' }).click()
        await card.getByRole('button', { name: 'Go back anyway' }).click()
      }
      await expect(card, name).toHaveCount(0)
      expect.soft(await saved(page), `${name}: restored`).toEqual(start)
    }
  })

  test('restores everything a turn changed, and shows a card for each kind', async ({ page, panel, mockBridge }) => {
    test.setTimeout(180_000)
    await open(page, panel, mockBridge)
    const start = await saved(page)
    for (const [name, code] of Object.entries(EDITS)) {
      mockBridge.startTurn()
      // A real command that ends where it began marks the turn as one that edits.
      await setSteps(page, mockBridge, 20)
      await edit(page, code)
      mockBridge.turnDone()
      const card = openCard(panel)
      await expect(card, `${name}: card`).toHaveCount(1)
      await expect.soft(card.locator('li'), `${name}: says something`).not.toHaveCount(0)
      await card.getByRole('button', { name: 'Go back' }).click()
      await expect(card, name).toHaveCount(0)
      expect.soft(await saved(page), `${name}: restored`).toEqual(start)
    }
  })

  test('a turn that only moves a node or adds a group says "Layout changed"', async ({ page, panel, mockBridge }) => {
    await open(page, panel, mockBridge)
    const start = await saved(page)
    mockBridge.startTurn()
    await ok(mockBridge.command('graph_move_node', { node_id: await samplerId(page), pos: [700, 300] }))
    mockBridge.turnDone()
    const card = openCard(panel)
    await expect(card.locator('li')).toHaveText(['Layout changed'])
    await card.getByRole('button', { name: 'Go back' }).click()
    await expect(card).toHaveCount(0)
    expect(await saved(page)).toEqual(start)

    mockBridge.startTurn()
    await ok(mockBridge.command('graph_create_group', { title: 'New', bounding: [0, 0, 300, 200] }))
    mockBridge.turnDone()
    await expect(openCard(panel).locator('li')).toHaveText(['Layout changed'])
  })

  test('a seed re-rolled by a run is not an edit, and one typed by hand is', async ({ page, panel, mockBridge }) => {
    await open(page, panel, mockBridge)
    mockBridge.startTurn()
    await setSteps(page, mockBridge, 28)
    mockBridge.turnDone()
    const card = openCard(panel)
    await expect(card).toHaveCount(1)
    const seed = () => page.evaluate(() => (window as any).comfyAPI.app.app.graph._nodes.find((n: any) => n.type === 'KSampler').widgets[0].value)
    const first = await seed()
    await run(page)
    expect(await seed(), 'the run re-rolled it').not.toBe(first)
    await card.getByRole('button', { name: 'Go back' }).click()
    await expect(card).toHaveCount(0)
  })

  for (const [name, mode, partial] of [
    ['a run that re-rolls', 'randomize', false],
    ['a run of one part, which does not re-roll', 'randomize', true],
    ['a run that counts up', 'increment', false],
  ] as const) {
    test(`a seed typed before ${name} is never dropped without asking`, async ({ page, panel, mockBridge }) => {
      await open(page, panel, mockBridge)
      await edit(page, `node('KSampler').widgets.find((w) => w.name === 'control_after_generate').value = '${mode}'`)
      mockBridge.startTurn()
      await setSteps(page, mockBridge, 28)
      mockBridge.turnDone()
      const card = openCard(panel)
      await expect(card).toHaveCount(1)
      await edit(page, EDITS.seed)
      await run(page, partial)
      await card.getByRole('button', { name: 'Go back' }).click()
      await expect(card).toContainText('The graph has changed since then')
    })
  }

  test('a seed typed while the run is being queued is never dropped without asking', async ({ page, panel, mockBridge }) => {
    await open(page, panel, mockBridge)
    mockBridge.startTurn()
    await setSteps(page, mockBridge, 28)
    mockBridge.turnDone()
    const card = openCard(panel)
    await expect(card).toHaveCount(1)
    await run(page, true, async () => {
      await page.keyboard.press('Shift')
      await edit(page, EDITS.seed)
    })
    await card.getByRole('button', { name: 'Go back' }).click()
    await expect(card).toContainText('The graph has changed since then')
  })

  // ComfyUI's number fields take a typed or dragged value at these moments, which can fall
  // after the run was queued: Ctrl+Enter queues on keydown and the value lands on keyup.
  for (const [name, event, before, meanwhile] of [
    ['Enter is let go', 'keyup', (p: Page) => p.keyboard.down('Enter'), (p: Page) => p.keyboard.up('Enter')],
    ['the field loses focus', 'blur', async () => {}, (p: Page) => p.evaluate(() => document.getElementById('seed-field')!.blur())],
    ['the value is dragged', 'pointermove', (p: Page) => p.mouse.down(), (p: Page) => p.mouse.move(30, 12)],
  ] as const) {
    test(`a seed that lands when ${name}, after queuing, is never dropped without asking`, async ({ page, panel, mockBridge }) => {
      await open(page, panel, mockBridge)
      mockBridge.startTurn()
      await setSteps(page, mockBridge, 28)
      mockBridge.turnDone()
      const card = openCard(panel)
      await expect(card).toHaveCount(1)
      await page.evaluate((type) => {
        const field = document.createElement('input')
        field.id = 'seed-field'
        field.style.cssText = 'position:fixed;left:0;top:0;width:80px;height:24px;z-index:99999'
        document.body.append(field)
        field.focus()
        field.addEventListener(type, (e) => {
          if (type === 'pointermove' && !(e as PointerEvent).buttons) return
          const { graph } = (window as any).comfyAPI.app.app
          graph._nodes.find((n: any) => n.type === 'KSampler').widgets[0].value = 4242
        })
      }, event)
      if (event === 'pointermove') await page.mouse.move(10, 12)
      await before(page)
      await run(page, true, () => meanwhile(page))
      await page.mouse.up()
      await page.evaluate(() => document.getElementById('seed-field')!.remove())
      await card.getByRole('button', { name: 'Go back' }).click()
      await expect(card).toContainText('The graph has changed since then')
    })
  }

  test('moving the mouse while a run is being queued is not an edit', async ({ page, panel, mockBridge }) => {
    await open(page, panel, mockBridge)
    mockBridge.startTurn()
    await setSteps(page, mockBridge, 28)
    mockBridge.turnDone()
    const card = openCard(panel)
    await expect(card).toHaveCount(1)
    await run(page, false, async () => {
      await page.mouse.move(500, 300)
      await page.mouse.move(520, 340)
    })
    await card.getByRole('button', { name: 'Go back' }).click()
    await expect(card).toHaveCount(0)
  })

  test('looking around is not an edit: selecting, panning, waiting and switching tabs', async ({ page, panel, mockBridge }) => {
    await open(page, panel, mockBridge)
    const start = await saved(page)
    mockBridge.startTurn()
    await setSteps(page, mockBridge, 28)
    mockBridge.turnDone()
    const card = openCard(panel)
    await expect(card.locator('li')).toHaveText(['KSampler: steps 20 → 28'])
    await page.evaluate(() => {
      const { graph, canvas } = (window as any).comfyAPI.app.app
      canvas.selectNode(graph._nodes[0])
      canvas.bringToFront(graph._nodes[0])
      canvas.ds.offset[0] += 80
      canvas.ds.scale = 0.7
      canvas.setDirty(true, true)
    })
    const tabs = page.getByRole('tab', { name: /^Unsaved Workflow/ })
    await page.evaluate(() => (window as any).comfyAPI.app.app.extensionManager.command.execute('Comfy.NewBlankWorkflow'))
    await expect(tabs).toHaveCount(2)
    await tabs.first().click()
    await expect.poll(() => page.evaluate(() => (window as any).comfyAPI.app.app.graph._nodes.length)).toBe(4)
    await page.waitForTimeout(1500)
    await card.getByRole('button', { name: 'Go back' }).click()
    await expect(card).toHaveCount(0)
    expect(await saved(page)).toEqual(start)
  })
})
