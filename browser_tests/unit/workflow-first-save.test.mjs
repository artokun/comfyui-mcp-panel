import assert from 'node:assert/strict'
import test from 'node:test'
import { recoverFirstSaveEdit, retainFirstSaveGraphId } from '../../web/js/lib/workflow-first-save.js'

const uuid = '721bbacf-68ff-4053-9ac6-01e6238d9447'
const graphId = '90ea62c3-eea7-466e-a1f1-193e44cf39be'
const proxy = w => ({ __v_raw: w })
const state = (id, width) => ({
  id, nodes: [{ id: 1, widgets_values: [width] }], extra: { comfyui_mcp: { workflow_uuid: uuid } }
})

class Tracker {
  constructor(workflow, snapshot) {
    this.workflow = workflow
    this.activeState = snapshot
    this.initialState = structuredClone(snapshot)
    this.isLoadingGraph = false
    this._restoringState = false
    this.changeCount = 0
    this.undoQueue = []
  }
  static graphEqual(a, b) { return JSON.stringify(a.nodes) === JSON.stringify(b.nodes) }
  captureCanvasState() {
    assert.equal(this.workflow.changeTracker, this)
    this.undoQueue.push(this.activeState)
    this.activeState = this.workflow.graph.serialize()
    this.workflow.isModified = !Tracker.graphEqual(this.initialState, this.activeState)
  }
}

function fixture() {
  const snapshot = state('copy-id', 704)
  const root = { id: graphId, extra: state(graphId, 704).extra, serialize: () => state(graphId, 1337) }
  const from = { graph: root, isTemporary: true, releaseGraph() {} }
  const to = { graph: null, isModified: false, isPersisted: false, adoptGraph(g) { this.graph = g } }
  const source = from.changeTracker = new Tracker(from, state(graphId, 704))
  source.initialState = state(graphId, 1024)
  source.undoQueue.push(source.initialState)
  const dest = to.changeTracker = new Tracker(to, snapshot)
  const svc = { activeWorkflow: proxy(to), openWorkflows: [proxy(from), proxy(to)] }
  const app = { graph: root, rootGraph: root, canvas: { graph: root }, extensionManager: { workflow: svc } }
  const retain = () => retainFirstSaveGraphId(svc, proxy(from), to)
  function commit() {
    assert.equal(retain(), true)
    dest.initialState = structuredClone(snapshot)
    to.isPersisted = true
    to.adoptGraph(root)
    svc.openWorkflows.shift()
  }
  const recover = () => recoverFirstSaveEdit(from, proxy(to), app, uuid, snapshot)
  return { from, to, root, svc, app, snapshot, source, dest, retain, commit, recover }
}

test('a late edit follows this graph into the saved tab without losing undo or replacing the saved baseline', () => {
  const f = fixture()
  f.commit()
  assert.equal(f.recover(), true)
  assert.equal(f.to.changeTracker, f.source)
  assert.equal(f.from.changeTracker, null)
  assert.equal(f.source.workflow, f.to)
  assert.equal(f.to.isModified, true)
  assert.deepEqual(f.source.initialState, state(graphId, 704))
  assert.deepEqual(f.snapshot, state(graphId, 704))
  assert.deepEqual(f.source.activeState, state(graphId, 1337))
  assert.deepEqual(f.source.undoQueue, [state(graphId, 1024), state(graphId, 704)])
  assert.equal(f.recover(), false)
})

test('do not reuse a graph ID from a persisted, shared, foreign, or unproven source', () => {
  for (const disturb of [
    f => { f.from.isPersisted = true },
    f => { f.to.isPersisted = true },
    f => { f.root.id = 'foreign' },
    f => { f.snapshot.extra.comfyui_mcp.workflow_uuid = 'other' },
    f => { f.svc.activeWorkflow = f.from },
    f => { f.svc.openWorkflows.push({ graph: { id: graphId } }) },
    f => { f.to.graph = {} },
    f => { f.to.adoptGraph = undefined }
  ]) {
    const f = fixture()
    disturb(f)
    assert.equal(f.retain(), false, String(disturb))
    assert.equal(f.snapshot.id, 'copy-id')
  }
})

test('the saved and original trackers remain independent if the fallback cannot prove a safe native capture', () => {
  for (const disturb of [
    f => { f.app.canvas.graph = {} },
    f => { f.to.graph = {} },
    f => { f.to.isModified = true },
    f => { f.svc.activeWorkflow = f.from },
    f => { f.svc.openWorkflows.push(proxy(f.from)) },
    f => { f.source.changeCount = 1 },
    f => { f.source._restoringState = true },
    f => { f.dest.isLoadingGraph = true },
    f => { f.dest.preview = {} },
    f => { f.dest.activeState = structuredClone(f.snapshot) },
    f => { f.source.activeState.nodes.length = 0 },
    f => { f.root.extra.comfyui_mcp.workflow_uuid = 'other' },
    f => { f.root.serialize = () => state(graphId, 704) },
    f => { f.root.serialize = () => { f.svc.activeWorkflow = f.from; return state(graphId, 1337) } },
    f => { Object.freeze(f.source) },
    f => { f.source.captureCanvasState = () => {} },
    f => { f.source.captureCanvasState = () => { throw new Error('cancelled') } }
  ]) {
    const f = fixture()
    f.commit()
    disturb(f)
    assert.equal(f.recover(), false, String(disturb))
    assert.equal(f.from.changeTracker, f.source)
    assert.equal(f.source.workflow, f.from)
    assert.equal(f.to.changeTracker, f.dest)
    assert.equal(f.dest.workflow, f.to)
    assert.equal(f.source.undoQueue.length, 1)
    assert.deepEqual(f.source.initialState, state(graphId, 1024))
  }
})
