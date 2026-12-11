import test from 'node:test'
import assert from 'node:assert/strict'
import { callsIn, matchCalls, teamsMeeting, createCallWatch } from './calls.js'

const w = (app, title) => ({ app, title })

test('a Teams meeting is told apart from the rest of Teams', () => {
  assert.equal(teamsMeeting('Weekly sync | Microsoft Teams'), 'Weekly sync')
  assert.equal(teamsMeeting('(3) Meeting compact view | Weekly sync | Microsoft Teams'), 'Weekly sync')
  for (const not of ['Chat | Sam Lee | Microsoft Teams', 'Calendar | Calendar | Microsoft Teams', 'Microsoft Teams', 'Report.docx - Word', '']) assert.equal(teamsMeeting(not), null, not)
})

test('a call is an app with the microphone, not a window left open', () => {
  assert.deepEqual(callsIn({ mic: [], windows: [w('ms-teams', 'Weekly sync | Microsoft Teams')] }), [])
  const [teams] = callsIn({ mic: ['ms-teams'], windows: [w('ms-teams', 'Chat | Sam | Microsoft Teams'), w('ms-teams', 'Weekly sync | Microsoft Teams')] })
  assert.deepEqual([teams.name, teams.title, teams.platform], ['Teams', 'Weekly sync', 'microsoft'])
  assert.equal(callsIn({ mic: [], windows: [w('zoom', 'Zoom Meeting')] })[0].name, 'Zoom', 'muted in Zoom still counts')
  assert.equal(callsIn({ mic: ['chrome'], windows: [w('chrome', 'Meet - abc-defg-hij - Google Chrome')] })[0].link, 'https://meet.google.com/abc-defg-hij')
  assert.deepEqual(callsIn({ mic: ['slack', 'buddy'], windows: [] }), [], 'not ones Buddy cannot join')
})

test('what it is comes from the calendar', () => {
  const on = [{ key: 'a', title: 'Weekly sync', canJoin: true }, { key: 'b', title: 'Design review', canJoin: true }, { key: 'c', title: 'No link', canJoin: false }]
  const teams = (title = null) => [{ app: 'ms-teams', name: 'Teams', platform: 'microsoft', title, link: null }]
  const go = (title, list = on, meetings = []) => matchCalls(teams(title), { on: list, meetings })[0]
  assert.equal(go('Weekly Sync').pick.key, 'a'); assert.deepEqual(go('Weekly Sync').options.map(o => o.key), ['b'])
  assert.equal(go(null).pick, null, 'two on at once: ask which'); assert.equal(go(null, [on[0]]).pick.key, 'a')
  assert.equal(go('Call with Sam', [on[0]]).pick, null, 'a call by another name is another call'); assert.equal(go('Call with Sam', [on[0]]).options[0].key, 'a')
  assert.equal(go('Weekly sync', on, [{ platform: 'microsoft', status: 'recording' }]).going, true); assert.equal(go('Weekly sync', on, [{ platform: 'zoom', status: 'recording' }]).going, false)
  assert.deepEqual(matchCalls([{ app: 'msedge', name: 'Edge', title: null, link: null }], { on: [] }), [], 'the microphone in a browser is not a call by itself')
})

test('it asks once, when sure, and again only for another call', async () => {
  let t = 0, calls = [], asked = [], lists = []
  const teams = { name: 'Teams', title: 'Weekly sync', pick: { key: 'a', title: 'Weekly sync' }, options: [], going: false }
  const watch = createCallWatch({ look: async () => calls, ask: c => asked.push(c.pick.key), changed: l => lists.push(l.length), now: () => t })
  const tick = async () => { t += 15_000; await watch.tick() }
  calls = [teams]; await tick(); assert.deepEqual(asked, [], 'seen once could be a mic test')
  await tick(); await tick(); assert.deepEqual(asked, ['a']); assert.deepEqual(lists, [1])
  watch.dismiss(watch.waiting()[0].id); await tick(); assert.deepEqual(asked, ['a'], 'not now means not now'); assert.deepEqual(lists, [1, 0])
  assert.equal((await watch.check()).length, 1, 'but the button still finds it'); assert.deepEqual(lists, [1, 0, 1])
  calls = []; for (let i = 0; i < 5; i++) await tick(); assert.deepEqual(watch.waiting(), [], 'over')
  calls = [{ ...teams, pick: { key: 'b', title: 'Next' } }]; await tick(); await tick(); assert.deepEqual(asked, ['a', 'b'])
  calls = [{ ...teams, pick: { key: 'c', title: 'Later' }, going: true }]; await tick(); await tick(); assert.deepEqual(asked, ['a', 'b'], 'Buddy is there already')
})

test('a window closing does not make it another call', async () => {
  let t = 0, calls = [], asked = 0
  const teams = { name: 'Teams', title: 'Weekly sync', pick: { key: 'a', title: 'Weekly sync' }, options: [], going: false }
  const watch = createCallWatch({ look: async () => calls, ask: () => asked++, now: () => t })
  for (const c of [teams, { ...teams, title: null, pick: null }, teams, { ...teams, title: null, pick: null }, teams]) { calls = [c]; t += 15_000; await watch.tick() }
  assert.equal(asked, 1); assert.equal(watch.waiting().length, 1); assert.equal(watch.waiting()[0].pick.key, 'a')
})

test('switched off, it does not ask, but looks when told to', async () => {
  const watch = createCallWatch({ look: async () => [{ name: 'Zoom', pick: null, options: [], going: false }], ask: () => assert.fail('asked'), asking: () => false })
  await watch.tick(); await watch.tick(); await watch.tick()
  assert.deepEqual(watch.waiting(), []); assert.equal((await watch.check()).length, 1)
})
