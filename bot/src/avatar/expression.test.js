import test from 'node:test'
import assert from 'node:assert/strict'
import { createListeningActivity } from '../listening-activity.js'
import { createExpressionController } from './expression.js'

test('silence and short clicks do not nod; sustained speech acknowledges only at a pause', () => {
  const events = [], sample = createListeningActivity(event => events.push(event))
  const feed = (level, ms) => { for (let i = 0; i < ms / 20; i++) sample(level) }
  feed(10, 2000); feed(2000, 100); feed(10, 1000)
  assert.deepEqual(events, [])
  feed(2000, 16000)
  assert.ok(events.length > 10, 'long speech refreshes the listening expression')
  assert.ok(events.every(e => e.listening && !e.acknowledge), 'no nod at a segment boundary')
  feed(10, 680)
  assert.equal(events.at(-1).listening, true)
  feed(10, 20)
  assert.deepEqual(events.at(-1), { listening: false, acknowledge: true })
  const count = events.length
  feed(10, 5000)
  assert.equal(events.length, count, 'remaining silence must not trigger extra nods')
})

test('acknowledgement settles, respects cooldown and stops while the bot speaks', () => {
  let now = 0
  const face = createExpressionController(() => now)
  face.update({ listening: true })
  assert.equal(face.pose().listening, true)
  now = 2600
  assert.equal(face.pose().listening, false, 'stale activity expires')
  face.update({ acknowledge: true })
  now += 400
  assert.ok(face.pose().nod > .2)
  now += 1000
  assert.equal(face.pose().nod, 0)
  face.update({ acknowledge: true })
  now += 400
  assert.equal(face.pose().nod, 0, 'rapid pauses must not cause constant nodding')
  now += 4000
  face.update({ acknowledge: true })
  now += 400
  assert.ok(face.pose().nod > .2)
  assert.equal(face.pose(true).nod, 0)
  assert.equal(face.pose().nod, 0, 'an interrupted nod must not resume')
})
