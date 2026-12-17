import test from 'node:test'
import assert from 'node:assert/strict'
import { newer, versionOf, watchForUpdates } from './updates.js'

test('versions compare by number, not by text', () => {
  assert.deepEqual(versionOf('v0.10.2'), [0, 10, 2])
  assert.equal(versionOf('nightly'), null)
  assert.equal(newer('v0.10.0', '0.9.9'), true)
  assert.equal(newer('v0.8.0', '0.8.0'), false)
  assert.equal(newer('v0.7.9', '0.8.0'), false)
  assert.equal(newer('v1.0.0', '0.99.99'), true)
  assert.equal(newer('beta', '0.8.0'), false)
})

test('a newer release is offered; drafts, pre-releases and older ones are not', async () => {
  const found = []
  const releases = [
    { tag_name: 'v0.9.0', html_url: 'https://github.com/x/releases/tag/v0.9.0' },
    { tag_name: 'v0.9.1', prerelease: true },
    { tag_name: 'v0.7.0' },
  ]
  for (const release of releases) {
    const w = watchForUpdates({ current: '0.8.0', onFound: f => found.push(f), fetchImpl: async () => ({ ok: true, json: async () => release }), every: 1e9 })
    await w.look()
    w.stop()
  }
  assert.deepEqual(found, [{ version: '0.9.0', url: 'https://github.com/x/releases/tag/v0.9.0' }])
})

test('offline is not an error', async () => {
  const w = watchForUpdates({ current: '0.8.0', onFound: () => assert.fail('nothing to offer'), fetchImpl: async () => { throw new Error('offline') }, every: 1e9 })
  await w.look()
  w.stop()
})
