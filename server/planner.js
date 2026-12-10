// A personal assistant's eye for a calendar: what clashes, what is too much,
// and where each thing could go instead.
//
// Plain code, not the AI: a clash is a fact, and a suggested time has to be
// free. Nothing here reads or changes a calendar; it is given events and gives
// back suggestions, for the person to act on.
//
// An event: { id, title, start, end (ISO), allDay, busy, reply: 'accepted' |
// 'tentative' | 'declined' | 'waiting' | null, organiser: { name, email },
// mine, people (others invited), names, recurring, link, where, calendar }

import { createHash } from 'node:crypto'

const MIN = 60_000, HOUR = 60 * MIN
export const HOURS = { start: '09:00', end: '17:30' }
const LUNCH = ['12:00', '14:00']      // half an hour free somewhere in here
const LOOK_AHEAD_DAYS = 7
const FULL_DAY_MIN = 6 * 60           // meetings past this is too much
const LIGHT_DAY_MIN = 4 * 60
const MARATHON_MIN = 180              // this long without a break
const BREAK_MIN = 10
const FOCUS_MIN = 90
// Things people rarely want moved, whoever called them.
const KEEP = /\b(interview|board|client|customer|doctor|dentist|gp|hospital|flight|exam|court|school|funeral|wedding|birthday)\b/i
const FOCUS = /\b(focus|deep work|no meetings|heads.?down)\b/i

const at = (day, hhmm) => { const [h, m] = hhmm.split(':').map(Number); return new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m).getTime() }
const dayOf = t => { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth(), d.getDate()) }
const addDays = (day, n) => new Date(day.getFullYear(), day.getMonth(), day.getDate() + n)
const weekend = day => day.getDay() === 0 || day.getDay() === 6
const start = e => Date.parse(e.start), end = e => Date.parse(e.end)
const minutes = e => Math.round((end(e) - start(e)) / MIN)
const overlap = (a, b) => start(a) < end(b) && start(b) < end(a)
export const clock = t => new Date(t).toLocaleTimeString('en-GB', { hour: 'numeric', minute: '2-digit', hour12: true }).replace(':00', '').replace(/\s/g, '').toLowerCase()
export const dayName = (t, now = Date.now()) => {
  const gap = Math.round((dayOf(t) - dayOf(now)) / (24 * HOUR))
  return gap === 0 ? 'today' : gap === 1 ? 'tomorrow' : new Date(t).toLocaleDateString('en-GB', { weekday: 'long', ...(gap > 6 ? { day: 'numeric', month: 'long' } : {}) })
}
const span = (a, b) => `${clock(a)}–${clock(b)}`
const quoted = e => `“${e.title}”`

/** What takes up time: not all-day, not declined, not shown as free. */
export const takesTime = e => e.busy !== false && !e.allDay && e.reply !== 'declined' && end(e) > start(e)

/** How hard something is to move: 0 is yours alone, 4 and up best left alone. */
export function hardToMove(e) {
  let score = !e.people ? 0 : e.mine ? (e.people <= 2 ? 1 : 3) : e.people <= 2 ? 2 : 4
  if (e.reply === 'waiting' || e.reply === 'tentative') score -= 1
  if (KEEP.test(e.title)) score += 4
  return score
}
const easiest = list => [...list].sort((a, b) => hardToMove(a) - hardToMove(b) || minutes(a) - minutes(b) || start(b) - start(a))[0]

/** Is there still half an hour for lunch, with these in the day? */
function lunchLeft(day, busy) {
  let free = at(day, LUNCH[0])
  const close = at(day, LUNCH[1])
  for (const [s, f] of busy.filter(([s, f]) => f > free && s < close).sort((a, b) => a[0] - b[0])) {
    if (s - free >= 30 * MIN) return true
    free = Math.max(free, f)
  }
  return close - free >= 30 * MIN
}

/**
 * Somewhere else for an event: in working hours, with room either side, not
 * eating lunch, not on a day already full. The same day if it can be, nearest
 * first; otherwise the next few weekdays. Null when there is nowhere good.
 */
export function findSlot(event, taken, { now = Date.now(), hours = HOURS, sameDay = true } = {}) {
  const length = end(event) - start(event)
  const home = dayOf(Math.max(start(event), now))
  for (let n = sameDay ? 0 : 1; n <= 7; n++) {
    const day = addDays(home, n)
    if (weekend(day)) continue
    const today = taken.filter(([s, f]) => f > day.getTime() && s < addDays(day, 1).getTime())
    const load = today.reduce((sum, [s, f]) => sum + (f - s) / MIN, 0)
    if (n > 0 && load + length / MIN > FULL_DAY_MIN) continue
    // Not into lunch, if there is any lunch left that day to keep.
    const lunch = lunchLeft(day, today)
    const options = []
    for (let t = at(day, hours.start); t + length <= at(day, hours.end); t += 15 * MIN) {
      if (t < now + HOUR || t === start(event)) continue
      if (today.some(([s, f]) => t < f + BREAK_MIN * MIN && t + length > s - BREAK_MIN * MIN)) continue
      if (lunch && !lunchLeft(day, [...today, [t, t + length]])) continue
      // On the hour or half hour reads better than quarter past.
      options.push({ t, cost: Math.abs(t - (n === 0 ? start(event) : at(day, '10:30'))) / MIN + (new Date(t).getMinutes() % 30 ? 40 : 0) })
    }
    if (options.length) { const best = options.sort((a, b) => a.cost - b.cost)[0].t; return { start: new Date(best).toISOString(), end: new Date(best + length).toISOString() } }
  }
  return null
}

/** Stretches of meetings with no real break between them. */
function runs(events) {
  const out = []
  for (const e of [...events].sort((a, b) => start(a) - start(b))) {
    const last = out.at(-1)
    if (last && start(e) - last.until < BREAK_MIN * MIN) { last.events.push(e); last.until = Math.max(last.until, end(e)) }
    else out.push({ events: [e], from: start(e), until: end(e) })
  }
  return out
}

/** A message to whoever else is in it, for the person to send themselves. */
function message(e, to, now, why) {
  if (!e.people) return null
  const who = e.mine ? (e.people === 1 && e.names?.[0] ? e.names[0].split(' ')[0] : 'all') : e.organiser?.name?.split(' ')[0] || 'there'
  return `Hi ${who}, ${why}. Could we move ${quoted(e)} from ${dayName(start(e), now)} ${clock(start(e))} to ${dayName(Date.parse(to.start), now)} ${span(Date.parse(to.start), Date.parse(to.end))}? Let me know if another time suits better. Thanks!`
}

const idOf = (...parts) => createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 8)

/**
 * What a good assistant would say about the next week, most pressing first.
 * Each: { id, kind, priority: 1–3, title, why, event?, move?: { from, to, message } }
 */
export function suggest(events, { now = Date.now(), hours = HOURS, limit = 8 } = {}) {
  const horizon = addDays(dayOf(now), LOOK_AHEAD_DAYS).getTime()
  const ahead = events.filter(e => takesTime(e) && end(e) > now && start(e) < horizon).sort((a, b) => start(a) - start(b) || String(a.id).localeCompare(String(b.id)))
  const out = []
  const moved = new Set()             // one suggestion to move each event
  let taken = ahead.map(e => [start(e), end(e), e.id])
  const without = e => taken.filter(([s, , id]) => !(id === e.id && s === start(e)))
  const add = s => out.push(s)
  const move = (e, options) => {
    if (!e || moved.has(e.id + e.start) || start(e) < now) return null
    const to = findSlot(e, without(e), { now, hours, ...options })
    if (!to) return null
    moved.add(e.id + e.start)
    taken = [...without(e), [Date.parse(to.start), Date.parse(to.end), `moved ${e.id}`]]
    return to
  }
  const brief = e => ({ id: e.id, title: e.title, start: e.start, end: e.end, url: e.url || null })

  // Two things at once. An invite not answered yet is not a clash so much as an answer.
  for (let i = 0; i < ahead.length; i++) {
    for (let j = i + 1; j < ahead.length && start(ahead[j]) < end(ahead[i]); j++) {
      const a = ahead[i], b = ahead[j]
      if (!overlap(a, b) || moved.has(a.id + a.start) || moved.has(b.id + b.start)) continue
      if (FOCUS.test(a.title) && FOCUS.test(b.title)) continue
      const e = easiest([a, b]), other = e === a ? b : a
      const to = move(e)
      add({ id: idOf('clash', ...[a.id + a.start, b.id + b.start].sort()), kind: 'clash', priority: dayOf(start(a)) - dayOf(now) <= 24 * HOUR ? 1 : 2,
        title: `${quoted(a)} and ${quoted(b)} overlap ${dayName(start(b), now)}`,
        why: to ? `${quoted(e)} looks easier to move${!e.people ? ': nobody else is in it' : e.mine ? ': you called it' : e.reply === 'waiting' ? ': you haven’t accepted it yet' : ''}.` : 'I couldn’t find another free time this week for either, so one needs to give way.',
        event: brief(e), move: to && { from: { start: e.start, end: e.end }, to, message: message(e, to, now, `${quoted(other)} clashes with this for me`) } })
    }
  }

  for (let n = 0; n < LOOK_AHEAD_DAYS; n++) {
    const day = addDays(dayOf(now), n)
    const today = ahead.filter(e => dayOf(start(e)).getTime() === day.getTime() && !moved.has(e.id + e.start))
    if (!today.length || weekend(day)) continue
    const name = dayName(day, now)
    const spans = today.map(e => [start(e), end(e)])
    // Time in meetings, with overlaps counted once.
    const load = runs(today).reduce((sum, r) => sum + (r.until - r.from) / MIN, 0)

    if (load > FULL_DAY_MIN) {
      const e = easiest(today.filter(x => hardToMove(x) < 4))
      const to = e && move(e, { sameDay: false })
      if (to) add({ id: idOf('full', e.id, e.start), kind: 'full', priority: 2, title: `${name[0].toUpperCase() + name.slice(1)} has ${Math.round(load / 30) / 2} hours of meetings`,
        why: `Moving ${quoted(e)} would give you some of it back.`, event: brief(e), move: { from: { start: e.start, end: e.end }, to, message: message(e, to, now, 'I’m very booked up that day') } })
    } else {
      const long = runs(today).find(r => r.until - r.from >= MARATHON_MIN * MIN && r.events.length > 2)
      if (long) {
        const e = easiest(long.events.slice(1, -1).filter(x => hardToMove(x) < 4))
        const to = e && move(e)
        add({ id: idOf('marathon', String(long.from)), kind: 'marathon', priority: 2, title: `No break ${name} from ${span(long.from, long.until)}`,
          why: to ? `Moving ${quoted(e)} gives you one.` : 'Ending one of them ten minutes early would give you a breather.',
          event: e ? brief(e) : null, move: to && { from: { start: e.start, end: e.end }, to, message: message(e, to, now, 'I’m back to back around then') } })
      }
    }

    const open = at(day, LUNCH[0]), close = at(day, LUNCH[1])
    if (now < open && !lunchLeft(day, spans)) {
      const e = easiest(today.filter(x => start(x) < close && end(x) > open && minutes(x) <= 60 && hardToMove(x) < 4 && !moved.has(x.id + x.start)))
      const to = e && move(e)
      if (to) add({ id: idOf('lunch', String(open)), kind: 'lunch', priority: 3, title: `No time for lunch ${name}`, why: `Moving ${quoted(e)} leaves you half an hour.`,
        event: brief(e), move: { from: { start: e.start, end: e.end }, to, message: message(e, to, now, 'that’s my only chance of lunch') } })
    }

    for (const e of today) {
      if (moved.has(e.id + e.start) || !e.mine || !e.people || (start(e) >= at(day, hours.start) && end(e) <= at(day, hours.end))) continue
      const to = move(e)
      if (to) add({ id: idOf('hours', e.id, e.start), kind: 'hours', priority: 3, title: `${quoted(e)} is outside your hours ${name}`, why: `It’s at ${span(start(e), end(e))}, and you called it, so you can move it.`,
        event: brief(e), move: { from: { start: e.start, end: e.end }, to, message: message(e, to, now, 'I set this outside working hours') } })
    }
  }

  // Invites waiting for an answer, with the answer that fits.
  for (const e of ahead.filter(x => x.reply === 'waiting' && !x.mine)) {
    const hit = ahead.find(x => x !== e && x.reply !== 'waiting' && overlap(x, e))
    if (moved.has(e.id + e.start)) continue
    add({ id: idOf('reply', e.id, e.start), kind: 'reply', priority: start(e) - now < 24 * HOUR ? 1 : 3, title: `${quoted(e)} is waiting for your answer`,
      why: hit ? `${dayName(start(e), now)} ${span(start(e), end(e))}, but you have ${quoted(hit)} then.` : `${dayName(start(e), now)} ${span(start(e), end(e))}, and you’re free then.`, event: brief(e) })
  }

  // Somewhere to think, if the next two working days have room and no time kept for it.
  let looked = 0
  for (let n = 0; n < LOOK_AHEAD_DAYS && looked < 2; n++) {
    const day = addDays(dayOf(now), n)
    if (weekend(day) || at(day, hours.end) - Math.max(now, at(day, hours.start)) < 3 * HOUR) continue
    looked++
    const today = ahead.filter(e => dayOf(start(e)).getTime() === day.getTime())
    if (today.length < 3 || today.some(e => FOCUS.test(e.title))) continue
    const slot = findSlot({ id: 'focus', start: new Date(at(day, '09:30')).toISOString(), end: new Date(at(day, '09:30') + FOCUS_MIN * MIN).toISOString() }, taken, { now, hours })
    if (!slot || dayOf(Date.parse(slot.start)).getTime() !== day.getTime()) continue
    add({ id: idOf('focus', String(day.getTime())), kind: 'focus', priority: 3, title: `Keep ${span(Date.parse(slot.start), Date.parse(slot.end))} ${dayName(day, now)} for focused work`, why: 'It’s the best clear stretch that day, before something else takes it.', hold: slot })
    break
  }

  return out.sort((a, b) => a.priority - b.priority).slice(0, limit)
}

/** The gaps of half an hour or more in a working day, as [from, to] times. Never at a weekend. */
export function freeTimes(events, day, { now = Date.now(), hours = HOURS } = {}) {
  day = dayOf(day)
  if (weekend(day)) return []
  const out = [], close = at(day, hours.end)
  let free = Math.max(at(day, hours.start), now)
  for (const r of runs(events.filter(takesTime))) {
    if (r.until <= free || r.from >= close) continue
    if (r.from - free >= 30 * MIN) out.push([free, r.from])
    free = Math.max(free, r.until)
  }
  if (close - free >= 30 * MIN) out.push([free, close])
  return out
}

/** A day at a glance, for the page and for saying out loud. */
export function dayPlan(events, day, now = Date.now()) {
  const from = dayOf(day).getTime(), to = addDays(dayOf(day), 1).getTime()
  const today = events.filter(e => start(e) < to && end(e) > from).sort((a, b) => Number(b.allDay) - Number(a.allDay) || start(a) - start(b))
  const busy = today.filter(takesTime)
  return {
    date: new Date(from).toISOString(), name: dayName(from, now),
    meetings: busy.length, minutes: Math.round(runs(busy).reduce((sum, r) => sum + (r.until - r.from) / MIN, 0)),
    events: today.map(e => ({ ...e, clash: takesTime(e) && busy.some(x => x !== e && overlap(x, e)) })),
  }
}
