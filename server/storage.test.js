import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// A pretend Buddy folder, set up before the store reads where it is.
const root = mkdtempSync(path.join(os.tmpdir(), 'buddy-storage-'))
const out = path.join(root, 'Buddy', 'recordings')
process.env.OUT_DIR = out
process.env.SETTINGS_FILE = path.join(root, 'Buddy', 'settings.json')
const store = await import('./store.js')
const settings = await import('./settings.js')
const storage = await import('./storage.js')

function meeting(id, status = 'done') {
  mkdirSync(path.join(out, id), { recursive: true })
  writeFileSync(path.join(out, id, 'meeting.json'), JSON.stringify({ id, status, url: 'https://teams.microsoft.com/x', createdAt: new Date().toISOString() }))
  writeFileSync(path.join(out, id, 'transcript.txt'), `What was said in ${id}`)
  mkdirSync(path.join(out, id, 'screenshots'))
  writeFileSync(path.join(out, id, 'screenshots', 'one.png'), Buffer.alloc(2048, 7))
}
meeting('2026-12-01-aaaaaaaa')
meeting('2026-12-02-bbbbbbbb')
await store.init()

test('the cloud folders on this computer are found, each one by name', () => {
  const home = path.join(root, 'home')
  for (const d of ['OneDrive', 'OneDrive - Contoso', 'Dropbox', 'iCloudDrive', 'Documents']) mkdirSync(path.join(home, d), { recursive: true })
  const found = storage.places({ home, environment: { OneDriveCommercial: path.join(home, 'OneDrive - Contoso') }, drives: false })
  assert.deepEqual(found.map(p => [p.kind, p.label]), [['onedrive', 'OneDrive - Contoso'], ['onedrive', 'OneDrive'], ['dropbox', 'Dropbox'], ['icloud', 'iCloud Drive']])
  assert.equal(found[0].folder, path.join(home, 'OneDrive - Contoso', 'Buddy'))
})

test('not while Buddy is in a meeting', async () => {
  await assert.rejects(storage.moveTo(path.join(root, 'cloud'), { running: [{ id: 'x' }] }), /in a meeting/)
  assert.equal(readdirSync(out).length, 2)
})

test('not into a folder inside the one they are in', async () => {
  await assert.rejects(storage.moveTo(path.join(out, 'inner')), /inside the one/)
})

test('every meeting moves, whole, and Buddy keeps them there from now on', async () => {
  const to = path.join(root, 'cloud', 'Buddy')
  const now = await storage.moveTo(to)
  assert.equal(now.folder, to)
  assert.equal(now.meetings, 2)
  assert.equal(readFileSync(path.join(to, '2026-12-01-aaaaaaaa', 'transcript.txt'), 'utf8'), 'What was said in 2026-12-01-aaaaaaaa')
  assert.equal(readFileSync(path.join(to, '2026-12-02-bbbbbbbb', 'screenshots', 'one.png')).length, 2048)
  assert.equal(existsSync(path.join(out, '2026-12-01-aaaaaaaa')), false)
  assert.equal(store.meetingDir('2026-12-01-aaaaaaaa'), path.join(to, '2026-12-01-aaaaaaaa'))
  assert.equal((await store.list({ ownerId: null })).length, 2)
  assert.equal(settings.get().folder, to)
  // Buddy's other files stay at home.
  assert.equal(store.HOME, path.join(root, 'Buddy'))
})

test('a folder that already holds a meeting of the same name is refused, and nothing moves', async () => {
  const other = path.join(root, 'other')
  mkdirSync(path.join(other, '2026-12-01-aaaaaaaa'), { recursive: true })
  writeFileSync(path.join(other, '2026-12-01-aaaaaaaa', 'meeting.json'), '{}')
  await assert.rejects(storage.moveTo(other), /same name/)
  assert.equal((await storage.info()).meetings, 2)
})

test('and back to this computer, which clears the choice', async () => {
  const now = await storage.moveTo(out)
  assert.equal(now.standard, true)
  assert.equal(now.kind, 'computer')
  assert.equal(readdirSync(out).length, 2)
  assert.equal(settings.get().folder, undefined)
})
