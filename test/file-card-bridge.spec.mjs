import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { filePathFromArtifactCardTarget } from '../lib/client/file-card-bridge.js'

test('extracts paths from both current Harness artifact card variants', () => {
  const dom = new JSDOM(
    '<div data-presented-file>' +
    '<button type="button" title="/Users/example/22_cspu_allowablecost_detail_strategy.py">preview</button>' +
    '</div>' +
    '<div data-changed-files>' +
    '<button type="button" aria-describedby=":r3c:">changed</button>' +
    '<span id=":r3c:" hidden>/private/tmp/dsh-soup-e2e-fixture/artifact.py</span>' +
    '</div>',
  )
  const presented = dom.window.document.querySelector('[data-presented-file] button')
  const changed = dom.window.document.querySelector('[data-changed-files] button')
  assert.equal(filePathFromArtifactCardTarget(presented), '/Users/example/22_cspu_allowablecost_detail_strategy.py')
  assert.equal(filePathFromArtifactCardTarget(changed), '/private/tmp/dsh-soup-e2e-fixture/artifact.py')
  assert.equal(filePathFromArtifactCardTarget(dom.window.document.body), null)
})
