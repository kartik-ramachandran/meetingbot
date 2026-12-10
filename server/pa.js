// My day: Buddy as a personal assistant for the calendar.
//
// It reads the calendars someone has connected (calendar.js), works out what
// clashes and what could move (planner.js), and says so on the My day page and
// when asked. It never changes a calendar or sends anything: each suggestion
// comes with a message to copy, and the person decides.
//
// What is kept: which calendars (a private link is encrypted where DATA_KEY is
// set, and never shown again), working hours, and which suggestions are dealt
// with. The events themselves stay in memory only.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import * as store from './store.js'
import { HOSTED } from './config.js'
import { seal, open } from './secrets.js'
import { readLink, readClaude, calendarAddress } from './calendar.js'
import { claudeCliAvailable } from './providers.js'
import { suggest, dayPlan, freeTimes, clock, HOURS } from './planner.js'

const FILE = process.env.PA_FILE || path.join(path.dirname(path.resolve(store.OUT)), 'pa.json')
// A link costs nothing to read again; asking Claude uses that person's account.
const FRESH_MS = { link: 10 * 60_000, claude: 60 * 60_000 }
const DAYS = 8
const fail = (status, message) => Object.assign(new Error(message), { status })
const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)

let state = null
function load() {
  if (!state) { try { state = JSON.parse(readFileSync(FILE, 'utf8')) } catch { state = { users: {} } } }
  return state
}
function save() {
  mkdirSync(path.dirname(FILE), { recursive: true })
  writeFileSync(FILE, JSON.stringify(state, null, 2))
}
const mine = user => (load().users[user.id || 'local'] ||= { sources: [], hours: { ...HOURS }, closed: {} })

// What was last read from each calendar: source id -> { at, events, error, code, busy }.
const seen = new Map()
const readers = {
  link: (s, from, to, user) => readLink(open(s.address), from, to, { me: user.email || null }),
  claude: (s, from, to) => readClaude(from, to),
}

async function readSource(source, user) {
  const last = seen.get(source.id) || {}
  if (last.busy) return last.busy
  const from = new Date(); from.setHours(0, 0, 0, 0)
  const to = new Date(from.getFullYear(), from.getMonth(), from.getDate() + DAYS)
  const busy = (async () => {
    try {
      const got = await readers[source.kind](source, from, to, user)
      seen.set(source.id, { at: Date.now(), events: got.events, error: null })
      if (got.name && !source.named) { source.name = clip(got.name, 80); save() }
      console.log(`[day]   read a calendar (${source.kind}): ${got.events.length} event(s)`)
    } catch (e) {
      // What was read before is still worth showing, if it is recent.
      seen.set(source.id, { ...last, busy: null, tried: Date.now(), error: clip(e.message, 200), code: e.code || null })
      console.error(`[day]   could not read a calendar (${source.kind}): ${e.message.replace(/https?:\S+/g, '(link)')}`)
    }
  })()
  seen.set(source.id, { ...last, busy })
  return busy
}

const stale = s => { const r = seen.get(s.id); return !r?.busy && Date.now() - Math.max(r?.at || 0, r?.tried || 0) > FRESH_MS[s.kind] }

/** Read again whatever is out of date, or everything. Resolves when done. */
export async function refresh(user, { all = false } = {}) {
  await Promise.all(mine(user).sources.filter(s => all || stale(s)).map(s => readSource(s, user)))
}

/** Every event from every calendar, the same one in two calendars only once. */
function eventsOf(user) {
  const out = new Map()
  for (const s of mine(user).sources) {
    for (const e of seen.get(s.id)?.events || []) {
      const key = `${e.start}|${e.end}|${e.title.toLowerCase()}`
      if (!out.has(key)) out.set(key, e)
    }
  }
  return [...out.values()]
}

/** Everything the page shows. Reads calendars in the background if they are out of date. */
export async function view(user, { now = Date.now() } = {}) {
  const me = mine(user)
  refresh(user).catch(() => {})
  const events = eventsOf(user)
  const suggestions = suggest(events, { now, hours: me.hours, limit: 20 }).filter(s => !me.closed[s.id]).slice(0, 8)
  const today = new Date(now)
  return {
    calendars: me.sources.map(s => { const r = seen.get(s.id); return { id: s.id, kind: s.kind, name: s.name, readAt: r?.at ? new Date(r.at).toISOString() : null, reading: Boolean(r?.busy), error: r?.error || null, code: r?.code || null } }),
    canUseClaude: !HOSTED && await claudeCliAvailable(),
    reading: me.sources.some(s => seen.get(s.id)?.busy),
    hours: me.hours,
    suggestions,
    days: Array.from({ length: 5 }, (_, i) => dayPlan(events, new Date(today.getFullYear(), today.getMonth(), today.getDate() + i), now)),
  }
}

/** Connect a calendar: a private link, or the Claude CLI. It is read once first, so a bad one is refused. */
export async function addCalendar(user, { kind, address, name } = {}) {
  const me = mine(user)
  if (me.sources.length >= 6) throw fail(400, 'That’s six calendars already. Remove one first.')
  const source = { id: randomBytes(4).toString('hex'), kind, name: clip(name, 80) || (kind === 'claude' ? 'Google Calendar' : 'Calendar'), named: Boolean(clip(name, 80)) }
  if (kind === 'link') {
    const url = calendarAddress(address).href
    if (me.sources.some(s => s.kind === 'link' && open(s.address) === url)) throw fail(409, 'That calendar is already connected.')
    source.address = seal(url)
  } else if (kind === 'claude') {
    // The Claude account belongs to whoever runs this computer.
    if (HOSTED || !await claudeCliAvailable()) throw fail(400, 'The Claude CLI isn’t set up on this computer.')
    if (me.sources.some(s => s.kind === 'claude')) throw fail(409, 'That calendar is already connected.')
  } else throw fail(400, 'Choose how to connect the calendar.')
  await readSource(source, user)
  const result = seen.get(source.id)
  if (!result?.at) { seen.delete(source.id); throw fail(400, result?.error ? result.error[0].toUpperCase() + result.error.slice(1) : 'That calendar couldn’t be read.') }
  me.sources.push(source)
  save()
}

export function removeCalendar(user, id) {
  const me = mine(user)
  if (!me.sources.some(s => s.id === id)) throw fail(404, 'That calendar is gone already.')
  me.sources = me.sources.filter(s => s.id !== id)
  seen.delete(id)
  save()
}

export function setHours(user, { start, end } = {}) {
  const ok = v => /^([01]\d|2[0-3]):[0-5]\d$/.test(v || '')
  if (!ok(start) || !ok(end) || start >= end) throw fail(400, 'Those hours don’t look right.')
  mine(user).hours = { start, end }
  save()
}

/** Dealt with, or not wanted: either way it is not suggested again. */
export function closeSuggestion(user, id, status) {
  if (!['done', 'dismissed'].includes(status)) throw fail(400, 'That isn’t something to do with a suggestion.')
  const me = mine(user)
  me.closed[id] = { status, at: new Date().toISOString() }
  // Old ones can never come up again: their events have passed.
  for (const [key, c] of Object.entries(me.closed)) if (Date.now() - Date.parse(c.at) > 30 * 86_400_000) delete me.closed[key]
  save()
}

/**
 * The calendar in words, for answering "what's my day like?". Null when no
 * calendar is connected. Waits a few seconds at most for one to be read.
 */
export async function brief(user, { now = Date.now() } = {}) {
  const me = mine(user)
  if (!me.sources.length) return null
  await Promise.race([refresh(user), new Promise(r => setTimeout(r, 4000))])
  const events = eventsOf(user)
  if (!events.length && me.sources.every(s => !seen.get(s.id)?.at)) return { text: 'Their calendar could not be read just now.', suggestions: [] }
  const line = e => `  - ${e.allDay ? 'all day' : `${clock(Date.parse(e.start))}–${clock(Date.parse(e.end))}`}: ${JSON.stringify(e.title)}${e.names.length ? ` with ${e.names.slice(0, 4).map(n => JSON.stringify(n)).join(', ')}${e.people > 4 ? ` and ${e.people - 4} more` : ''}` : ''}${e.reply === 'waiting' ? ' (not answered yet)' : ''}${e.link ? ` meeting link ${e.link}` : ''}`
  const today = new Date(now)
  // Up to the third working day, so that on a Friday it can talk about Monday.
  const ahead = []
  for (let i = 0, working = 0; i < 7 && working < 3; i++) {
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() + i)
    if (d.getDay() !== 0 && d.getDay() !== 6) working++
    ahead.push(d)
  }
  const free = d => { const gaps = freeTimes(events, d, { now, hours: me.hours }); return gaps.length ? gaps.map(([a, b]) => `${clock(a)}–${clock(b)}`).join(', ') : 'none' }
  // By pairs: marked on each meeting, one clash gets counted as two.
  const clashes = d => {
    const list = d.events.filter(e => e.clash)
    const pairs = list.flatMap((a, i) => list.slice(i + 1).filter(b => a.start < b.end && b.start < a.end).map(b => `${JSON.stringify(a.title)} with ${JSON.stringify(b.title)}`))
    return pairs.length ? ` ${pairs.length} clash${pairs.length === 1 ? '' : 'es'}: ${pairs.join('; ')}.` : ' No clashes.'
  }
  const days = ahead.map(d => ({ ...dayPlan(events, d, now), free: free(d) }))
    .map(d => `${d.name} (${new Date(d.date).toDateString()}): ${d.meetings} meeting(s), ${Math.round(d.minutes / 6) / 10} hours. Free in working hours: ${d.free}.${clashes(d)}${d.events.length ? `\n${d.events.slice(0, 20).map(line).join('\n')}` : ''}`)
  const suggestions = suggest(events, { now, hours: me.hours, limit: 20 }).filter(s => !me.closed[s.id]).slice(0, 5)
  const tips = suggestions.map((s, i) => `  ${i + 1}. ${s.title}. ${s.why}${s.move ? ` It could go to: ${dayPlan([], new Date(s.move.to.start), now).name} ${clock(Date.parse(s.move.to.start))}–${clock(Date.parse(s.move.to.end))}.` : ''}`)
  return { text: `${days.join('\n')}\nWhat you would suggest changing (ideas only: none of these new times are in the calendar, so those times are still free):\n${tips.join('\n') || '  nothing: it looks fine'}`, suggestions }
}
