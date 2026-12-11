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
import { randomBytes, createHash } from 'node:crypto'
import * as store from './store.js'
import { HOSTED } from './config.js'
import { seal, open } from './secrets.js'
import { readLink, readClaude, eventsFromPages, eventsFromOutlook, calendarAddress } from './calendar.js'
import { SITES, browserName, signIn, readSite, forget, windowOpen, usedBefore, findLink } from './browser.js'
import { ask } from './summarise.js'
import { claudeCliAvailable } from './providers.js'
import { suggest, planAhead, dayPlan, freeTimes, takesTime, clock, HOURS } from './planner.js'

const FILE = process.env.PA_FILE || path.join(path.dirname(path.resolve(store.OUT)), 'pa.json')
// A link costs nothing to read again; asking Claude uses that person's account.
const FRESH_MS = { link: 10 * 60_000, claude: 60 * 60_000, browser: 30 * 60_000 }
// How far ahead: asking the AI for months would be slow and cost more, so those see five weeks.
const DAYS = 35, MONTHS = 2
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
  browser: async (s, from, to) => {
    const { pages, items, ahead = 0 } = await readSite(s.site, from)
    if (SITES[s.site].outlook) return { events: eventsFromOutlook(pages, from, to, items).map(e => ({ ...e, site: s.site })), until: monthStart(Date.now(), 1 + ahead) }
    // The same page as last time needs no thinking about.
    const print = createHash('sha1').update(from.toDateString() + pages.map(p => p.text).join()).digest('hex')
    const last = seen.get(s.id)
    if (last?.print === print && last.events) return { events: last.events, print }
    return { events: await eventsFromPages(pages, from, to, { think: ask }), print }
  },
}

const monthStart = (t, n = 0) => { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth() + n, 1) }
/** Monday on or before this day: where a month on the page starts. */
const weekStart = d => new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7))

async function readSource(source, user) {
  const last = seen.get(source.id) || {}
  if (last.busy) return last.busy
  // The whole of this month, for the month view, and the next ones; or, through the AI, from today.
  const thinks = source.kind === 'claude' || (source.kind === 'browser' && !SITES[source.site].outlook)
  const today = new Date(new Date().setHours(0, 0, 0, 0))
  const from = thinks ? today : weekStart(monthStart(today))
  const to = thinks ? new Date(today.getFullYear(), today.getMonth(), today.getDate() + DAYS) : monthStart(today, MONTHS + 1)
  const busy = (async () => {
    try {
      const got = await readers[source.kind](source, from, to, user)
      seen.set(source.id, { at: Date.now(), events: got.events, until: got.until || to, print: got.print, error: null })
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

/**
 * Keep every connected calendar read, from 6am to 10pm, so an answer is ready
 * when someone asks. Only on one computer: hosted, it is read when looked at.
 */
export function startDay() {
  if (HOSTED) return
  const tick = () => {
    const hour = new Date().getHours()
    if (hour < 6 || hour >= 22) return
    for (const [id, me] of Object.entries(load().users)) if (me.sources.length) refresh({ id, local: id === 'local' }).catch(() => {})
  }
  setTimeout(tick, 20_000).unref()
  setInterval(tick, 5 * 60_000).unref()
}

/** Every event from every calendar, the same one in two calendars only once. */
function eventsOf(user) {
  const out = new Map()
  for (const s of mine(user).sources) {
    for (const e of seen.get(s.id)?.events || []) {
      const key = `${e.start}|${e.end}|${e.title.toLowerCase()}`
      if (!out.has(key)) out.set(key, { ...e, key: createHash('sha1').update(key).digest('hex').slice(0, 10) })
    }
  }
  return [...out.values()]
}

const joinable = e => Boolean(e.link || e.page) && !e.allDay && Date.parse(e.end) > Date.now()
/** An event without its link, which often has the passcode in it: that stays here. */
const forShow = ({ link, page, site, ...e }) => ({ ...e, canJoin: joinable({ ...e, link, page }) })

/**
 * Where and when to join one of the calendar's meetings: { url, joinAt, title }.
 * The link is found now if it was not in view before, which takes a few seconds.
 */
export async function toJoin(user, key) {
  const e = eventsOf(user).find(x => x.key === key)
  if (!e) throw fail(404, 'That meeting isn’t in your calendar any more.')
  if (Date.parse(e.end) <= Date.now()) throw fail(400, `“${e.title}” has finished.`)
  const url = e.link || (e.page ? await findLink(e.site, e.page, e.title) : null)
  if (!url) throw fail(404, `I couldn’t find a Teams, Meet or Zoom link for “${e.title}”.`)
  return { url, joinAt: e.start, title: e.title }
}

/** Everything the page shows. Reads calendars in the background if they are out of date. */
export async function view(user, { now = Date.now() } = {}) {
  const me = mine(user)
  refresh(user).catch(() => {})
  const events = eventsOf(user)
  const suggestions = suggest(events, { now, hours: me.hours, limit: 20 }).filter(s => !me.closed[s.id]).slice(0, 8)
  const today = new Date(now)
  return {
    calendars: me.sources.map(s => { const r = seen.get(s.id); return { id: s.id, kind: s.kind, site: s.site, name: s.name, readAt: r?.at ? new Date(r.at).toISOString() : null, reading: Boolean(r?.busy), error: r?.error || null, code: r?.code || null } }),
    browser: await browserName(),
    signingIn: signingFor(user),
    canUseClaude: !HOSTED && await claudeCliAvailable(),
    reading: me.sources.some(s => seen.get(s.id)?.busy),
    hours: me.hours,
    suggestions,
    days: Array.from({ length: 7 }, (_, i) => dayPlan(events, new Date(today.getFullYear(), today.getMonth(), today.getDate() + i), now)).map(d => ({ ...d, events: d.events.map(forShow) })),
  }
}

/** How far ahead every calendar has been read. */
const readTo = user => { const all = mine(user).sources.map(s => seen.get(s.id)?.until?.getTime()).filter(Boolean); return all.length ? Math.min(...all) : 0 }

/** A month of the calendar, in whole weeks, and what is worth knowing further ahead. `month` is "YYYY-MM". */
export function month(user, month, { now = Date.now() } = {}) {
  const me = mine(user), events = eventsOf(user), until = readTo(user)
  const first = monthStart(now), last = monthStart(Math.max(now, until - 1))
  const asked = /^\d{4}-(0[1-9]|1[0-2])$/.test(month || '') ? new Date(Number(month.slice(0, 4)), Number(month.slice(5)) - 1, 1) : first
  const shown = new Date(Math.min(Math.max(asked.getTime(), first.getTime()), last.getTime()))
  const name = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
  const days = []
  for (let d = weekStart(shown); d < monthStart(shown, 1) || d.getDay() !== 1; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) {
    const plan = dayPlan(events, d, now)
    days.push({ ...plan, events: plan.events.map(forShow), outside: d.getMonth() !== shown.getMonth(), unread: d.getTime() >= until })
  }
  return { month: name(shown), first: name(first), last: name(last), days, readTo: until ? new Date(until).toISOString() : null, ahead: planAhead(events, { now, hours: me.hours, until }) }
}

/** Connect a calendar: a private link, or the Claude CLI. It is read once first, so a bad one is refused. */
export async function addCalendar(user, { kind, address, name, site } = {}) {
  const me = mine(user)
  if (kind === 'browser') return openBrowser(user, site)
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

// Signing in, in Buddy's browser: "user site" -> { site, state: 'open' | 'reading' | 'failed', error }.
const signingIn = new Map()
const signingFor = user => [...signingIn].filter(([key]) => key.startsWith(`${user.id || 'local'} `)).map(([, s]) => s)

/**
 * Sign in to a calendar in Buddy's browser (again, if it is already connected).
 * Answers at once: the window may be open for minutes, and the page watches.
 * More can be added while it is open; all are read when it is closed.
 */
async function openBrowser(user, site) {
  if (!SITES[site]) throw fail(400, 'Choose which calendar to sign in to.')
  if (!await browserName()) throw fail(400, 'Signing in with a browser only works in the Buddy app on Windows.')
  const key = `${user.id || 'local'} ${site}`, me = mine(user), now = signingIn.get(key)?.state
  if (now === 'reading') throw fail(409, 'Buddy is reading that one now.')
  // Asked for twice: show it again in the same window, which is already being watched.
  if (now === 'open') { signIn(site).catch(() => {}); return }
  signingIn.set(key, { site, state: 'open' })
  ;(async () => {
    const was = me.sources.find(s => s.kind === 'browser' && s.site === site)
    const source = was || { id: randomBytes(4).toString('hex'), kind: 'browser', site, name: SITES[site].name, named: true }
    const read = async () => { signingIn.set(key, { site, state: 'reading' }); await readSource(source, user); return seen.get(source.id) }
    try {
      // Signed in already, from another time? Then there is nothing to open.
      let result = await usedBefore() ? await read() : null
      if (!result || result.error) {
        signingIn.set(key, { site, state: 'open' })
        await signIn(site)
        result = await read()
      }
      if (result?.error) throw new Error(result.error)
      if (!was) { me.sources.push(source); save() }
      signingIn.delete(key)
    } catch (e) {
      if (!was) seen.delete(source.id)
      signingIn.set(key, { site, state: 'failed', error: clip(e.message, 200) })
    }
  })()
}

/** Whether any calendar is connected. */
export const connected = user => mine(user).sources.length > 0

export async function removeCalendar(user, id) {
  const me = mine(user)
  const source = me.sources.find(s => s.id === id)
  if (!source) throw fail(404, 'That calendar is gone already.')
  // Open in front of them, it cannot be signed out of.
  if (source.kind === 'browser' && await windowOpen()) throw fail(409, 'Close Buddy’s browser window first.')
  me.sources = me.sources.filter(s => s.id !== id)
  seen.delete(id)
  save()
  // The last one read in the browser: sign out of it, rather than leave it signed in unseen.
  if (source.kind === 'browser' && !Object.values(load().users).some(u => u.sources.some(s => s.kind === 'browser'))) {
    await forget().catch(e => console.error(`[day]   could not clear Buddy’s browser: ${e.message}`))
  }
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

/** Whether someone asked for Buddy to go to a meeting, in their own words: a calendar's words cannot. */
export const askedToJoin = text => /\b(join|send|go|going|attend|sit in|record|take notes|notes for|cover|hop (on|in)|jump (on|in)|dial in)\b/i.test(text)

/** Whether something said to Buddy could be about the calendar: if not, there is no need to send it along. */
export const aboutCalendar = text => askedToJoin(text) || /\b(calendar|diary|schedule|agenda|meetings?|clash(es)?|conflicts?|appointments?|free|busy|available|day|week|month|ahead|plan(ning)?|busiest|today|tomorrow|tonight|morning|afternoon|evening|(mon|tues|wednes|thurs|fri|satur|sun)days?|next|when|move|shuffle|reschedule|book|slot|lunch|break|focus|join|send|it|that|one|number|done|dismiss)\b/i.test(text)

/**
 * What is worth speaking up about (desktop/alerts.js): meetings about to
 * start, and clashes in the next few days. `busy`: in one of them now.
 * Reads nothing: the calendars are kept read in the background (startDay).
 */
export function alerts(user, { now = Date.now() } = {}) {
  const me = mine(user), events = eventsOf(user)
  const starts = e => Date.parse(e.start)
  const withPeople = events.filter(e => takesTime(e) && (e.people || e.link))
  return {
    busy: withPeople.some(e => e.reply !== 'waiting' && starts(e) <= now && Date.parse(e.end) > now),
    soon: withPeople.filter(e => starts(e) > now && starts(e) <= now + 5 * 60_000).map(e => ({ id: `soon:${e.key}`, title: e.title, start: e.start, canJoin: joinable(e) })),
    // What a call on their computer now could be (desktop/calls.js).
    on: withPeople.filter(e => starts(e) <= now + 10 * 60_000 && Date.parse(e.end) > now).map(e => ({ key: e.key, title: e.title, start: e.start, canJoin: joinable(e) })),
    clashes: suggest(events, { now, hours: me.hours, limit: 20 }).filter(s => s.kind === 'clash' && !me.closed[s.id] && Date.parse(s.event.start) < now + 72 * 3600_000)
      .map(s => ({ id: `clash:${s.id}`, title: s.title, start: s.event.start })),
  }
}

const many = (n, one, more = `${one}s`) => `${n} ${n === 1 ? one : more}`

/**
 * The day in a few words: { text, ready }. Numbers and times only, so it can
 * be said out loud in an open office, and needs no AI.
 */
export async function morning(user, mail = { reply: 0, waiting: 0, todo: 0 }, { now = Date.now() } = {}) {
  const me = mine(user), events = eventsOf(user)
  const read = me.sources.length > 0 && me.sources.some(s => seen.get(s.id)?.at)
  const said = []
  if (read) {
    const left = dayPlan(events, new Date(now), now).events.filter(e => !e.allDay && e.busy !== false && e.reply !== 'declined' && Date.parse(e.end) > now)
    const next = left.find(e => Date.parse(e.start) > now)
    const started = left.length && Date.parse(left[0].start) <= now
    const clashes = suggest(events, { now, hours: me.hours, limit: 20 }).filter(s => s.kind === 'clash' && !me.closed[s.id] && new Date(s.event.start).toDateString() === new Date(now).toDateString()).length
    const gaps = freeTimes(events, new Date(now), { now, hours: me.hours })
    if (!left.length) said.push('Nothing left in your calendar today.')
    else {
      const partWay = started || new Date(now).getHours() >= 11
      said.push(`You have ${many(left.length, 'meeting')} ${partWay ? 'left ' : ''}today${next ? `, ${partWay ? 'the next' : 'the first'} at ${clock(Date.parse(next.start))}` : ''}.`)
      if (clashes) said.push(`${clashes === 1 ? 'Two of them clash' : `${clashes} clash`}.`)
      const best = gaps.sort((a, b) => (b[1] - b[0]) - (a[1] - a[0]))[0]
      if (best) said.push(`Your longest gap is ${clock(best[0])} to ${clock(best[1])}.`)
    }
  }
  const todo = [mail.reply && `${many(mail.reply, 'email needs', 'emails need')} a reply`, mail.waiting && `${many(mail.waiting, 'thread has', 'threads have')} gone quiet`, mail.todo && `${many(mail.todo, 'other thing')} to do`].filter(Boolean)
  if (todo.length) said.push(`${todo.join(', ').replace(/, ([^,]*)$/, ' and $1')}.`)
  return { text: said.join(' '), ready: read || todo.length > 0 }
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
  if (!events.length && me.sources.every(s => !seen.get(s.id)?.at)) return { text: 'Their calendar could not be read just now.', suggestions: [], meetings: [] }
  // Meetings it could be sent to are numbered: the AI says which, and never sees a link.
  const meetings = []
  const numbered = e => (joinable(e) ? ` [meeting ${meetings.push(e.key)}]` : e.people && Date.parse(e.end) > now ? ' [no link to join]' : '')
  const line = e => `  - ${e.allDay ? 'all day' : `${clock(Date.parse(e.start))}–${clock(Date.parse(e.end))}`}: ${JSON.stringify(e.title)}${e.names.length ? ` with ${e.names.slice(0, 4).map(n => JSON.stringify(n)).join(', ')}${e.people > 4 ? ` and ${e.people - 4} more` : ''}` : ''}${e.reply === 'waiting' ? ' (not answered yet)' : ''}${numbered(e)}`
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
  const plan = planAhead(events, { now, hours: me.hours, until: readTo(user) })
  const further = plan.weeks.length ? `\nFurther ahead, hours in meetings: ${plan.weeks.map(w => `${w.name.toLowerCase()} ${Math.round(w.minutes / 30) / 2} h`).join(', ')}.\n${plan.notes.map(x => `  - ${x.title}. ${x.why}`).join('\n')}` : ''
  return { text: `${days.join('\n')}${further}\nWhat you would suggest changing (ideas only: none of these new times are in the calendar, so those times are still free):\n${tips.join('\n') || '  nothing: it looks fine'}`, suggestions, meetings }
}
