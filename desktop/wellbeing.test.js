import test from 'node:test'
import assert from 'node:assert/strict'
import { wellbeingCandidate, wellbeingShown, finishWellbeing, noteActivity, wellbeingState } from './wellbeing.js'

const start = Date.parse('2026-10-05T01:00:00Z')
const min = n => n * 60_000

test('nothing is due at first; the eyes reminder comes after 30 minutes at the computer', () => {
  const state = {}
  assert.equal(wellbeingCandidate(state, { now: start }), null)
  assert.equal(wellbeingCandidate(state, { now: start + min(29) }), null)
  const r = wellbeingCandidate(state, { now: start + min(30) })
  assert.equal(r.care, 'eyes'); assert.equal(r.kind, 'wellbeing'); assert.equal(r.speak, true)
})

test('never during a meeting, while away, or within ten minutes of the last one', () => {
  const state = {}
  wellbeingState(state, start)
  assert.equal(wellbeingCandidate(state, { now: start + min(50), inMeeting: true }), null)
  assert.equal(wellbeingCandidate(state, { now: start + min(50), idleSeconds: 400 }), null)
  const first = wellbeingCandidate(state, { now: start + min(50) })
  wellbeingShown(state, start + min(50))
  finishWellbeing(state, first, false, start + min(50))
  assert.equal(wellbeingCandidate(state, { now: start + min(55) }), null)
  assert.ok(wellbeingCandidate(state, { now: start + min(60) }))
})

test('done restarts that timer; snooze brings it back in ten minutes', () => {
  const state = {}
  wellbeingState(state, start)
  const eyes = wellbeingCandidate(state, { now: start + min(30) })
  finishWellbeing(state, eyes, true, start + min(30))
  assert.notEqual(wellbeingCandidate({ ...state, wellbeing: { ...state.wellbeing, shownAt: 0 } }, { now: start + min(35) })?.care, 'eyes')
  assert.equal(wellbeingCandidate(state, { now: start + min(40) }).care, 'eyes')
  finishWellbeing(state, eyes, false, start + min(40))
  assert.equal(state.wellbeing.last.eyes, start + min(40))
})

test('a break of five minutes restarts the movement timers but not water', () => {
  const state = {}
  wellbeingState(state, start)
  noteActivity(state, 600, start + min(44))
  noteActivity(state, 0, start + min(45))
  assert.equal(state.wellbeing.last.move, start + min(45))
  assert.equal(state.wellbeing.last.water, start)
  assert.equal(wellbeingCandidate(state, { now: start + min(46) }).care, 'water')
})

test('switched off, or one kind off, stays quiet', () => {
  const state = {}
  wellbeingState(state, start).enabled = false
  assert.equal(wellbeingCandidate(state, { now: start + min(120) }), null)
  const one = {}
  const w = wellbeingState(one, start)
  for (const k of ['water', 'move', 'posture']) w.kinds[k].on = false
  assert.equal(wellbeingCandidate(one, { now: start + min(120) }).care, 'eyes')
})

test('snoozing for a chosen number of minutes', () => {
  const state = {}
  wellbeingState(state, start)
  const eyes = wellbeingCandidate(state, { now: start + min(30) })
  finishWellbeing(state, eyes, 60, start + min(30))
  assert.equal(state.wellbeing.snoozed.eyes, start + min(90))
})
