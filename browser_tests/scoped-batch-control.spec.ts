/**
 * mcp#1998 — a SCOPED batch must not queue N byte-identical prompts.
 *
 * This is the CALL-SITE test. The unit tests in
 * `browser_tests/unit/scoped-batch-seed.test.mjs` prove the drive computes the right
 * thing against a port of the frontend's hook; this one drives the REAL `graph_run`
 * through the REAL bridge frame against the REAL ComfyUI frontend, and reads the seeds
 * out of the bodies the panel actually POSTs. A helper can be perfect and unreached.
 *
 * NOTHING IS QUEUED. `api.fetchApi` is wrapped BEFORE the run so the panel's own scoped
 * guard chains on top of it, and every POST /prompt is answered locally with a synthetic
 * accepted reply. No GPU time, no model needed, no queue traffic on a shared instance —
 * the same technique the #988 investigation used.
 *
 * WHAT THE BUG LOOKED LIKE HERE, measured before the fix on ComfyUI 0.33.2 /
 * frontend 1.49.6: the four posts carried seed 707000, 707000, 707000, 707000.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { test, expect } from './fixtures/panelTest'
import { routeWorktreeSource } from './fixtures/worktreeSource'

// Resolved from the Playwright cwd, the same way worktreeSource.ts resolves web/js —
// `import.meta` is unavailable in this suite's CommonJS transform.
const WORKFLOW = JSON.parse(
  readFileSync(resolve('browser_tests/fixtures/scoped-batch-workflow.json'), 'utf8')
)
/** Same graph plus a SECOND, independent branch: KSampler 13 -> VAEDecode 18 -> SaveImage 19. */
const TWO_BRANCH = JSON.parse(
  readFileSync(resolve('browser_tests/fixtures/scoped-batch-two-branch.json'), 'utf8')
)
/** ids inside that fixture. */
const KSAMPLER_ID = '3'
const SAVE_IMAGE_ID = 9
const START_SEED = 707000

test.beforeEach(async ({ context }) => {
  await routeWorktreeSource(context)
})

type Posted = { seed: unknown; scoped: boolean }

async function loadFixtureGraph(
  page: import('@playwright/test').Page,
  mode: string,
  workflow = WORKFLOW
): Promise<void> {
  await page.evaluate(
    async ({ wf, mode, ksId, startSeed }) => {
      const app = (window as any).app
      await app.loadGraphData(wf, true, true, 'cmcp-1998-scoped-batch')
      await new Promise((r) => setTimeout(r, 1500))
      const ks = app.rootGraph._nodes.find((n: any) => String(n.id) === ksId)
      if (!ks) throw new Error('fixture graph did not load: no KSampler')
      ks.widgets.find((w: any) => w.name === 'control_after_generate').value = mode
      ks.widgets.find((w: any) => w.name === 'seed').value = startSeed
    },
    { wf: workflow, mode, ksId: KSAMPLER_ID, startSeed: START_SEED }
  )
}

/** Answer every POST /prompt locally and record what it carried. */
async function interceptPrompts(page: import('@playwright/test').Page): Promise<void> {
  await page.evaluate(() => {
    const api = (window as any).comfyAPI.api.api
    ;(window as any).__posted1998 = []
    const orig = api.fetchApi.bind(api)
    ;(window as any).__restore1998 = () => {
      api.fetchApi = orig
    }
    api.fetchApi = async (route: string, opts: any) => {
      if (String(route).startsWith('/prompt') && opts?.method === 'POST') {
        let body: any = null
        try {
          body = JSON.parse(opts.body)
        } catch {
          /* recorded as null, which fails the assertions loudly */
        }
        ;(window as any).__posted1998.push(body)
        const n = (window as any).__posted1998.length
        return new Response(
          JSON.stringify({ prompt_id: `e2e-1998-${n}`, number: n, node_errors: {} }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      return orig(route, opts)
    }
  })
}

async function readPosted(page: import('@playwright/test').Page): Promise<Posted[]> {
  return page.evaluate(({ ksId, target }) => {
    const posted = (window as any).__posted1998 ?? []
    ;(window as any).__restore1998?.()
    return posted.map((b: any) => ({
      seed: b?.prompt?.[ksId]?.inputs?.seed,
      scoped: Array.isArray(b?.partial_execution_targets) && b.partial_execution_targets.length === 1 &&
        String(b.partial_execution_targets[0]) === String(target)
    }))
  }, { ksId: KSAMPLER_ID, target: SAVE_IMAGE_ID })
}

async function runScopedBatch(
  page: import('@playwright/test').Page,
  panel: any,
  mockBridge: any,
  mode: string,
  batchCount: number
): Promise<{ reply: any; posted: Posted[] }> {
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  await loadFixtureGraph(page, mode)
  await interceptPrompts(page)
  const reply = await mockBridge.command(
    'graph_run',
    { batch_count: batchCount, to_node_id: SAVE_IMAGE_ID },
    45_000
  )
  const posted = await readPosted(page)
  return { reply, posted }
}

test('mcp#1998 a scoped randomize batch posts a DIFFERENT seed for every item', async ({
  page,
  panel,
  mockBridge
}) => {
  const { reply, posted } = await runScopedBatch(page, panel, mockBridge, 'randomize', 4)

  expect(reply.ok, JSON.stringify(reply)).toBeTruthy()
  expect(posted, 'the panel must post one prompt per batch item').toHaveLength(4)

  // The SCOPE must survive. This fix must never buy distinct seeds by dropping
  // partial_execution_targets and running the whole graph (#556).
  expect(posted.every((p) => p.scoped), JSON.stringify(posted)).toBe(true)

  const seeds = posted.map((p) => p.seed)
  expect(seeds[0], 'the first item still carries the seed the user can see').toBe(START_SEED)
  expect(new Set(seeds).size, `expected four distinct seeds, got ${JSON.stringify(seeds)}`).toBe(4)
})

test('mcp#1998 a scoped FIXED batch still posts the SAME seed for every item', async ({
  page,
  panel,
  mockBridge
}) => {
  const { reply, posted } = await runScopedBatch(page, panel, mockBridge, 'fixed', 4)

  expect(reply.ok, JSON.stringify(reply)).toBeTruthy()
  expect(posted).toHaveLength(4)
  expect(posted.every((p) => p.scoped)).toBe(true)

  const seeds = posted.map((p) => p.seed)
  expect(seeds, 'fixed means "repeat", and repeating is what the user asked for').toEqual([
    START_SEED,
    START_SEED,
    START_SEED,
    START_SEED
  ])
})

test('mcp#1998 a scoped batch of ONE leaves ComfyUI_frontend #8774 alone', async ({
  page,
  panel,
  mockBridge
}) => {
  const { posted } = await runScopedBatch(page, panel, mockBridge, 'randomize', 1)

  expect(posted).toHaveLength(1)
  expect(posted[0].seed, 'a single scoped preview must submit exactly the visible seed').toBe(
    START_SEED
  )
  // A single preview must leave the visible seed alone on both frontends.
  const after = await page.evaluate((ksId) => {
    const app = (window as any).app
    const ks = app.rootGraph._nodes.find((n: any) => String(n.id) === ksId)
    return ks?.widgets.find((w: any) => w.name === 'seed')?.value
  }, KSAMPLER_ID)
  expect(after).toBe(START_SEED)
})

test('mcp#1998 the drive stops at the scope — an OFF-SCOPE control is not touched', async ({
  page,
  panel,
  mockBridge
}) => {
  // GATE P1-1. Arming every node in the workflow advanced controls on branches the run
  // never executes — a silent rewrite of the user's graph, and the opposite of the reason
  // for overriding ComfyUI_frontend #8774 (they asked for N renders of the scope they
  // NAMED). Measured on the rig before the fix: a batch scoped to node 9 walked the
  // unrelated KSampler 13's seed from 808000 to 808004.
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()

  await page.evaluate(
    async ({ wf }) => {
      const app = (window as any).app
      await app.loadGraphData(wf, true, true, 'cmcp-1998-two-branch')
      await new Promise((r) => setTimeout(r, 1500))
      const find = (id: string) => app.rootGraph._nodes.find((n: any) => String(n.id) === id)
      for (const [id, seed] of [['3', 707000], ['13', 808000]] as [string, number][]) {
        const n = find(id)
        if (!n) throw new Error(`two-branch fixture did not load: no node ${id}`)
        n.widgets.find((w: any) => w.name === 'control_after_generate').value = 'increment'
        n.widgets.find((w: any) => w.name === 'seed').value = seed
      }
    },
    { wf: TWO_BRANCH }
  )
  await interceptPrompts(page)

  const reply = await mockBridge.command(
    'graph_run',
    { batch_count: 4, to_node_id: SAVE_IMAGE_ID },
    45_000
  )
  expect(reply.ok, JSON.stringify(reply)).toBeTruthy()

  const seen = await page.evaluate(() => {
    const posted = (window as any).__posted1998 ?? []
    ;(window as any).__restore1998?.()
    const app = (window as any).app
    const widget = (id: string) =>
      app.rootGraph._nodes
        .find((n: any) => String(n.id) === id)
        ?.widgets.find((w: any) => w.name === 'seed')?.value
    return {
      targets: posted.map((b: any) => b?.partial_execution_targets?.map(String)),
      inScope: posted.map((b: any) => b?.prompt?.['3']?.inputs?.seed),
      offScope: posted.map((b: any) => b?.prompt?.['13']?.inputs?.seed),
      offScopeWidget: widget('13')
    }
  })

  expect(seen.targets).toEqual(Array.from({ length: 4 }, () => [String(SAVE_IMAGE_ID)]))
  expect(seen.inScope, 'the branch that RUNS still advances').toEqual([
    707000, 707001, 707002, 707003
  ])
  expect(
    seen.offScope,
    `a branch outside the scope must be submitted unchanged, got ${JSON.stringify(seen.offScope)}`
  ).toEqual([808000, 808000, 808000, 808000])
  expect(seen.offScopeWidget, 'and its widget must not have been mutated at all').toBe(808000)

  // GATE P1-2, from the same run: node 13 was never armed, so #988's repetition warning
  // must still describe it rather than being silenced by the drive having run at all.
  const named = JSON.stringify(reply?.result?.repeating_controls ?? [])
  expect(named, 'an unarmed control keeps its warning').toContain('"node_id":"13"')
  expect(
    JSON.stringify(reply?.result?.batch_controls ?? []),
    'and the drive must not claim it'
  ).not.toContain('"node_id":"13"')
})

for (const scenario of ['increment', 'randomize', 'fixed', 'shared']) {
  test(`mcp#1998 scoped seed from a PrimitiveNode (${scenario})`, async ({ page, panel, mockBridge }) => {
    await panel.goto()
    await panel.setBridgeUrl(mockBridge.url)
    await panel.openSidebar()
    await panel.connect()
    const shared = scenario === 'shared'
    await loadFixtureGraph(page, 'increment', shared ? TWO_BRANCH : WORKFLOW)

    const add = await mockBridge.command('graph_add_node', { class_type: 'PrimitiveNode' })
    expect(add.ok, add.error).toBe(true)
    const id = add.result.added.id
    for (const to_node_id of shared ? [3, 13] : [3]) {
      const connect = await mockBridge.command('graph_connect', {
        from_node_id: id, from_output: 0, to_node_id, to_input: 'seed'
      })
      expect(connect.ok, connect.error).toBe(true)
    }
    await page.evaluate(({ id, mode, initial }) => {
      const app = (window as any).app
      const node = app.rootGraph.getNodeById(id)
      node.widgets[0].value = initial
      node.widgets.find((w: any) => w.name === 'control_after_generate').value = mode
      app.extensionManager.workflow.activeWorkflow.changeTracker.checkState()
    }, { id, mode: shared ? 'increment' : scenario, initial: START_SEED })
    await interceptPrompts(page)
    const reply = await mockBridge.command('graph_run', {
      batch_count: 4, to_node_id: SAVE_IMAGE_ID
    }, 45_000)
    const posted = await readPosted(page)
    expect(reply.ok, reply.error).toBe(true)
    expect(posted).toHaveLength(4)
    expect(posted.every(p => p.scoped)).toBe(true)
    const seeds = posted.map(p => p.seed)
    const controls = reply.result.batch_controls ?? []
    if (shared || scenario === 'fixed') {
      expect(seeds).toEqual(Array(4).fill(START_SEED))
      expect(await page.evaluate(id => (window as any).app.rootGraph.getNodeById(id).widgets[0].value, id))
        .toBe(START_SEED)
      if (shared) {
        expect(reply.result.repeating_controls).toEqual(expect.arrayContaining([
          expect.objectContaining({ node_id: String(id) })
        ]))
      }
    } else {
      expect(new Set(seeds).size).toBe(4)
      if (scenario === 'increment') expect(seeds).toEqual([707000, 707001, 707002, 707003])
      expect(controls).toEqual([expect.objectContaining({ node_id: String(id), advanced: true })])
      expect(reply.result.repeating_controls ?? []).toEqual([])
    }
  })
}

test('#2169 a legacy two-argument API wrapper cannot expand a scoped run', async ({
  page, panel, mockBridge,
}) => {
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  await loadFixtureGraph(page, 'fixed')
  await interceptPrompts(page)
  await page.evaluate(() => {
    const app = (window as any).app
    const api = (window as any).comfyAPI.api.api
    const queue = app.queuePrompt.bind(app)
    const send = api.queuePrompt.bind(api)
    app.queuePrompt = (...args: any[]) => queue(...args)
    api.queuePrompt = (number: number, prompt: unknown) => send(number, prompt)
  })
  const reply = await mockBridge.command('graph_run', { to_node_id: SAVE_IMAGE_ID }, 45_000)
  const posted = await readPosted(page)
  expect(reply.ok, JSON.stringify(reply)).toBeTruthy()
  expect(posted).toEqual([{ seed: START_SEED, scoped: true }])
})
