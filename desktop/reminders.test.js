import test from 'node:test'
import assert from 'node:assert/strict'
import { candidates, finishReminder } from './reminders.js'

const now = Date.parse('2026-10-05T01:00:00Z')
const meeting = { id: 'test-1', status: 'scheduled', platform: 'Teams', joinAt: new Date(now + 300_000).toISOString() }
test('meeting window includes five minutes, excludes distant, cancelled and stale meetings', () => {
  assert.equal(candidates([meeting], {}, now)[0].title, 'Meeting in 5 min')
  assert.equal(candidates([meeting], {}, now - 1).length, 0)
  assert.equal(candidates([{ ...meeting, status: 'cancelled' }], {}, now).length, 0)
  assert.equal(candidates([meeting], {}, now + 360_000).length, 0)
})
test('snooze and acknowledgements survive serialized state', () => {
  const state = {}
  const reminder = candidates([meeting], state, now)[0]
  finishReminder(state, reminder, true, now)
  assert.equal(candidates([meeting], JSON.parse(JSON.stringify(state)), now + 299_999).length, 0)
  assert.equal(candidates([meeting], state, now + 300_000).length, 1)
  finishReminder(state, reminder, false, now + 300_000)
  assert.equal(candidates([meeting], state, now + 300_001).length, 0)
})
test('rescheduling produces a fresh reminder', () => {
  const state = {}
  finishReminder(state, candidates([meeting], state, now)[0], false, now)
  assert.equal(candidates([{ ...meeting, joinAt: new Date(now + 240_000).toISOString() }], state, now).length, 1)
})
test('only recently completed meetings with successfully written notes alert', () => {
  const done = { id: 'done', status: 'done', endedAt: new Date(now - 10_000).toISOString(), summaryProvider: 'azure-openai' }
  assert.equal(candidates([done], {}, now)[0].kind, 'notes')
  for (const changes of [{ summaryProvider: null }, { summaryError: 'failed' }, { status: 'summarising' }, { endedAt: new Date(now - 86_400_001).toISOString() }]) {
    assert.equal(candidates([{ ...done, ...changes }], {}, now).length, 0)
  }
})
test('explicit notes require authorized meeting visibility and become due at chosen time', () => {
  const state = { notes: [{ key: 'note:1', id: meeting.id, at: now, text: 'Send recap' }] }
  assert.equal(candidates([], state, now).length, 0)
  assert.equal(candidates([{ ...meeting, status: 'done' }], state, now - 1).length, 0)
  const reminder = candidates([{ ...meeting, status: 'done' }], state, now)[0]
  assert.equal(reminder.text, 'Send recap')
  finishReminder(state, reminder, false, now)
  assert.equal(state.notes.length, 0)
})
test('spoken reminders come due at their time and go once done', () => {
  const state = { personal: [{ key: 'personal:1', at: now + 60_000, text: 'Call Alex' }] }
  assert.equal(candidates([], state, now).length, 0)
  const due = candidates([], state, now + 60_000)[0]
  assert.equal(due.kind, 'personal'); assert.equal(due.text, 'Call Alex')
  finishReminder(state, due, 10, now + 60_000)
  assert.equal(candidates([], state, now + 60_000 + 599_999).length, 0)
  assert.equal(candidates([], state, now + 60_000 + 600_000).length, 1)
  finishReminder(state, due, false, now + 700_000)
  assert.equal(state.personal.length, 0)
})
