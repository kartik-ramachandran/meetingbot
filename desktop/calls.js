// Noticing a call on this computer, so Buddy can ask whether to join it.
//
// What is known comes from native/calls.cs: which apps are using the
// microphone, and the titles of the windows calls happen in. Nothing is
// listened to, and none of it leaves the computer. What the call is, and so
// how Buddy could join it, comes from the calendar (the server's
// /api/app/alerts) or, for Google Meet, from the window's title.

const BROWSERS = { msedge: 'Edge', chrome: 'Chrome', firefox: 'Firefox', brave: 'Brave', vivaldi: 'Vivaldi', opera: 'Opera', arc: 'Arc' }
const PLATFORM = { Teams: 'microsoft', Zoom: 'zoom', 'Google Meet': 'google' }
// The parts of Teams that are not a meeting: "Chat | Sam Lee | Microsoft Teams".
const ELSEWHERE = /^(chat|calendar|activity|teams|teams and channels|calls|files|onedrive|copilot|apps|people|home|settings|search|communities|viva .*|microsoft teams)$/i

const tidy = s => String(s || '').replace(/[\u200b\u200e\u200f]/g, '').replace(/\s+/g, ' ').trim()
const plain = s => tidy(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

/** What a Teams window's title says the meeting is called, or null if it is not a meeting. */
export function teamsMeeting(title) {
  const parts = tidy(title).replace(/^\(\d+\)\s*/, '').split(/\s*\|\s*/)
  if (!/^microsoft teams/i.test(parts.at(-1) || '')) return null
  const compact = /^(meeting|call) compact view$/i.test(parts[0])
  const name = compact ? parts[1] : parts[0]
  return !name || /^microsoft teams/i.test(name) || (!compact && ELSEWHERE.test(name)) ? null : name
}

/** The calls going on: [{ app, name, title, link }], at most one for each app. */
export function callsIn({ mic = [], windows = [] } = {}) {
  const out = [], using = new Set(mic)
  const titles = app => windows.filter(w => w.app === app).map(w => tidy(w.title))
  const add = (app, name, title, link = null) => { if (!out.some(c => c.name === name)) out.push({ app, name, platform: PLATFORM[name], title: title || null, link }) }

  for (const app of ['ms-teams', 'teams']) if (using.has(app)) add(app, 'Teams', titles(app).map(teamsMeeting).find(Boolean))
  if (using.has('zoom') || titles('zoom').some(t => /^zoom (meeting|webinar)\b/i.test(t))) add('zoom', 'Zoom', null)
  for (const app of Object.keys(BROWSERS)) {
    if (!using.has(app)) continue
    const seen = titles(app)
    const meet = seen.find(t => /^(google )?meet\b/i.test(t) || /\b[a-z]{3}-[a-z]{4}-[a-z]{3}\b/.test(t))
    const teams = seen.find(t => /\bmicrosoft teams\b/i.test(t)), zoom = seen.find(t => /\bzoom\b/i.test(t))
    if (meet) {
      const code = /\b[a-z]{3}-[a-z]{4}-[a-z]{3}\b/.exec(meet)?.[0]
      add(app, 'Google Meet', code ? null : /^(?:google )?meet\s*[-–:]\s*(.+?)(?:\s+[-–]\s+.*)?$/i.exec(meet)?.[1], code ? `https://meet.google.com/${code}` : null)
    } else if (teams) add(app, 'Teams', teamsMeeting(teams.replace(/(microsoft teams).*$/i, '$1')))
    else if (zoom) add(app, 'Zoom', null)
    else add(app, BROWSERS[app], null)           // something in a browser: a call only if the calendar agrees
  }
  return out
}

/**
 * The calls, with how Buddy could join each: { ..., pick, options, going }.
 * `pick` is the meeting in the calendar it must be; `options`, the ones it
 * could be. `going`: Buddy is in it already, or on its way.
 */
export function matchCalls(calls, { on = [], meetings = [], now = Date.now() } = {}) {
  const joinable = on.filter(e => e.canJoin)
  return calls.filter(c => c.platform || joinable.length).map(call => {
    const name = plain(call.title)
    const same = name && joinable.find(e => { const t = plain(e.title); return t && (t === name || (Math.min(t.length, name.length) > 5 && (t.includes(name) || name.includes(t)))) })
    // Titled something else, it is another call; untitled, the only meeting on now is a fair guess.
    const pick = call.link ? null : same || (!name && joinable.length === 1 ? joinable[0] : null)
    const going = meetings.some(m => (!call.platform || m.platform === call.platform || m.platform === 'here') && (['starting', 'joining', 'recording'].includes(m.status) || (m.status === 'scheduled' && Math.abs(Date.parse(m.joinAt) - now) < 10 * 60_000)))
    const brief = e => ({ key: e.key, title: e.title })
    return { ...call, pick: pick ? brief(pick) : null, options: call.link ? [] : joinable.filter(e => e !== pick).map(brief), going }
  })
}

const GONE_MS = 45_000            // quiet this long, and it has ended

/**
 * Keep an eye out. Each call is asked about once, when it has been seen twice
 * running: a voice message or a mic test is not a call.
 *   look()      what is going on now, from matchCalls
 *   ask(call)   ask about it; asking()  whether to
 *   changed(l)  the calls to ask about have changed
 */
export function createCallWatch({ look, ask, asking = () => true, changed = () => {}, now = Date.now }) {
  const known = new Map()         // id -> { call, last, times, asked, dismissed }
  let shown = '[]', looking = null, next = 1
  const waiting = () => [...known.values()].filter(k => k.asked && !k.dismissed && !k.call.going).map(k => ({ ...k.call, id: k.id }))
  const tell = () => { const list = waiting(), as = JSON.stringify(list); if (as !== shown) { shown = as; changed(list) } }

  async function see() {
    const calls = await look()
    for (const call of calls) {
      // The same call, unless the calendar says it is another meeting: its name
      // comes and goes with its window.
      const k = [...known.values()].find(x => x.call.name === call.name && (!x.call.pick || !call.pick || x.call.pick.key === call.pick.key)) || { id: String(next++), times: 0 }
      const named = call.pick || !k.call ? call : { ...call, title: call.title || k.call.title, pick: k.call.pick, options: k.call.options }
      known.set(k.id, { ...k, call: named, last: now(), times: k.times + 1 })
    }
    for (const [id, k] of known) if (now() - k.last > GONE_MS) known.delete(id)
    return calls
  }

  return {
    waiting,
    /** Whether a call in this app is going on, as far as it can tell. */
    has: name => [...known.values()].some(k => k.call.name === name),
    async tick() {
      if (looking) return
      looking = see().catch(() => {})
      await looking
      looking = null
      for (const k of known.values()) {
        if (k.asked || k.dismissed || k.call.going || k.times < 2 || k.last < now() - 1000 || !asking()) continue
        k.asked = true
        ask(k.call)
      }
      tell()
    },
    /** Asked to look, with the button: everything there is, whether or not it was turned down before. */
    async check() {
      await looking
      await see()
      for (const k of known.values()) { k.asked = true; k.dismissed = false }
      tell()
      return [...known.values()].map(k => ({ ...k.call, id: k.id }))
    },
    dismiss(id) { const k = known.get(id); if (k) { k.asked = true; k.dismissed = true } tell() },
  }
}
