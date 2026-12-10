// What Buddy speaks up about by itself: an email that needs an answer, meetings
// that clash, one about to start. Pure, so it can be tested; companion.js shows
// them by walking the robot in.
//
// Each is told once. What is said aloud leaves out what an email or a clash is
// about: others may hear it.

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
  ...(news?.emails || []).map(x => ({ ...x, kind: 'email' })).sort((a, b) => Number(b.urgent) - Number(a.urgent)),
  ...(news?.clashes || []).map(x => ({ ...x, kind: 'clash' })),
]

/** Nights are quiet but for a meeting about to start; weekends, but for that and what is urgent. */
export function welcome(item, now) {
  if (item.kind === 'soon') return true
  const d = new Date(now)
  if (d.getHours() < 8 || d.getHours() >= 20) return false
  return ![0, 6].includes(d.getDay()) || item.urgent === true
}

/**
 * The next thing to tell them, or null: { ids, kind, title, text (the bubble),
 * say (aloud) }. Several of one kind are told together.
 */
export function nextAlert(news, state, now = Date.now()) {
  const told = state.told || {}
  const due = itemsOf(news).filter(i => welcome(i, now) && !(i.kind === 'soon' && state.alerts?.soon === false))
    .filter(i => { const t = told[i.id]; return !t || (t.again && t.again <= now) })
  if (!due.length) return null
  const kind = due[0].kind
  const some = kind === 'soon' ? [due[0]] : due.filter(i => i.kind === kind)
  return { ids: some.map(i => i.id), kind, ...words(kind, some, now) }
}

function words(kind, some, now) {
  const [first] = some, n = some.length
  if (kind === 'soon') {
    const mins = Math.max(1, Math.round((Date.parse(first.start) - now) / 60_000))
    return { title: `Meeting in ${mins} min`, text: `“${first.title}”${first.canJoin ? '. To have me there, say “join my next meeting”.' : ' is about to start.'}`,
      say: `You have a meeting in ${mins} minute${mins === 1 ? '' : 's'}.` }
  }
  if (kind === 'email') {
    const today = some.filter(i => i.urgent).length
    const who = [...new Set(some.map(i => person(i.from)))]
    const from = who.length > 3 ? `${who.slice(0, 3).join(', ')} and others` : list(who)
    if (n === 1) return { title: today ? 'An email needs you today' : 'An email needs a reply', text: `${from}: ${first.why}`.slice(0, 220), say: `An email from ${from} needs you${today ? ' today' : ''}.` }
    return { title: `${n} emails need you`, text: `From ${from}.${today ? ` ${today === n ? 'All of them' : today} need${today === 1 ? 's' : ''} you today.` : ''}`, say: `${n} emails need you${today ? `, ${today} of them today` : ''}.` }
  }
  const when = `${dayName(first.start, now)} at ${clock(first.start)}`
  if (n === 1) return { title: 'Two meetings clash', text: `${first.title}.`, say: `Two of your meetings clash ${when}.` }
  return { title: `${n} clashes in your calendar`, text: `${some.slice(0, 2).map(i => i.title).join('. ')}.${n > 2 ? ` And ${n - 2} more.` : ''}`, say: `You have ${n} clashes in your calendar. The first is ${when}.` }
}

/** They have been told. */
export function tell(state, ids, now = Date.now()) {
  state.told ||= {}
  for (const id of ids) state.told[id] = { at: now }
  for (const [id, t] of Object.entries(state.told)) if (t.at < now - 14 * DAY) delete state.told[id]
}

/** Snoozed from the bubble: the robot comes back with it. */
export function tellAgain(state, ids, minutes, now = Date.now()) {
  state.told ||= {}
  for (const id of ids) state.told[id] = { at: now, again: now + minutes * 60_000 }
}
