import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const dir = mkdtempSync(path.join(tmpdir(), 'pa-'))
Object.assign(process.env, { OUT_DIR: path.join(dir, 'recordings'), SETTINGS_FILE: path.join(dir, 's.json') })
test.after(() => rmSync(dir, { recursive: true, force: true }))

let windows = [], before = false, pageText = 'A page', signedOut = false, forgotten = 0, asked = 0
const site = name => ({ name, start: 'https://x', home: [], pages: () => [] })
mock.module('./browser.js', { namedExports: {
  SITES: { google: site('Google Calendar'), outlook: { ...site('Outlook.com'), outlook: true } }, usedBefore: async () => before, browserName: async () => 'Edge',
  signIn: site => new Promise(r => { windows.push({ site, r }) }),
  readSite: async () => { if (signedOut) throw Object.assign(new Error('You’re not signed in to Google Calendar in Buddy’s browser'), { code: 'signed-out' }); return [{ url: 'x', text: pageText }] },
  forget: async () => { forgotten++ }, windowOpen: async () => false,
} })
const soon = new Date(Date.now() + 2 * 3600_000), later = new Date(Date.now() + 3 * 3600_000)
const local = d => new Date(d - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
mock.module('./summarise.js', { namedExports: { ask: async () => { asked++; return { provider: 'test', text: JSON.stringify({ events: [{ title: 'Review', start: local(soon), end: local(later), others: ['Priya'] }] }) } } } })
const pa = await import('./pa.js')
const closeWindow = () => { for (const w of windows.splice(0)) w.r() }
const me = { local: true }
const settle = async (until) => { for (let i = 0; i < 100; i++) { const v = await pa.view(me); if (until(v)) return v; await new Promise(r => setTimeout(r, 10)) } assert.fail('never happened') }
const events = v => v.days.flatMap(d => d.events)

test('signing in: the window opens, is closed, and the calendar is read', async () => {
  await pa.addCalendar(me, { kind: 'browser', site: 'google' })
  let v = await pa.view(me)
  assert.deepEqual(v.signingIn, [{ site: 'google', state: 'open' }]); assert.equal(v.calendars.length, 0, 'not connected until it has been read')
  closeWindow()
  v = await settle(x => x.calendars.length === 1)
  assert.deepEqual(v.signingIn, []); assert.equal(v.calendars[0].name, 'Google Calendar')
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
  const after = await settle(x => !x.signingIn.length && !x.calendars[0].error)
  assert.equal(after.calendars.length, 1, 'signing in again does not add it twice')
})

test('closing the window without signing in connects nothing', async () => {
  await pa.addCalendar(me, { kind: 'browser', site: 'outlook' }); signedOut = true; closeWindow()
  const v = await settle(x => x.signingIn[0]?.state === 'failed')
  assert.match(v.signingIn[0].error, /not signed in/); assert.equal(v.calendars.length, 1)
  signedOut = false
})

test('signed in already: it connects without opening a window, and only opens one if that fails', async () => {
  before = true
  await pa.addCalendar(me, { kind: 'browser', site: 'outlook' })
  const v = await settle(x => x.calendars.length === 2); assert.equal(windows.length, 0)
  await pa.removeCalendar(me, v.calendars[1].id); signedOut = true
  await pa.addCalendar(me, { kind: 'browser', site: 'outlook' }); await settle(x => x.signingIn[0]?.state === 'open'); assert.equal(windows.length, 1)
  signedOut = false; closeWindow()
  const w = await settle(x => x.calendars.length === 2); await pa.removeCalendar(me, w.calendars[1].id); before = false
})

test('Outlook is read without asking the AI', async () => {
  const n = asked, at = new Date(Date.now() + 3600_000), words = `${at.toLocaleDateString('en-US', { weekday: 'long' })}, ${at.toLocaleDateString('en-US', { month: 'long', day: '2-digit', year: 'numeric' })}`
  const was = pageText; pageText = `Title: Calendar - Me - Outlook\nPrivate thing, ${at.toTimeString().slice(0, 5)} to 23:59, ${words}, Busy`
  await pa.addCalendar(me, { kind: 'browser', site: 'outlook' }); await settle(x => x.signingIn[0]?.state === 'open'); closeWindow()
  const v = await settle(x => x.calendars.some(c => c.site === 'outlook') && !x.signingIn.length)
  assert.ok(events(v).some(e => e.title === 'Private thing')); assert.equal(asked, n)
  await pa.removeCalendar(me, v.calendars.find(c => c.site === 'outlook').id); pageText = was
})

test('the calendar only goes with questions that could be about it', () => {
  for (const yes of ['What’s my day like?', 'any clashes', 'when am I free', 'who am I seeing on Monday', 'move it']) assert.ok(pa.aboutCalendar(yes), yes)
  for (const no of ['take a screenshot', 'what’s the capital of France?', 'latest news headlines', 'find my budget spreadsheet']) assert.ok(!pa.aboutCalendar(no), no)
})

test('two can be signed in to in the one window, and each is read when it closes', async () => {
  await pa.addCalendar(me, { kind: 'browser', site: 'google' }); await pa.addCalendar(me, { kind: 'browser', site: 'outlook' }); await pa.addCalendar(me, { kind: 'browser', site: 'outlook' })
  assert.deepEqual((await pa.view(me)).signingIn.map(x => [x.site, x.state]).sort(), [['google', 'open'], ['outlook', 'open']])
  assert.equal(windows.length, 3, 'pressed again, it is shown again')
  closeWindow()
  const v = await settle(x => !x.signingIn.length)
  assert.deepEqual(v.calendars.map(c => c.site), ['google', 'outlook'])
  await pa.removeCalendar(me, v.calendars[1].id); assert.equal(forgotten, 0, 'one is still connected')
})

test('removing the last one signs out of it, and nothing read is kept on disk', async () => {
  const saved = readFileSync(path.join(dir, 'pa.json'), 'utf8')
  assert.ok(!saved.includes('Review') && !saved.includes('Priya'))
  const v = await pa.view(me)
  await pa.removeCalendar(me, v.calendars[0].id)
  assert.equal(forgotten, 1); assert.equal((await pa.view(me)).calendars.length, 0)
  await assert.rejects(pa.addCalendar(me, { kind: 'browser', site: 'nonsense' }), /Choose which/)
})
