import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const dir = mkdtempSync(path.join(tmpdir(), 'share-'))
Object.assign(process.env, { OUT_DIR: dir, BOT_LAUNCHER: 'process', SETTINGS_FILE: path.join(dir, 's.json'), AUTH_FILE: path.join(dir, 'a.json') })
const share = await import('./share.js')
const store = await import('./store.js')
await store.init?.()
test.after(() => rmSync(dir, { recursive: true, force: true }))

const NOTES = '## Summary\nWe launch on the **18th**.\n\n## Attendees\nSam, Priya\n\n## Action items\n- **Sam**: Tell the partners — due Friday\n\n## What was shown\n- A budget\n'
const meeting = async (extra = {}) => {
  const rec = await store.create({ url: 'https://teams.microsoft.com/x', platform: 'microsoft', botName: 'Buddy' })
  mkdirSync(store.meetingDir(rec.id), { recursive: true }); writeFileSync(path.join(store.meetingDir(rec.id), 'summary.md'), NOTES); writeFileSync(path.join(store.meetingDir(rec.id), 'transcript.txt'), 'Sam: a secret')
  await store.update(rec.id, { status: 'done', share: 'waiting', title: 'Launch', recordingSince: '2026-12-11T03:00:00Z', endedAt: new Date().toISOString(), ...extra })
  return store.get(rec.id)
}
const never = () => assert.fail('posted')

test('it shows what people would see, in parts, and never the transcript', async () => {
  const p = await share.preview(await meeting())
  assert.deepEqual(p.parts.map(x => [x.title, x.on]), [['Summary', true], ['Attendees', false], ['Action items', true], ['What was shown', false]])
  assert.match(p.parts[0].text, /^SUMMARY\nWe launch on the 18th\.$/); assert.match(p.heading, /^Meeting notes: Launch \(Friday 11 December\)$/)
  assert.equal(p.canPost, false); assert.ok(!JSON.stringify(p).includes('secret')); assert.equal(p.state, 'waiting')
})

test('changing it shares nothing, and is still there next time', async () => {
  const rec = await meeting()
  await share.keepDraft(rec, 'My own words')
  assert.equal((await share.preview(rec)).draft, 'My own words'); assert.equal((await store.get(rec.id)).share, 'waiting')
  await assert.rejects(share.keepDraft(rec, '   '), /nothing in it/)
})

test('only their yes shares it, and what they approved is what goes', async () => {
  const rec = await meeting()
  const r = await share.answer(rec, { how: 'copied', text: 'Approved text' }, { post: never })
  assert.equal(r.state, 'shared'); const now = await store.get(rec.id); assert.deepEqual([now.share, now.sharedHow], ['shared', 'copied']); assert.equal((await share.preview(now)).draft, 'Approved text')
  const no = await meeting(); await share.answer(no, { how: 'none' }, { post: never }); assert.equal((await store.get(no.id)).share, 'kept')
})

test('it does not pretend to post where it cannot', async () => {
  const rec = await meeting({ chatThreadId: '19:abc@thread.v2' })
  assert.match((await share.preview(rec)).chatUrl, /^https:\/\/teams\.microsoft\.com\/l\/chat\/19%3Aabc%40thread\.v2\//)
  await assert.rejects(share.answer(rec, { how: 'chat', text: 'x' }, { post: never }), /can’t post/); assert.equal((await store.get(rec.id)).share, 'waiting')
  for (const bad of [{}, { how: 'everyone', text: 'x' }, { how: 'copied', text: '' }]) await assert.rejects(share.answer(rec, bad, { post: never }))
})

test('nothing to share until there are notes', async () => {
  await assert.rejects(share.preview(await meeting({ status: 'summarising' })), /no notes/)
})

test('they are told about ones from the last day, once written', async () => {
  const old = await meeting({ endedAt: '2026-01-01T00:00:00Z' }), fresh = await meeting(), done = await meeting({ share: 'shared' })
  assert.deepEqual(share.waiting([old, fresh, done]), [{ id: `share:${fresh.id}`, meeting: fresh.id }])
})
