import test from 'node:test'
import assert from 'node:assert/strict'
import { nextAlert, tell, tellAgain } from './alerts.js'

const now = new Date(2026, 11, 11, 14, 0).getTime()      // a Friday, 2pm
const email = { id: 'mail:a:1', from: 'Sam Lee <sam@example.com>', why: 'Wants the secret budget by 5pm.', urgent: true }
const clash = { id: 'clash:x', title: '“Design review” and “Planning” overlap today', start: new Date(now + 3600_000).toISOString() }
const soon = { id: 'soon:y', title: 'Stand-up', start: new Date(now + 5 * 60_000).toISOString(), canJoin: true }

test('the most pressing first, each told once', () => {
  const state = {}, news = { emails: [email], clashes: [clash], soon: [soon] }, order = []
  for (let a; (a = nextAlert(news, state, now));) { order.push(a.kind); tell(state, a.ids, now) }
  assert.deepEqual(order, ['soon', 'email', 'clash'])
})
test('several of a kind are told together', () => {
  const a = nextAlert({ emails: [email, { ...email, id: 'mail:b:1', from: 'Priya', urgent: false }] }, {}, now)
  assert.deepEqual(a.ids, ['mail:a:1', 'mail:b:1']); assert.equal(a.title, '2 emails need you')
})
test('what is heard never says what it is about', () => {
  const a = nextAlert({ emails: [email] }, {}, now), b = nextAlert({ clashes: [clash] }, {}, now)
  for (const said of [a.say, a.title]) assert.ok(!/budget|@/.test(said))
  for (const said of [b.say, b.title]) assert.ok(!/Design|Planning/.test(said))
  assert.equal(b.say, 'Two of your meetings clash today at 3pm.')
})
test('something new in the same thread is told again', () => {
  const state = {}; tell(state, [email.id], now)
  assert.equal(nextAlert({ emails: [email] }, state, now), null)
  assert.ok(nextAlert({ emails: [{ ...email, id: 'mail:a:2' }] }, state, now))
})
test('snoozed, it comes back', () => {
  const state = {}; tell(state, [email.id], now); tellAgain(state, [email.id], 10, now)
  assert.equal(nextAlert({ emails: [email] }, state, now + 9 * 60_000), null)
  assert.ok(nextAlert({ emails: [email] }, state, now + 10 * 60_000))
  tell(state, [email.id], now + 10 * 60_000); assert.equal(nextAlert({ emails: [email] }, state, now + 11 * 60_000), null)
})
test('quiet at night and at weekends', () => {
  const night = new Date(2026, 11, 11, 21, 0).getTime(), sat = new Date(2026, 11, 12, 11, 0).getTime()
  assert.equal(nextAlert({ emails: [email], clashes: [clash] }, {}, night), null); assert.equal(nextAlert({ soon: [soon] }, {}, night).kind, 'soon')
  assert.equal(nextAlert({ clashes: [clash] }, {}, sat), null); assert.equal(nextAlert({ emails: [email] }, {}, sat).kind, 'email')
  assert.equal(nextAlert({ soon: [soon] }, { alerts: { soon: false } }, now), null, 'meetings can be left out')
})
