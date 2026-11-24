import test from 'node:test'
import assert from 'node:assert/strict'
import { bridgeFileAddressOpener, resolveSidebarSessionId } from '../lib/client/file-address-bridge.js'
import { parseFileAddress } from '../lib/client/file-address.js'
import { createFilesStore } from '../lib/client/files-store.js'
import { filePathFromArtifactCardTarget } from '../lib/client/file-card-bridge.js'
import { officialRightbarEntryVisible, rightbarPanelIsVisible, rightbarPresentationForTarget } from '../lib/client/rightbar-entry.js'
import { JSDOM } from 'jsdom'

const address = 'dsh-resource://file/session/current/reports/output.md'

test('bridges current-session file resources into the soup preview', () => {
  const calls = []
  const service = {
    openResource: (...args) => { calls.push(['original', ...args]); return 'original result' },
  }
  const opened = []
  const dispose = bridgeFileAddressOpener(service, {
    getActiveSessionId: () => 'current',
    openFileAddressInSoup: (value, sessionId) => { opened.push([value, sessionId]); return Promise.resolve(true) },
  })

  assert.equal(typeof dispose, 'function')
  assert.equal(service.openResource(address), undefined)
  assert.deepEqual(opened, [[address, null]])
  assert.deepEqual(calls, [])

  assert.equal(service.openResource('dsh-resource://other/session/current/x'), 'original result')
  assert.deepEqual(calls, [['original', 'dsh-resource://other/session/current/x', undefined]])

  dispose()
  assert.equal(service.openResource(address), 'original result')
  assert.deepEqual(calls.at(-1), ['original', address])
  assert.equal(service.__dshSoupFileBridge, undefined)
})

test('does not hijack a file address from another session', () => {
  const calls = []
  const service = {
    openResource: (...args) => { calls.push(args); return 'original result' },
    openResourceIn: (...args) => { calls.push(args); return 'original-in result' },
  }
  const dispose = bridgeFileAddressOpener(service, {
    getActiveSessionId: () => 'current',
    openFileAddressInSoup: () => { throw new Error('must not open') },
  })

  assert.equal(service.openResourceIn('other', 'dsh-resource://file/session/other/x.txt'), 'original-in result')
  assert.deepEqual(calls, [['other', 'dsh-resource://file/session/other/x.txt', undefined]])
  dispose()
})

test('uses the official sidebar mounted session when soup tracking is stale', () => {
  const calls = []
  const service = {
    mounted: { getSnapshot: () => 'current' },
    openResource: (...args) => { calls.push(args); return 'original result' },
  }
  const opened = []
  const dispose = bridgeFileAddressOpener(service, {
    getActiveSessionId: () => 'stale',
    openFileAddressInSoup: (value, sessionId) => { opened.push([value, sessionId]); return true },
  })

  assert.equal(resolveSidebarSessionId(service, 'stale'), 'current')
  assert.equal(service.openResource(address), undefined)
  assert.deepEqual(opened, [[address, null]])
  assert.deepEqual(calls, [])
  dispose()
})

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

test('opens the rightbar fullscreen in a narrow Harness frame', () => {
  const frame = {
    nodeType: 1,
    querySelector: (selector) => selector === '[data-rightbar-col]' ? {} : null,
    getBoundingClientRect: () => ({ width: 448 }),
    parentElement: null,
  }
  assert.deepEqual(rightbarPresentationForTarget(frame, 1200), {
    track: false, fullscreen: true, width: 448,
  })
  assert.deepEqual(rightbarPresentationForTarget(frame, 1200), rightbarPresentationForTarget(frame, 1200))
})

test('does not treat an offscreen retained explorer as visible', () => {
  const offscreen = {
    ownerDocument: { defaultView: { innerWidth: 2048, innerHeight: 1000, getComputedStyle: () => ({ display: 'flex', visibility: 'visible', opacity: '1' }) } },
    getBoundingClientRect: () => ({ width: 300, height: 1000, left: 2048, right: 2348, top: 0, bottom: 1000 }),
  }
  const visible = {
    ownerDocument: offscreen.ownerDocument,
    getBoundingClientRect: () => ({ width: 300, height: 1000, left: 1748, right: 2048, top: 0, bottom: 1000 }),
  }
  assert.equal(rightbarPanelIsVisible(offscreen, 2048, 1000), false)
  assert.equal(rightbarPanelIsVisible(visible, 2048, 1000), true)
})

test('detects when Harness omits its rightbar entry', () => {
  const dom = new JSDOM('<div></div>')
  assert.equal(officialRightbarEntryVisible(dom.window.document), false)
  const button = dom.window.document.createElement('button')
  button.setAttribute('data-sidebar-right-expand', '')
  button.getBoundingClientRect = () => ({ width: 28, height: 28 })
  dom.window.document.body.appendChild(button)
  assert.equal(officialRightbarEntryVisible(dom.window.document), true)
})

test('falls back to the tracked session before the official sidebar publishes its mounted session', () => {
  assert.equal(resolveSidebarSessionId({ mounted: { getSnapshot: () => undefined } }, 'current'), 'current')
})

test('routes the current Harness absolute-path artifact address into soup', async () => {
  // Current Harness fileAddressFor() keeps a leading slash inside the session
  // scope when the artifact sits outside the Session workspace root.
  const artifactAddress = 'dsh-resource://file/session/current//workspace/reports/output%20final.md'
  assert.deepEqual(parseFileAddress(artifactAddress), {
    scope: 'session', sessionId: 'current', path: '/workspace/reports/output final.md',
  })

  const originalCalls = []
  class SidebarRightFixture {
    mounted = { getSnapshot: () => undefined }
    openResource(...args) { originalCalls.push(args) }
  }
  const service = new SidebarRightFixture()
  const state = { cwd: '/workspace/current', files: { list: [], active: null } }
  const reads = []
  const files = createFilesStore({
    T: (key) => key,
    rpc: async (action, args) => {
      reads.push([action, args])
      return { ok: true, kind: 'text', content: 'artifact', size: 8, mtime: 1 }
    },
    setState: () => {},
    getState: () => state,
    refresh: () => {},
    baseName: (path) => path.split('/').at(-1),
    defaultCwd: async () => { throw new Error('absolute paths do not need cwd resolution') },
    getActiveSessionId: () => resolveSidebarSessionId(service, 'current'),
    getTrackedSessionId: () => 'current',
  })
  const pending = []
  const dispose = bridgeFileAddressOpener(service, {
    getActiveSessionId: () => 'current',
    openFileAddressInSoup: (address, sessionId) => {
      const task = files.openFileAddressInSoup(address, sessionId)
      pending.push(task)
      return task
    },
  })

  // The updated Deliverables card calls Chat's openFile(), which forwards the
  // generated dsh-resource address to sidebarRight.openResource().
  service.openResource(artifactAddress)
  await Promise.all(pending)

  assert.deepEqual(originalCalls, [])
  assert.deepEqual(reads[0], ['read', { path: '/workspace/reports/output final.md', sessionId: 'current' }])
  dispose()
})

test('resolves a relative artifact against its own session when the tracked cwd is stale', async () => {
  let state = { cwd: '/workspace/old', files: { list: [], active: null } }
  const calls = []
  const files = createFilesStore({
    T: (key) => key,
    rpc: async (action, args) => {
      calls.push([action, args])
      return { ok: true, kind: 'text', content: 'artifact', size: 8, mtime: 1 }
    },
    setState: (patch) => { state = Object.assign({}, state, patch) },
    getState: () => state,
    refresh: () => {},
    baseName: (path) => path.split('/').at(-1),
    defaultCwd: async (sessionId) => {
      assert.equal(sessionId, 'current')
      return '/workspace/current'
    },
    getActiveSessionId: () => 'current',
    getTrackedSessionId: () => 'previous',
  })

  await files.openFileAddressInSoup('dsh-resource://file/session/current/reports/output.md')

  assert.deepEqual(calls[0], ['read', { path: '/workspace/current/reports/output.md', sessionId: 'current' }])
})
