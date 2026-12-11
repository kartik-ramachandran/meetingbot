import test from 'node:test'
import assert from 'node:assert/strict'
import { suggest, planAhead, findSlot, hardToMove, dayPlan, takesTime, freeTimes } from './planner.js'

// Monday 7 December 2026, 8am.
const NOW = new Date(2026, 11, 7, 8, 0).getTime()
const t = (d, h, m = 0) => new Date(2026, 11, d, h, m).toISOString()
let n = 0
const ev = (title, d, from, to, extra = {}) => ({ id: `e${++n}`, title, start: t(d, Math.floor(from), (from % 1) * 60), end: t(d, Math.floor(to), (to % 1) * 60), allDay: false, busy: true, reply: 'accepted', mine: false, people: 3, names: ['Priya Shah'], organiser: { name: 'Sam Lee' }, ...extra })
const look = events => suggest(events, { now: NOW })
const kinds = events => look(events).map(s => s.kind)

test('a clash: the easier of the two moves, to a time that is free', () => {
  const big = ev('Planning', 7, 10, 11, { people: 9 }), own = ev('Write report', 7, 10.5, 11.5, { mine: true, people: 0, names: [] })
  const [s] = look([big, own])
  assert.equal(s.kind, 'clash'); assert.equal(s.priority, 1)
  assert.equal(s.event.id, own.id); assert.match(s.why, /nobody else is in it/); assert.equal(s.move.message, null)
  const from = Date.parse(s.move.to.start), to = Date.parse(s.move.to.end)
  assert.equal(to - from, 3600_000, 'the same length')
  for (const e of [big]) assert.ok(to <= Date.parse(e.start) || from >= Date.parse(e.end))
  assert.ok(new Date(from).getHours() >= 9 && new Date(to).getHours() <= 17)
})

test('a clash with other people comes with a message to send, and nothing is claimed about their time', () => {
  const [s] = look([ev('Board meeting', 7, 14, 15), ev('Catch-up', 7, 14, 14.5, { people: 1, names: ['Priya Shah'], organiser: { name: 'Priya Shah' } })])
  assert.equal(s.event.title, 'Catch-up')
  assert.match(s.move.message, /^Hi Priya, “Board meeting” clashes/); assert.match(s.move.message, /Let me know if another time suits/)
})

test('what is not really taking up time does not clash', () => {
  const busy = ev('Real', 7, 10, 11)
  for (const other of [ev('Leave', 7, 0, 23, { allDay: true }), ev('FYI', 7, 10, 11, { busy: false }), ev('No thanks', 7, 10, 11, { reply: 'declined' })]) {
    assert.equal(takesTime(other), false); assert.ok(!kinds([busy, other]).includes('clash'))
  }
  assert.ok(!kinds([busy, ev('Straight after', 7, 11, 12)]).includes('clash'), 'touching is not overlapping')
  assert.deepEqual(look([ev('Yesterday', 6, 10, 11), ev('Also', 6, 10, 11)]), [], 'the past is past')
})

test('two suggestions never send two things to the same time', () => {
  const s = look([ev('A', 7, 10, 11, { people: 9 }), ev('B', 7, 10, 11), ev('C', 8, 10, 11, { people: 9 }), ev('D', 8, 10, 11), ev('E', 7, 14, 15, { people: 9 }), ev('F', 7, 14, 15)]).filter(x => x.move)
  assert.ok(s.length >= 3)
  for (const a of s) for (const b of s) if (a !== b) assert.ok(Date.parse(a.move.to.end) <= Date.parse(b.move.to.start) || Date.parse(b.move.to.end) <= Date.parse(a.move.to.start))
})

test('long stretches, full days and lunch are noticed; important things are left alone', () => {
  assert.ok(kinds([ev('A', 7, 9, 10), ev('B', 7, 10, 11), ev('C', 7, 11, 12.5)]).includes('marathon'))
  assert.ok(kinds([ev('A', 7, 9, 11), ev('B', 7, 11.25, 13, { people: 1 }), ev('C', 7, 13.25, 15), ev('D', 7, 15.5, 17)]).includes('full'))
  const lunch = look([ev('Over lunch', 7, 12, 13, { people: 1 }), ev('Then this', 7, 13, 14)]).find(s => s.kind === 'lunch')
  assert.ok(lunch)
  const [s] = look([ev('Client review', 7, 10, 11, { people: 1 }), ev('Team sync', 7, 10, 11, { people: 2 })])
  assert.equal(s.event.title, 'Team sync', 'the client stays')
  assert.ok(hardToMove(ev('Doctor', 7, 9, 10, { people: 0 })) > hardToMove(ev('Lots', 7, 9, 10, { mine: true, people: 9 })))
})

test('an invite that has not been answered says whether there is room for it', () => {
  const s = look([ev('New thing', 9, 10, 11, { reply: 'waiting' })]).find(x => x.kind === 'reply')
  assert.match(s.why, /you’re free then/)
})

test('slots keep to working hours, weekdays, breaks and lunch', () => {
  const friday = ev('Late one', 11, 16.5, 17.5)
  const slot = findSlot(friday, [[new Date(2026, 11, 11, 9).getTime(), new Date(2026, 11, 11, 17, 30).getTime()]], { now: NOW })
  assert.equal(new Date(slot.start).getDay(), 1, 'over the weekend to Monday')
  assert.equal(findSlot({ ...friday, end: new Date(2026, 11, 12, 6).toISOString() }, [], { now: NOW }), null, 'too long for any day')
})

test('a day with no lunch left can still take something in the afternoon', () => {
  const s = look([ev('First thing', 7, 9, 10, { people: 9 }), ev('Review', 7, 10, 11, { people: 9 }), ev('Catch-up', 7, 10.5, 11, { people: 1 }), ev('Over lunch', 7, 11, 14, { people: 9 })])[0]
  assert.equal(new Date(s.move.to.start).getDate(), 7); assert.ok(new Date(s.move.to.start).getHours() >= 14)
})

test('a suggestion keeps its id, so dismissing it lasts', () => {
  const events = [ev('A', 8, 10, 11), ev('B', 8, 10, 11)]
  assert.deepEqual(look(events).map(s => s.id), suggest([...events].reverse(), { now: NOW + 600_000 }).map(s => s.id))
})

test('free time is the gaps in working hours, from now on', () => {
  const gaps = (events, now = NOW, day = 7) => freeTimes(events, new Date(2026, 11, day), { now }).map(g => g.map(x => new Date(x).toTimeString().slice(0, 5)).join('-'))
  assert.deepEqual(gaps([ev('A', 7, 10, 11), ev('B', 7, 10.5, 12), ev('C', 7, 12.25, 14), ev('Free', 7, 15, 16, { busy: false })]), ['09:00-10:00', '14:00-17:30'])
  assert.deepEqual(gaps([], new Date(2026, 11, 7, 16, 0).getTime()), ['16:00-17:30'])
  assert.deepEqual(gaps([], NOW, 12), [], 'not at a weekend')
})

test('a day at a glance counts overlaps once', () => {
  const plan = dayPlan([ev('A', 7, 10, 11), ev('B', 7, 10.5, 11.5), ev('Holiday', 7, 0, 23, { allDay: true })], NOW, NOW)
  assert.equal(plan.name, 'today'); assert.equal(plan.meetings, 2); assert.equal(plan.minutes, 90)
  assert.deepEqual(plan.events.map(e => e.clash), [false, true, true])
})

test('planning ahead: the heavy week, the light one, and where the time goes', () => {
  const mon = [14, 15, 16, 17].map(d => ev('Board prep', d, 10, 14, { recurring: true })), light = ev('Catch-up', 22, 10, 10.5), clash = ev('Review', 14, 13, 15, { organiser: { name: 'Ana Ruiz' } })
  const plan = planAhead([...mon, light, clash], { now: NOW }), kinds = plan.notes.map(x => x.kind), note = k => plan.notes.find(x => x.kind === k)
  assert.deepEqual(plan.weeks.slice(0, 3).map(w => [w.name, w.minutes]), [['This week', 0], ['Next week', 4 * 240 + 60], ['Week of 21 December', 30]], 'overlaps counted once')
  assert.match(note('busiest').title, /^Next week/); assert.match(note('lightest').title, /28 December/)
  assert.match(note('clashes').why, /Mon 14 Dec/); assert.match(note('repeats').why, /Board prep/); assert.match(note('people').title, /Sam Lee/)
  assert.equal(plan.totals.clashes, 1); assert.ok(kinds.includes('stretches')); assert.ok(kinds.includes('clear'))
})

test('planning ahead says nothing about weeks nobody has read', () => {
  const plan = planAhead([], { now: NOW, until: new Date(2026, 11, 20).getTime() })
  assert.equal(plan.weeks.length, 2); assert.ok(!plan.notes.some(x => x.date && Date.parse(x.date) >= new Date(2026, 11, 20).getTime())); assert.equal(plan.totals.clear, 9)
  const off = ev('Leave', 8, 0, 24, { allDay: true }); assert.equal(planAhead([off], { now: NOW, until: new Date(2026, 11, 20).getTime() }).totals.clear, 8, 'a day off is not a clear day')
})
