import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const dir = mkdtempSync(path.join(tmpdir(), 'pa-'))
Object.assign(process.env, { OUT_DIR: path.join(dir, 'recordings'), SETTINGS_FILE: path.join(dir, 's.json') })
test.after(() => rmSync(dir, { recursive: true, force: true }))

let closeWindow, pageText = 'A page', signedOut = false, forgotten = 0, asked = 0
const site = name => ({ name, start: 'https://x', home: [], pages: () => [] })
mock.module('./browser.js', { namedExports: {
  SITES: { google: site('Google Calendar'), outlook: site('Outlook.com') }, browserName: async () => 'Edge',
  signIn: () => new Promise(r => { closeWindow = r }),
  readSite: async () => { if (signedOut) throw Object.assign(new Error('You’re not signed in to Google Calendar in Buddy’s browser'), { code: 'signed-out' }); return [{ url: 'x', text: pageText }] },
  forget: async () => { forgotten++ }, windowOpen: async () => false,
} })
const soon = new Date(Date.now() + 2 * 3600_000), later = new Date(Date.now() + 3 * 3600_000)
const local = d => new Date(d - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
mock.module('./summarise.js', { namedExports: { ask: async () => { asked++; return { provider: 'test', text: JSON.stringify({ events: [{ title: 'Review', start: local(soon), end: local(later), others: ['Priya'] }] }) } } } })
const pa = await import('./pa.js')
const me = { local: true }
const settle = async (until) => { for (let i = 0; i < 100; i++) { const v = await pa.view(me); if (until(v)) return v; await new Promise(r => setTimeout(r, 10)) } assert.fail('never happened') }
const events = v => v.days.flatMap(d => d.events)

test('signing in: the window opens, is closed, and the calendar is read', async () => {
  await pa.addCalendar(me, { kind: 'browser', site: 'google' })
  let v = await pa.view(me)
  assert.equal(v.signingIn.state, 'open'); assert.equal(v.calendars.length, 0, 'not connected until it has been read')
  await assert.rejects(pa.addCalendar(me, { kind: 'browser', site: 'outlook' }), /already open/)
  closeWindow()
  v = await settle(x => x.calendars.length === 1)
  assert.equal(v.signingIn, null); assert.equal(v.calendars[0].name, 'Google Calendar')
  assert.deepEqual(events(v).map(e => e.title), ['Review']); assert.equal(events(v)[0].start, new Date(local(soon)).toISOString(), 'times are this computer’s')
})

test('the AI is asked again only when the page has changed', async () => {
  assert.equal(asked, 1)
  await pa.refresh(me, { all: true }); assert.equal(asked, 1)
  pageText = 'A different page'
  await pa.refresh(me, { all: true }); assert.equal(asked, 2)
})

test('signed out later: it says so, and keeps showing what it last read', async () => {
  signedOut = true
  await pa.refresh(me, { all: true })
  const v = await pa.view(me)
  assert.equal(v.calendars[0].code, 'signed-out'); assert.match(v.calendars[0].error, /not signed in/); assert.equal(events(v).length, 1)
  await pa.addCalendar(me, { kind: 'browser', site: 'google' }); signedOut = false; closeWindow()
  const after = await settle(x => !x.signingIn && !x.calendars[0].error)
  assert.equal(after.calendars.length, 1, 'signing in again does not add it twice')
})

test('closing the window without signing in connects nothing', async () => {
  await pa.addCalendar(me, { kind: 'browser', site: 'outlook' }); signedOut = true; closeWindow()
  const v = await settle(x => x.signingIn?.state === 'failed')
  assert.match(v.signingIn.error, /not signed in/); assert.equal(v.calendars.length, 1)
  signedOut = false
})

test('removing the last one signs out of it, and nothing read is kept on disk', async () => {
  const saved = readFileSync(path.join(dir, 'pa.json'), 'utf8')
  assert.ok(!saved.includes('Review') && !saved.includes('Priya'))
  const v = await pa.view(me)
  await pa.removeCalendar(me, v.calendars[0].id)
  assert.equal(forgotten, 1); assert.equal((await pa.view(me)).calendars.length, 0)
  await assert.rejects(pa.addCalendar(me, { kind: 'browser', site: 'nonsense' }), /Choose which/)
})
