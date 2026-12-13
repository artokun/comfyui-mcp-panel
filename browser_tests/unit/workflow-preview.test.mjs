import assert from 'node:assert/strict'
import test from 'node:test'
import { canPreviewWorkflow, drawWorkflowPreview } from '../../web/js/lib/workflow-preview.js'

test('a missing, oversized or unusable saved graph falls back to the snapshot label', () => {
  const node = { id: 1, pos: [-20, 400] }
  assert.equal(canPreviewWorkflow({ nodes: [node] }), true)
  for (const nodes of [undefined, [], [null], [{}], [{ ...node, pos: [1, NaN] }],
    [{ ...node, pos: [1, Infinity] }], [{ ...node, pos: [1, 1e30] }], Array(257).fill(node)]) {
    assert.equal(canPreviewWorkflow({ nodes }), false)
  }
})

test('preview supports both link encodings and never copies widget data or evaluates node markup', t => {
  // Only the SVG primitives used by the read-only renderer are available.
  const old = globalThis.document
  t.after(() => {
    if (old === undefined) delete globalThis.document
    else globalThis.document = old
  })
  globalThis.document = {
    createElementNS(ns, tag) {
      assert.equal(ns, 'http://www.w3.org/2000/svg')
      return {
        tag, attrs: {}, children: [],
        setAttribute(key, value) { this.attrs[key] = value },
        append(...items) { this.children.push(...items) },
        appendChild(child) { this.append(child); return child }
      }
    }
  }
  const nodes = [
    { id: 'a', pos: [-300, -40], type: '<b>node</b>', widgets_values: ['private prompt'] },
    { id: 2, pos: [40, 40], size: [0, -1], flags: { collapsed: true } }
  ]
  for (const link of [[1, 'a', 0, 2, 0, 'IMAGE'], { origin_id: 'a', target_id: 2 }]) {
    const snapshot = { nodes, links: [
      link, null, { origin_id: 2, target_id: 'missing' }, { origin_id: { toString: null }, target_id: 2 }
    ] }
    const before = structuredClone(snapshot)
    const svg = drawWorkflowPreview(snapshot, 'Saved workflow')
    assert.equal(svg.attrs['aria-label'], 'Saved workflow')
    assert.ok(svg.attrs.viewBox.split(' ').map(Number).every(Number.isFinite))
    assert.equal(svg.children.filter(el => el.tag === 'path').length, 1)
    const groups = svg.children.filter(el => el.tag === 'g')
    assert.equal(groups.length, 2)
    assert.equal(groups[0].children.find(el => el.tag === 'title').textContent, '#a <b>node</b>')
    assert.doesNotMatch(JSON.stringify(svg), /private prompt|NaN|Infinity/)
    assert.deepEqual(snapshot, before)
  }
})
