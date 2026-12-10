import test from 'node:test'
import assert from 'node:assert/strict'
import { lastDue, nextDue, applyRun, parseJson } from './heartbeat.js'

const at = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi)
const TIMES = ['07:00', '10:00', '13:00', '16:00']

test('the last run due is the latest slot today, or the last weekday’s last slot', () => {
  // Thursday 8 October 2026
  assert.deepEqual(lastDue(at(2026, 10, 8, 11, 30), TIMES), at(2026, 10, 8, 10))
  assert.deepEqual(lastDue(at(2026, 10, 8, 10, 0), TIMES), at(2026, 10, 8, 10))
  assert.deepEqual(lastDue(at(2026, 10, 8, 6, 0), TIMES), at(2026, 10, 7, 16))
  // Monday before 7am: Friday's last, never the weekend
  assert.deepEqual(lastDue(at(2026, 10, 12, 6, 0), TIMES), at(2026, 10, 9, 16))
  // The nightly reflection runs at weekends too
  assert.deepEqual(lastDue(at(2026, 10, 11, 3, 0), ['02:45'], { weekdays: false }), at(2026, 10, 11, 2, 45))
})

test('the next run skips the weekend', () => {
  assert.deepEqual(nextDue(at(2026, 10, 8, 11, 30), TIMES), at(2026, 10, 8, 13))
  assert.deepEqual(nextDue(at(2026, 10, 9, 17, 0), TIMES), at(2026, 10, 12, 7))
})

test('the AI’s answer is found even when wrapped in other text', () => {
  assert.deepEqual(parseJson('Here you go:\n```json\n{"findings": []}\n```'), { findings: [] })
  assert.equal(parseJson('no json here'), null)
  assert.equal(parseJson('{broken'), null)
})

test('findings join the inbox once, done ones close, and bad values are made safe', () => {
  const now = '2026-10-08T01:00:00.000Z'
  const me = { inbox: [{ id: 'aaaa1111', priority: 'P1', title: 'Reply to Aroha about the Q3 budget', status: 'open', createdAt: '2026-10-07T01:00:00.000Z' }] }
  const added = applyRun(me, {
    findings: [
      { priority: 'P0', title: 'Send the lease to legal by 5pm', detail: 'Asked by Alex this morning.', confidence: 'high', source: 'email from Alex', next_step: 'Forward the signed PDF.' },
      { priority: 'P1', title: 'Reply to Aroha about the Q3 budget!', detail: 'Same as before.' },
      { priority: 'urgent', title: 'Book the offsite room', confidence: 'certain' },
      { priority: 'P2', title: '' },
    ],
    resolved: ['aaaa1111', 'not-an-item'],
  }, now)
  assert.deepEqual(added.map(i => [i.priority, i.title]), [['P0', 'Send the lease to legal by 5pm'], ['P2', 'Book the offsite room']])
  assert.equal(added[0].nextStep, 'Forward the signed PDF.')
  assert.equal(added[1].confidence, 'medium')
  assert.equal(me.inbox.find(i => i.id === 'aaaa1111').status, 'done')
  assert.equal(me.inbox.filter(i => i.status === 'open').length, 2)
  // Run again with the same finding: no repeat.
  assert.equal(applyRun(me, { findings: [{ priority: 'P0', title: 'Send the lease to legal by 5pm' }] }, now).length, 0)
  assert.equal(applyRun(me, null, now).length, 0)
})
