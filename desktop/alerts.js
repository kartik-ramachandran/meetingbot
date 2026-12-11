// What Buddy speaks up about by itself: an email that needs an answer, meetings
// that clash, one about to start. Pure, so it can be tested; companion.js shows
// them as Windows notifications.
//
// Each is told once. They leave out what an email or a clash is about: a
// screen may be shared.

const DAY = 86_400_000
const person = from => String(from || '').replace(/\s*<[^>]*>/g, '').replace(/^"|"$/g, '').trim() || 'someone'
const list = names => names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
const clock = t => new Date(t).toLocaleTimeString('en-GB', { hour: 'numeric', minute: '2-digit', hour12: true }).replace(':00', '').replace(/\s/g, '').toLowerCase()
function dayName(t, now) {
  const at = d => new Date(new Date(d).getFullYear(), new Date(d).getMonth(), new Date(d).getDate()).getTime()
  const gap = Math.round((at(t) - at(now)) / DAY)
  return gap === 0 ? 'today' : gap === 1 ? 'tomorrow' : `on ${new Date(t).toLocaleDateString('en-GB', { weekday: 'long' })}`
}

/** The whole news as items, most pressing first: { id, kind, … }. */
export const itemsOf = news => [
  ...(news?.soon || []).map(x => ({ ...x, kind: 'soon' })),
  ...(news?.share || []).map(x => ({ ...x, kind: 'share' })),
  ...(news?.emails || []).map(x => ({ ...x, kind: 'email' })).sort((a, b) => Number(b.urgent) - Number(a.urgent)),
  ...(news?.clashes || []).map(x => ({ ...x, kind: 'clash' })),
]

/** Nights are quiet but for a meeting about to start; weekends, but for that and what is urgent. */
export function welcome(item, now) {
  if (item.kind === 'soon' || item.kind === 'share') return true      // a meeting of theirs, just now
  const d = new Date(now)
  if (d.getHours() < 8 || d.getHours() >= 20) return false
  return ![0, 6].includes(d.getDay()) || item.urgent === true
}

/**
 * The next thing to tell them, or null: { ids, kind, title, text }. Several of
 * one kind are told together. In a meeting (`news.busy`), only the next one.
 */
export function nextAlert(news, state, now = Date.now()) {
  const told = state.told || {}
  const due = itemsOf(news).filter(i => welcome(i, now) && !(i.kind === 'soon' && state.alerts?.soon === false))
    .filter(i => !told[i.id] && !(news.busy && i.kind !== 'soon'))
  if (!due.length) return null
  const kind = due[0].kind
  const some = kind === 'soon' ? [due[0]] : due.filter(i => i.kind === kind)
  return { ids: some.map(i => i.id), kind, page: kind !== 'share' ? '#/day' : some.length === 1 ? `#/meetings/${some[0].meeting}` : '#/', ...words(kind, some, now) }
}

function words(kind, some, now) {
  const [first] = some, n = some.length
  if (kind === 'soon') {
    const mins = Math.max(1, Math.round((Date.parse(first.start) - now) / 60_000))
    return { title: `Meeting in ${mins} min`, text: `“${first.title}” is about to start.` }
  }
  if (kind === 'share') return n === 1 ? { title: 'Your notes are ready to check', text: 'Nobody else has them yet. Click to look them over and share them.' }
    : { title: `Notes from ${n} meetings to check`, text: 'Nobody else has them yet. Click to look them over and share them.' }
  if (kind === 'email') {
    const today = some.filter(i => i.urgent).length
    const who = [...new Set(some.map(i => person(i.from)))]
    const from = who.length > 3 ? `${who.slice(0, 3).join(', ')} and others` : list(who)
    if (n === 1) return { title: today ? 'An email needs you today' : 'An email needs a reply', text: `It’s from ${from}. Click to see it.` }
    return { title: `${n} emails need you${today ? `, ${today} of them today` : ''}`, text: `From ${from}. Click to see them.` }
  }
  const when = `${dayName(first.start, now)} at ${clock(first.start)}`
  if (n === 1) return { title: 'Two meetings clash', text: `${when[0].toUpperCase()}${when.slice(1)}. Click to see what could move.` }
  return { title: `${n} clashes in your calendar`, text: `The first is ${when}. Click to see what could move.` }
}

/** They have been told. */
export function tell(state, ids, now = Date.now()) {
  state.told ||= {}
  for (const id of ids) state.told[id] = { at: now }
  for (const [id, t] of Object.entries(state.told)) if (t.at < now - 14 * DAY) delete state.told[id]
}
