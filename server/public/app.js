// Buddy web app. No framework and no build step: two views (the home
// page and one meeting), rendered from the server's JSON and refreshed by
// polling while a bot is at work.
//
// Everything that came from a meeting — names, transcript, summary — is put on
// the page as text nodes, never as HTML.

const PLATFORMS = {
  google: { name: 'Google Meet', short: 'Meet', icon: 'meet' },
  microsoft: { name: 'Microsoft Teams', short: 'Teams', icon: 'teams' },
  zoom: { name: 'Zoom', short: 'Zoom', icon: 'zoom' },
  here: { name: 'Call on this computer', short: 'Call', icon: 'call' },
}
/** What a meeting is called: its name, or without one, what kind it is. */
const nameOf = m => m.title || (m.platform === 'here' || m.platform === 'google' ? PLATFORMS[m.platform].name : PLATFORMS[m.platform] ? `${PLATFORMS[m.platform].short} meeting` : 'Meeting')

// Plain-language status: what it means, what (if anything) the user should do.
const STATUS = {
  scheduled: { label: 'Scheduled', tone: '', step: -1,
    guide: 'It will join at the time below. Someone in the meeting will need to let it in from the lobby.' },
  starting: { label: 'Starting up', tone: 'wait', step: 0,
    guide: 'Buddy is getting ready. This takes a few seconds.' },
  joining: { label: 'Waiting to be let in', tone: 'wait', step: 1,
    guide: 'Look in your meeting for someone waiting in the lobby, and click Admit or Let in. It will wait about 5 minutes.' },
  recording: { label: 'Recording', tone: 'live', step: 2,
    guide: 'Buddy is in the meeting and listening. The transcript fills in as people talk. It leaves by itself when the meeting ends.' },
  summarising: { label: 'Writing the notes', tone: 'wait', step: 3,
    guide: 'The meeting has ended. The summary will appear here in a minute or two.' },
  done: { label: 'Notes ready', tone: 'ok', step: 4, guide: '' },
  failed: { label: 'Didn’t work', tone: 'bad', step: -1, guide: '' },
  cancelled: { label: 'Cancelled', tone: '', step: -1, guide: 'You stopped Buddy before it recorded anything.' },
}
const NOT_LET_IN = { label: 'Not let in', tone: 'bad', step: -1, guide: '' }
const DECLINED = { label: 'Asked to leave', tone: '', step: -1, guide: 'Someone in the meeting asked Buddy to leave, so it did. Nothing it heard was kept.' }
const NO_NOTES = { label: 'Transcript only', tone: 'wait', step: 4, guide: '' }
const PAUSED = { label: 'Paused', tone: 'wait', step: 2, guide: '' }
const statusOf = m => (m.status === 'recording' && m.pausedAt ? PAUSED : m.declined && m.status === 'cancelled' ? DECLINED : m.status === 'failed' && m.notLetIn ? NOT_LET_IN : m.status === 'done' && m.summaryError ? NO_NOTES : STATUS[m.status] || STATUS.failed)
const ACTIVE = new Set(['scheduled', 'starting', 'joining', 'recording', 'summarising'])
const STEPS = ['Sent', 'Let in', 'Recording', 'Notes ready']

const view = document.getElementById('view')
const notices = document.getElementById('notices')
let pollTimer = null
let renderToken = 0

// ---------------------------------------------------------------------------
// Small helpers

/** Create an element. Children may be strings (added as text) or nodes. */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag)
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value)
    else if (key === 'class') el.className = value
    else el.setAttribute(key, value === true ? '' : value)
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue
    el.append(child instanceof Node ? child : String(child))
  }
  return el
}

/**
 * A Phosphor icon (vendored in icons.js), drawn in the current text colour.
 * The SVG content is our own static file, never data from a meeting.
 */
function icon(name, cls = '') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 256 256')
  svg.setAttribute('fill', 'currentColor')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('class', `icon ${cls}`.trim())
  svg.innerHTML = (typeof ICONS !== 'undefined' && ICONS[name]) || ''
  return svg
}

/** "Settings → Voice", with the arrows drawn as icons (read out as "then"). */
function trail(text) {
  return text.split(' → ').flatMap((part, i) => {
    if (!i) return [part]
    const caret = icon('next', 'trail')
    caret.removeAttribute('aria-hidden')
    caret.setAttribute('role', 'img')
    caret.setAttribute('aria-label', 'then')
    return [caret, part]
  })
}

/** The top of a page: what it's called, what it's for, and Buddy. */
function pageHead(title, says, { kicker, mood = '', cls = '' } = {}) {
  return h('header', { class: `ph ${cls}`.trim() },
    h('div', { class: 'ph-main' }, kicker && h('p', { class: 'ph-kicker' }, kicker), h('h1', {}, title), says && h('p', { class: 'ph-says' }, says)),
    h('div', { class: 'ph-bot', 'data-buddy': mood, 'aria-hidden': 'true' }))
}

// Icons named in the page's own markup: <span data-icon="…">.
for (const el of document.querySelectorAll('[data-icon]')) el.replaceWith(icon(el.dataset.icon, el.className))

/**
 * An (i) button with an explanation that shows on hover, on keyboard focus,
 * or on a tap — tapping is the only way on a phone. It often sits inside a
 * <label>, so its clicks must not also tick the box the label belongs to.
 */
let infoCount = 0
function info(text, name = 'this option') {
  const id = `info-${++infoCount}`
  const pop = h('span', { class: 'info-pop', role: 'tooltip', id, hidden: true }, text)
  const btn = h('button', { type: 'button', class: 'info-btn', 'aria-label': `About ${name}`, 'aria-describedby': id, 'aria-expanded': 'false' }, icon('info'))
  let pinned = false
  const show = on => {
    pop.hidden = !on
    btn.setAttribute('aria-expanded', String(on))
    if (!on) return
    // Keep the box on screen: on a phone, a box opening beside a button near
    // the right edge would otherwise push the whole page sideways.
    const r = btn.getBoundingClientRect()
    const width = Math.min(340, window.innerWidth - 32)
    pop.style.width = `${width}px`
    pop.style.left = `${Math.max(16, Math.min(r.left - 12, window.innerWidth - width - 16))}px`
    pop.style.top = `${r.bottom + 8}px`
  }
  // It is positioned against the window, so it must not stay open while the page moves under it.
  window.addEventListener('scroll', () => { if (!pop.hidden) { pinned = false; show(false) } }, { passive: true })
  btn.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); pinned = !pinned; show(pinned) })
  btn.addEventListener('mouseenter', () => show(true))
  btn.addEventListener('mouseleave', () => { if (!pinned) show(false) })
  btn.addEventListener('focus', () => show(true))
  btn.addEventListener('blur', () => { pinned = false; show(false) })
  btn.addEventListener('keydown', e => { if (e.key === 'Escape') { pinned = false; show(false) } })
  return h('span', { class: 'info' }, btn, pop)
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
  })
  if (res.status === 204) return null
  const type = res.headers.get('content-type') || ''
  const body = type.includes('json') ? await res.json() : await res.text()
  // Signed out (the session ran out, or someone signed out in another tab).
  if (res.status === 401 && path.startsWith('/api/app/') && authState?.signedIn) { authState = null; route() }
  if (!res.ok) throw Object.assign(new Error(body?.error || `Something went wrong (${res.status}).`), { consent: Boolean(body?.consent) })
  return body
}

function when(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  const today = new Date()
  const sameDay = d.toDateString() === today.toDateString()
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  if (sameDay) return `Today, ${time}`
  return `${d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })}, ${time}`
}

function duration(fromIso, toIso) {
  if (!fromIso) return ''
  const mins = Math.max(0, Math.round((new Date(toIso || Date.now()) - new Date(fromIso)) / 60000))
  if (mins < 1) return 'under a minute'
  if (mins < 60) return `${mins} min`
  return `${Math.floor(mins / 60)} h ${mins % 60} min`
}

function pill(m) {
  if (m.status === 'done' && m.share === 'waiting') return h('span', { class: 'pill wait' }, icon('send'), 'Check and share')
  const s = statusOf(m)
  return h('span', { class: `pill ${s.tone}` }, icon(m.status in STATUS ? m.status : 'info'), s.label)
}

function toast(message) {
  const el = h('div', { class: 'toast', role: 'status' }, message)
  document.body.append(el)
  setTimeout(() => el.remove(), 2500)
}

function schedule(fn, ms) {
  clearTimeout(pollTimer)
  pollTimer = setTimeout(fn, ms)
}

/**
 * Just enough markdown for the summaries: headings, bullet and numbered lists,
 * bold, italics and paragraphs. Built as DOM nodes, so nothing in the text can
 * become markup.
 */
function markdown(text) {
  const root = h('div', { class: 'notes' })
  let list = null
  let para = []

  const inline = (line) => {
    const out = []
    const re = /(\*\*[^*]+\*\*|__[^_]+__|\*[^*\s][^*]*\*|_[^_\s][^_]*_)/g
    let last = 0
    for (const m of line.matchAll(re)) {
      if (m.index > last) out.push(line.slice(last, m.index))
      const t = m[0]
      const bold = t.startsWith('**') || t.startsWith('__')
      out.push(h(bold ? 'strong' : 'em', {}, bold ? t.slice(2, -2) : t.slice(1, -1)))
      last = m.index + t.length
    }
    if (last < line.length) out.push(line.slice(last))
    return out
  }
  const flushPara = () => { if (para.length) root.append(h('p', {}, inline(para.join(' ')))); para = [] }
  const closeList = () => { list = null }

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd()
    let m
    if (!line.trim()) { flushPara(); closeList(); continue }
    if ((m = /^#{1,6}\s+(.*)$/.exec(line))) {
      flushPara(); closeList()
      root.append(h('h2', {}, inline(m[1])))
    } else if ((m = /^\s*[-*•]\s+(.*)$/.exec(line))) {
      flushPara()
      if (!list || list.tagName !== 'UL') { list = h('ul'); root.append(list) }
      list.append(h('li', {}, inline(m[1])))
    } else if ((m = /^\s*\d+[.)]\s+(.*)$/.exec(line))) {
      flushPara()
      if (!list || list.tagName !== 'OL') { list = h('ol'); root.append(list) }
      list.append(h('li', {}, inline(m[1])))
    } else {
      closeList()
      para.push(line.trim())
    }
  }
  flushPara()
  return root
}

function download(filename, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }))
  const a = h('a', { href: url, download: filename })
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

// ---------------------------------------------------------------------------
// Readiness notices, shown on every page

// ---------------------------------------------------------------------------
// A call on this computer: shall Buddy join it? Only in the desktop app, which
// is what notices one (desktop/calls.js).

const callBox = document.getElementById('calls')
const canSeeCalls = Boolean(window.desktopCompanion?.calls)

/** Send Buddy to the call, then on to its page. */
async function joinCall(call, send, button) {
  if (!await ask({ yes: 'Send Buddy' }, 'Send Buddy to this call?\n\nIt will ask to join now, record and transcribe the meeting, and say so in its chat. Make sure the people in it are happy with that.')) return
  button.disabled = true
  toast(send.key ? 'Finding the link…' : 'Sending Buddy…')
  try {
    const rec = send.key
      ? await api('/api/app/day/join', { method: 'POST', body: JSON.stringify({ key: send.key }) })
      : await api('/api/app/meetings', { method: 'POST', body: JSON.stringify({ url: send.url, avatar: true }) })
    toast(rec.shared ? 'Buddy is already going to that one.' : 'Buddy is on its way. Let it in when it knocks.')
    if (call) window.desktopCompanion.calls.dismiss(call.id)
    else showCalls([])
    location.hash = `#/meetings/${rec.id}`
  } catch (e) { toast(e.message); button.disabled = false }
}

/** What to say before Buddy listens in from here, and the box to tick. */
function beforeListening(call, back) {
  const title = call?.pick?.title || call?.title || (call?.platform ? `${call.name} call` : '')
  const sure = h('input', { type: 'checkbox' })
  const start = h('button', { class: 'call-yes', type: 'button', disabled: true }, icon('recording'), 'Start taking notes')
  sure.addEventListener('change', () => { start.disabled = !sure.checked })
  start.addEventListener('click', async () => {
    start.disabled = true
    try { await window.desktopCompanion.calls.listen({ title, name: call?.name }) }
    catch (e) { toast(e.message.replace(/^Error invoking remote method '[^']*': (Error: )?/, '')); start.disabled = !sure.checked }
  })
  const say = 'Hi, I’d like Buddy to record this call and take notes for me. Is everyone OK with that? If not, just say “Buddy, please leave the meeting” and it will stop.'
  return h('section', { class: 'call asking', 'aria-label': 'Take notes from this computer' },
    h('span', { class: 'call-sign' }, icon('waveform')),
    h('div', { class: 'call-main' }, h('strong', {}, 'Take notes from this computer'),
      h('p', {}, 'I’ll record your microphone and what this computer plays, then write it up. Nobody else on the call can see that I am, so ask them first. I hear you even when you’re muted in the call.'),
      h('label', { class: 'check call-sure' }, sure, h('span', {}, 'Everyone on the call knows, and is OK with it')),
      h('button', { class: 'call-other', type: 'button', onclick: async () => { try { await navigator.clipboard.writeText(say); toast('Copied. Paste it in the call’s chat.') } catch { toast(say) } } }, icon('copy'), 'Copy a message to ask them')),
    h('div', { class: 'call-acts' }, start, h('button', { class: 'call-no', type: 'button', onclick: back }, 'Back')))
}

/** Taking notes of a call from here, now. */
function hereCard(now) {
  const time = h('span', { class: 'call-time' })
  const tick = () => { const s = Math.max(0, Math.round((Date.now() - Date.parse(now.startedAt)) / 1000)); time.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` }
  tick()
  const timer = setInterval(() => (time.isConnected ? tick() : clearInterval(timer)), 1000)
  const deaf = Date.now() - Date.parse(now.startedAt) > 60_000 && !now.heard.others
  return h('section', { class: 'call here', 'aria-label': 'Taking notes' },
    h('span', { class: 'call-sign' }, icon('recording')),
    h('div', { class: 'call-main' }, h('strong', {}, now.stopping ? 'Finishing off' : 'Taking notes on your call ', !now.stopping && time),
      h('p', {}, now.stopping ? 'Writing up what I heard…' : [now.title ? `“${now.title}”. ` : '', h('a', { href: `#/meetings/${now.id}` }, 'See what I’ve heard')]),
      deaf && !now.stopping && h('p', { class: 'call-deaf' }, 'I haven’t heard the others yet. If they’re talking, check the call is using your Windows default speaker or headset.')),
    h('div', { class: 'call-acts' }, !now.stopping && h('button', { class: 'call-stop', type: 'button', onclick: e => { e.currentTarget.disabled = true; window.desktopCompanion.calls.stop(); location.hash = `#/meetings/${now.id}` } }, icon('stop'), 'Stop and write the notes')))
}

function callCard(call) {
  const where = call?.platform ? `a ${call.name} call` : 'a call'
  const close = h('button', { class: 'call-no', type: 'button' }, call ? 'Not now' : 'Close')
  close.addEventListener('click', () => { if (call) window.desktopCompanion.calls.dismiss(call.id); drawCalls({ ...callsShown, calls: callsShown.calls.filter(c => c !== call) }) })
  const known = call?.pick || call?.link
  const join = known && !call.going && h('button', { class: 'call-yes', type: 'button' }, icon('robot'), 'Join and take notes')
  if (join) join.addEventListener('click', () => joinCall(call, call.pick ? { key: call.pick.key } : { url: call.link }, join))
  const others = (!call || call.going ? [] : call.options).slice(0, 4).map(o => {
    const b = h('button', { class: 'call-other', type: 'button' }, icon('calendar'), o.title)
    b.addEventListener('click', () => joinCall(call, { key: o.key }, b))
    return b
  })
  // No link, as in a one-to-one: notes can be taken from here instead.
  const fromHere = !call?.going && h('button', { class: known ? 'call-no' : 'call-yes', type: 'button' }, icon('waveform'), 'Take notes from here')
  const link = !known && !call?.going && h('input', { type: 'url', placeholder: 'Or paste the call’s link, and I’ll join it', 'aria-label': 'The call’s link', autocomplete: 'off' })
  const go = link && h('button', { class: 'call-other', type: 'submit' }, 'Join')
  const form = link && h('form', { class: 'call-link', novalidate: true }, link, go)
  form && form.addEventListener('submit', e => { e.preventDefault(); if (link.value.trim()) joinCall(call, { url: link.value.trim() }, go); else link.focus() })
  const card = h('section', { class: `call${call?.going ? ' going' : ''}`, 'aria-label': 'Call in progress' },
    h('span', { class: 'call-sign' }, icon('call')),
    h('div', { class: 'call-main' },
      h('strong', {}, !call ? 'I can’t see a call on this computer' : `You’re on ${where}`),
      h('p', {}, !call ? 'On one anyway? I can take notes from here, or join it if it has a link.'
        : call.going ? 'Buddy is already on its way, or in it.'
          : call.pick ? ['It looks like ', h('b', {}, `“${call.pick.title}”`), '. Want me to join and take notes?']
            : call.link ? 'Want me to join and take notes?'
              : others.length ? 'Want notes? Tell me which meeting it is, or I can take them from here.'
                : 'Want notes? It isn’t in your calendar, so I can take them from here. No link needed.'),
      others.length > 0 && h('div', { class: 'call-others' }, call.pick ? h('span', {}, 'Or is it:') : null, others),
      form),
    h('div', { class: 'call-acts' }, join, fromHere, close))
  if (fromHere) fromHere.addEventListener('click', () => { const ask = beforeListening(call, () => ask.replaceWith(card)); card.replaceWith(ask); ask.querySelector('input').focus() })
  return card
}

let callsShown = { calls: [], here: null }
function drawCalls(now) {
  callsShown = now
  callBox.replaceChildren(...(now.here ? [hereCard(now.here)] : now.calls.map(callCard)))
}
const showCalls = list => drawCalls({ ...callsShown, calls: list })
/** The button: look now. Says so if there is nothing to see. */
async function checkForCalls(button) {
  const was = button && [...button.childNodes]
  if (button) { button.disabled = true; button.replaceChildren(icon('refresh'), 'Looking…') }
  try {
    const list = await window.desktopCompanion.calls.check()
    showCalls(list?.length ? list : [null])
    callBox.scrollIntoView({ block: 'center', behavior: 'smooth' })
  } catch { toast('I couldn’t check for calls just now.') }
  finally { if (button) { button.disabled = false; button.replaceChildren(...was) } }
}
if (canSeeCalls) {
  // What is being typed or chosen there stays, unless the calls have changed.
  window.desktopCompanion.calls.onChange(now => {
    const looked = callsShown.calls.includes(null) && !now.calls.length && !now.here && !callsShown.here
    if (JSON.stringify(now) !== JSON.stringify(callsShown) && !looked) drawCalls(now)
  })
  window.desktopCompanion.calls.onCheck(() => checkForCalls())
  window.desktopCompanion.calls.now().then(drawCalls).catch(() => {})
}

async function refreshNotices() {
  let s
  try { s = await api('/api/app/status') } catch { return }
  notices.replaceChildren()
  if (s.launcher === 'process') {
    if (!s.dockerRunning) notices.append(h('div', { class: 'alert bad', role: 'alert' },
      h('strong', {}, 'Buddy can’t join meetings on this computer.'),
      'It joins through Microsoft Edge, which isn’t installed here.'))
  } else if (s.launcher === 'queue') {
    if (!s.dockerRunning) notices.append(h('div', { class: 'alert bad', role: 'alert' },
      h('strong', {}, 'Buddy can’t join meetings right now.'),
      'Its service can’t be reached. Try again in a few minutes; if it keeps happening, tell whoever runs Buddy.'))
  } else if (!s.dockerRunning) {
    notices.append(h('div', { class: 'alert bad', role: 'alert' },
      h('strong', {}, 'Buddy can’t join meetings right now.'),
      'The service it runs on (Docker) isn’t started on this computer. Ask whoever set this up to start Docker Desktop, then reload this page.'))
  } else if (!s.imagePresent) {
    notices.append(h('div', { class: 'alert bad', role: 'alert' },
      h('strong', {}, 'Buddy hasn’t been installed yet.'),
      'Whoever set this up needs to run the one-time setup (npm run setup in the server folder), then reload this page.'))
  }
  if (!s.transcription) {
    notices.append(h('div', { class: 'alert warn' },
      h('strong', {}, 'Transcripts are switched off.'),
      'Meetings will be recorded, but there will be no transcript or notes until a speech-to-text service is set up.'))
  } else if (!s.summary) {
    notices.append(h('div', { class: 'alert warn' },
      h('strong', {}, 'Buddy can’t write notes yet.'),
      s.launcher === 'process'
        ? 'Install Claude Code and sign in to it (claude.ai/code), then restart Buddy: it writes the notes with your own Claude account. Until then you get the full transcript.'
        : 'You’ll get a full transcript, but no written summary or action items.'))
  }
}

// ---------------------------------------------------------------------------
// Home: send a notetaker, see your meetings

/** Local "YYYY-MM-DDTHH:MM", for whenPicker(). */
function localInputValue(date) {
  const d = new Date(date.getTime() - date.getTimezoneOffset() * 60000)
  return d.toISOString().slice(0, 16)
}

/** A dropdown of times, every 15 minutes, worth "HH:MM" (24-hour). */
function timePicker(value, label) {
  const times = new Set(Array.from({ length: 96 }, (_, i) => `${String(Math.floor(i / 4)).padStart(2, '0')}:${String((i % 4) * 15).padStart(2, '0')}`))
  if (value) times.add(value) // 8:40, say, set before this was a dropdown
  const said = t => new Date(2000, 0, 1, ...t.split(':').map(Number)).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  return h('select', { class: 'time-pick', 'aria-label': label },
    [...times].sort().map(t => h('option', { value: t, selected: t === value }, said(t))))
}

let whenCount = 0
/**
 * A day and a time: a button that opens a month to pick from, and a dropdown
 * of times. Its .value is local "YYYY-MM-DDTHH:MM", like a datetime-local
 * input's, so it stands in for one.
 */
function whenPicker({ value, label, hidden }) {
  const pad = n => String(n).padStart(2, '0')
  const key = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  const dayOf = k => new Date(`${k}T12:00`)
  const id = `when-${++whenCount}`
  let chosen = value.slice(0, 10), focus = chosen
  const time = timePicker(value.slice(11, 16), `${label}: time`)
  const shown = h('span', {})
  const button = h('button', { type: 'button', class: 'day-pick', popovertarget: id }, icon('week'), shown)
  const title = h('strong', { 'aria-live': 'polite' })
  const grid = h('div', { class: 'month-days' })
  const step = (months, name, sign) => h('button', { type: 'button', class: 'month-step', 'aria-label': name, onclick: () => {
    const d = dayOf(focus); d.setDate(1); d.setMonth(d.getMonth() + months); move(key(d))
  } }, icon(sign))
  const back = step(-1, 'Previous month', 'previous'), on = step(1, 'Next month', 'next')
  // Monday first: 1 January 2024 was one.
  const names = Array.from({ length: 7 }, (_, i) => h('span', { 'aria-hidden': 'true' }, new Date(2024, 0, 1 + i).toLocaleDateString([], { weekday: 'narrow' })))
  const month = h('div', { class: 'month', id, popover: 'auto', role: 'dialog', 'aria-label': label },
    h('div', { class: 'month-top' }, back, title, on), h('div', { class: 'month-names' }, names), grid)

  function draw() {
    const today = key(new Date()), first = dayOf(focus)
    first.setDate(1)
    title.textContent = first.toLocaleDateString([], { month: 'long', year: 'numeric' })
    back.disabled = focus.slice(0, 7) <= today.slice(0, 7)
    const blanks = (first.getDay() + 6) % 7
    const days = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate()
    grid.replaceChildren(...Array.from({ length: blanks }, () => h('span', {})), ...Array.from({ length: days }, (_, i) => {
      const k = `${focus.slice(0, 8)}${pad(i + 1)}`
      return h('button', {
        type: 'button', 'data-day': k, class: k === today ? 'today' : null, disabled: k < today,
        tabindex: k === focus ? '0' : '-1', 'aria-pressed': String(k === chosen),
        'aria-label': dayOf(k).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' }),
        onclick: () => { chosen = focus = k; draw(); month.hidePopover?.(); button.focus() },
      }, String(i + 1))
    }))
    const said = dayOf(chosen).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })
    shown.textContent = chosen === today ? 'Today' : said
    button.setAttribute('aria-label', `${label}: ${said}`)
  }
  /** Look at another day, never one that has gone. */
  function move(k, take) {
    const today = key(new Date())
    focus = k < today ? today : k
    draw()
    if (take) grid.querySelector(`[data-day="${focus}"]`)?.focus()
  }
  grid.addEventListener('keydown', e => {
    const by = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key]
    if (!by) return
    e.preventDefault()
    const d = dayOf(focus); d.setDate(d.getDate() + by); move(key(d), true)
  })
  month.addEventListener('beforetoggle', e => { if (e.newState === 'open') move(chosen) })
  month.addEventListener('toggle', e => { if (e.newState === 'open') grid.querySelector('[tabindex="0"]')?.focus() })
  draw()

  const el = h('span', { class: 'when-pick', role: 'group', 'aria-label': label, hidden }, button, month, time)
  Object.defineProperty(el, 'value', { get: () => `${chosen}T${time.value}` })
  el.focus = () => button.focus()
  return el
}

/** A dropdown or month is open, so don't redraw the page under it. */
const picking = () => { try { return Boolean(document.querySelector('select:open, .month:popover-open, .cal-pop:popover-open')) } catch { return false } }

const sideTab = new Map()      // which tab was last open, on each page that has them

/** A page in tabs down the side (along the top when narrow): [id, label, icon, ...what's in it]. */
function sideTabs(page, label, tabs) {
  const list = h('div', { class: 'side-tabs', role: 'tablist', 'aria-orientation': 'vertical', 'aria-label': label })
  const panels = tabs.map(([id, , , ...body]) => h('div', { role: 'tabpanel', id: `${page}-${id}`, 'aria-labelledby': `${page}-tab-${id}`, hidden: true }, ...body))
  const pick = (n, focus) => {
    sideTab.set(page, tabs[n][0])
    panels.forEach((p, i) => { p.hidden = i !== n })
    ;[...list.children].forEach((b, i) => { b.setAttribute('aria-selected', String(i === n)); b.tabIndex = i === n ? 0 : -1 })
    if (focus) list.children[n].focus()
  }
  tabs.forEach(([id, name, sign], i) => list.append(h('button', { type: 'button', role: 'tab', id: `${page}-tab-${id}`, 'aria-controls': `${page}-${id}`,
    onclick: e => { pick(i); e.currentTarget.scrollIntoView({ block: 'nearest', inline: 'center' }); if (list.getBoundingClientRect().top < 0) view.scrollIntoView() },
    onkeydown: e => {
      const to = { ArrowDown: i + 1, ArrowRight: i + 1, ArrowUp: i - 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key]
      if (to !== undefined) { e.preventDefault(); pick((to + tabs.length) % tabs.length, true) }
    } }, icon(sign), name)))
  pick(Math.max(0, tabs.findIndex(t => t[0] === sideTab.get(page))))
  requestAnimationFrame(() => { const on = list.querySelector('[aria-selected="true"]'); if (on) list.scrollLeft = on.offsetLeft - list.offsetLeft - 20 })
  return h('div', { class: 'side' }, list, h('div', { class: 'side-panels' }, panels))
}

let meetingRowCount = 0
/**
 * One meeting to send a notetaker to: its link, when to join, and whether the
 * bot talks back there or only takes notes (for meetings you won't be in).
 */
function meetingEntry({ talkDefault, removable, onRemove, onChange, onJoinNow }) {
  const n = ++meetingRowCount
  const url = h('input', { id: `url-${n}`, type: 'url', required: true, autocomplete: 'off',
    placeholder: 'Meeting link, or the meeting ID from the invite', 'aria-describedby': 'url-hint' })
  // Passcodes are secrets: masked as typed, never shown back by the server.
  const passcode = h('input', { id: `pass-${n}`, type: 'password', autocomplete: 'off', spellcheck: 'false',
    placeholder: 'Passcode', 'aria-label': 'Meeting passcode (optional)', maxlength: 64 })
  // Join now sends Buddy straight away; Schedule for later asks when.
  let mode = 'now'
  const nowBtn = h('button', { type: 'button', class: 'when-btn join-now' }, icon('lightning'), 'Join now')
  const laterBtn = h('button', { type: 'button', class: 'when-btn', 'aria-pressed': 'false' }, icon('scheduled'), 'Schedule for later')
  const when = h('span', { class: 'when-toggle', role: 'group', 'aria-label': 'When should it join?' }, nowBtn, laterBtn)
  const soon = new Date(Date.now() + 30 * 60000)
  soon.setMinutes(soon.getMinutes() < 30 ? 30 : 60, 0, 0)
  const at = whenPicker({ value: localInputValue(soon), label: 'Join at', hidden: true })
  const choose = m => {
    mode = m
    laterBtn.setAttribute('aria-pressed', String(m === 'later'))
    at.hidden = m !== 'later'
    if (!at.hidden) at.focus()
    onChange?.()
  }
  nowBtn.addEventListener('click', () => { choose('now'); onJoinNow?.() })
  laterBtn.addEventListener('click', () => choose('later'))
  const talk = h('input', { type: 'checkbox', role: 'switch', 'aria-label': 'Talk back', checked: talkDefault })
  const remove = removable && h('button', { class: 'secondary small icon-only', type: 'button', 'aria-label': 'Remove this meeting' }, icon('remove'))
  url.addEventListener('input', () => { if (/^https?:\/\/\S+\.\S+\/\S/.test(url.value.trim())) window.Look?.smile() })
  const row = h('fieldset', { class: 'meeting-entry' },
    h('legend', { class: 'visually-hidden' }, `Meeting ${n}`),
    h('div', { class: 'entry-top' },
      h('span', { class: 'entry-link' }, icon('link'), url),
      remove),
    h('div', { class: 'entry-options' },
      h('span', { class: 'entry-when' }, when, at),
      h('div', { class: 'entry-pass' }, icon('lock'), passcode,
      info('Only needed when the meeting has one: Teams shows “Meeting ID” and “Passcode” in the invite; Zoom asks for a passcode when you join. If the link already contains it (Teams links often end in ?p=…), leave this empty. It is kept on the server just long enough to join, never shown again, and never written to the logs.', 'the passcode')),
      h('label', { class: 'check entry-talk' }, talk,
        h('span', {}, 'Talk back', info('On: it answers out loud when someone says its name. Off: notes only. It listens, transcribes and writes the notes without speaking: best for meetings you won’t be in yourself. What each costs is in Settings.', 'talking back in this meeting')))))
  if (remove) remove.addEventListener('click', () => { row.remove(); onRemove?.() })
  return {
    row, url,
    later: () => mode === 'later',
    value() {
      const joinAt = mode === 'later' && at.value ? new Date(at.value).toISOString() : null
      return { url: url.value.trim(), joinAt, talk: talk.checked, passcode: passcode.value.trim() || undefined }
    },
    check() {
      if (!url.value.trim()) return 'Paste the meeting link first.'
      if (mode === 'later') {
        const t = new Date(at.value).getTime()
        if (!at.value || Number.isNaN(t)) return 'Pick when it should join.'
        if (t < Date.now() - 60000) return 'That join time has already passed.'
      }
      return null
    },
  }
}

function avatarPicker(name, changed = () => {}) {
  let selected = 'robot'
  const canvas = h('canvas', { width: 640, height: 360, role: 'img', 'aria-label': 'Selected bot avatar preview' })
  const status = h('span', { class: 'hint', role: 'status' }, 'Robot companion selected')
  const nod = h('button', { type: 'button', class: 'secondary small' }, icon('robot'), 'Preview nod')
  const entrance = h('button', { type: 'button', class: 'secondary small' }, icon('robot'), 'Preview entrance')
  const personality = h('button', { type: 'button', class: 'secondary small' }, icon('robot'), 'Preview personality')
  const choices = [['robot', 'Robot', 'Buddy’s own']]
  const radios = choices.map(([value, label, description]) => {
    const input = h('input', { type: 'radio', name: 'avatarStyle', value, checked: value === selected, 'aria-label': `${label} avatar` })
    input.addEventListener('change', () => { if (input.checked) { selected = value; loadPortrait() } })
    return h('label', { class: 'avatar-choice' }, input,
      h('span', { class: `avatar-thumb avatar-thumb-${value}`, 'aria-hidden': 'true' },
        h('canvas', { width: 240, height: 160, 'data-avatar-style': value })),
      h('span', { class: 'avatar-choice-name' }, label), h('span', { class: 'avatar-choice-detail' }, description))
  })
  let current = {}, expression, draw
  function loadPortrait() {
    current = { style: selected }
    status.textContent = `${choices.find(([value]) => value === selected)[1]} companion selected`
    changed()
  }
  const field = h('fieldset', { class: 'field avatar-picker' },
    h('legend', {}, 'On camera'),
    h('p', { class: 'hint' }, 'This is who everyone will see in the meeting.'),
    choices.length > 1 && h('div', { class: 'avatar-options' }, radios),
    h('div', { class: 'avatar-preview' }, canvas),
    h('div', { class: 'avatar-preview-actions' }, status, entrance, personality, nod),
    h('p', { class: 'hint' }, 'Applies to all meetings sent together. Your voice choice stays in Settings.'))
  Promise.all([import('/avatar/renderer.js'), import('/avatar/expression.js')]).then(async ([renderer, controller]) => {
    draw = renderer.drawAvatar; expression = controller.createExpressionController()
    for (const thumbnail of field.querySelectorAll('[data-avatar-style]')) {
      const source = document.createElement('canvas'); source.width = 960; source.height = 540
      draw(source, 0, '', true, {}, { style: thumbnail.dataset.avatarStyle })
      thumbnail.getContext('2d').drawImage(source, 300, 80, 360, 390, 46, 0, 148, 160)
    }
    const reduced = matchMedia('(prefers-reduced-motion: reduce)')
    const start = performance.now()
    // Preview stays still until requested; the meeting renderer animates continuously.
    let previewUntil = 0, entranceStart = null, personalityStart = null
    personality.onclick = () => { entranceStart = null; personalityStart = performance.now(); previewUntil = personalityStart + 32000 }
    entrance.onclick = () => { personalityStart = null; entranceStart = performance.now(); previewUntil = entranceStart + 4000 }
    nod.onclick = () => { personalityStart = null; entranceStart = null; expression.update({ acknowledge: true }); previewUntil = performance.now() + 1500 }
    let previousName, previousAvatar, wasAnimating = false
    const frame = now => {
      if (!canvas.isConnected) return
      const animating = now < previewUntil && !reduced.matches
      if (animating || wasAnimating || previousName !== name.value || previousAvatar !== current) {
        draw(canvas, animating ? (now - (personalityStart ?? entranceStart ?? start)) / 1000 : 0, name.value || 'Buddy', reduced.matches, expression.pose(), { ...current, entrance: animating && entranceStart !== null })
        previousName = name.value; previousAvatar = current
      }
      wasAnimating = animating
      requestAnimationFrame(frame)
    }
    requestAnimationFrame(frame)
  }).catch(() => { status.textContent = 'Preview unavailable. Reload the page to try again.' })
  return { field, value: () => selected, label: () => choices.find(([value]) => value === selected)[1] }
}

function sendForm() {
  const error = h('div', { class: 'alert bad', role: 'alert' })
  const name = h('input', { id: 'bot-name', type: 'text', name: 'botName', value: 'Buddy', maxlength: 60 })
  const look = h('button', { type: 'button' })
  const sayLook = () => look.replaceChildren(icon('robot'), `${name.value.trim() || 'Buddy'}, as ${avatar.label()}`)
  const avatar = avatarPicker(name, () => sayLook())
  name.addEventListener('input', () => sayLook())
  sayLook()
  const dialog = h('dialog', { class: 'look', 'aria-labelledby': 'look-title' }, h('div', { class: 'look-in' },
    h('div', { class: 'look-top' }, h('h2', { id: 'look-title' }, 'How Buddy shows up'), h('button', { class: 'primary', type: 'button', onclick: () => dialog.close() }, icon('check'), 'Done')),
    h('div', { class: 'field' }, h('label', { for: 'bot-name' }, 'Name people will see'), name, h('div', { class: 'hint' }, 'A simple name helps it notice when someone speaks to it.')),
    avatar.field))
  dialog.addEventListener('click', e => { if (e.target === dialog) dialog.close() })
  // Enter in the name box closes this, rather than sending Buddy.
  dialog.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target === name) { e.preventDefault(); dialog.close() } })
  look.addEventListener('click', () => dialog.showModal())
  const consent = h('input', { type: 'checkbox', name: 'consent', required: true })
  consent.addEventListener('change', () => consent.closest('label')?.classList.remove('needs-attention'))
  const button = h('button', { class: 'hh-send', type: 'submit' }, icon('send'), 'Send Buddy')
  const add = h('button', { type: 'button' }, icon('plus'), 'Add another')
  const list = h('div', { class: 'entries' })
  const entries = []
  let talkDefault = true
  const label = () => {
    const allLater = entries.length && entries.every(e => e.later())
    const verb = allLater ? 'Schedule' : 'Send'
    button.replaceChildren(icon(allLater ? 'scheduled' : 'send'), entries.length > 1 ? `${verb} Buddy to ${entries.length} meetings` : `${verb} Buddy`)
    // One meeting, now: Join now is all it takes.
    button.hidden = entries.length === 1 && !allLater
  }
  const addEntry = (removable) => {
    const entry = meetingEntry({ talkDefault, removable, onRemove: () => { entries.splice(entries.indexOf(entry), 1); label() }, onChange: () => label(), onJoinNow: () => form.requestSubmit() })
    entries.push(entry)
    list.append(entry.row)
    label()
    return entry
  }
  addEntry(false)
  const findCall = h('button', { type: 'button' }, icon('call'), 'Check for calls in progress')
  findCall.addEventListener('click', () => checkForCalls(findCall))
  add.addEventListener('click', () => { if (entries.length < 10) addEntry(true).url.focus() })
  // Talking back is on for new rows when Settings has it on.
  api('/api/app/settings').then(s => {
    talkDefault = s.voice?.talk ?? true
    for (const entry of entries) entry.row.querySelector('.entry-talk input').checked = talkDefault
  }).catch(() => {})

  const form = h('form', { class: 'launch-card', id: 'send-meeting', novalidate: true },
    list,
    h('div', { class: 'visually-hidden', id: 'url-hint' }, 'Google Meet, Microsoft Teams or Zoom: paste the link, or for Teams and Zoom the meeting ID and passcode from the invite.'),
    h('div', { class: 'hh-extras' }, add, canSeeCalls && findCall, look),
    h('label', { class: 'check' }, consent,
      h('span', {}, h('strong', {}, 'Everyone in these meetings knows they will be recorded'))),
    error, button, dialog)

  form.addEventListener('submit', async (e) => {
    e.preventDefault()
    error.replaceChildren()
    for (const entry of entries) {
      const problem = entry.check()
      if (problem) { error.append(problem); entry.url.focus(); return }
    }
    if (!consent.checked) {
      error.append('Tick the box to confirm everyone knows the meeting will be recorded, then press Join now again.')
      consent.closest('label')?.classList.add('needs-attention')
      consent.focus()
      error.scrollIntoView({ block: 'center', behavior: 'smooth' })
      return
    }
    button.disabled = true
    button.replaceChildren('Sending…')
    const sent = [], failed = []
    for (const entry of entries) {
      try {
        const rec = await api('/api/app/meetings', {
          method: 'POST',
          body: JSON.stringify({ ...entry.value(), botName: name.value.trim(), avatar: true, avatarStyle: avatar.value() }),
        })
        sent.push(rec)
      } catch (err) {
        failed.push(`${entry.url.value.trim().slice(0, 60)}: ${err.message}`)
      }
    }
    button.disabled = false
    label()
    if (failed.length) error.append(`${failed.length} couldn’t be sent. `, ...failed.map(f => h('div', {}, f)))
    if (sent.length === 1 && !failed.length) {
      if (sent[0].shared) toast('Buddy is already in that meeting — showing it')
      location.hash = `#/meetings/${sent[0].id}`
      return
    }
    if (sent.length) {
      const later = sent.filter(r => r.status === 'scheduled').length
      toast(`Sent Buddy to ${sent.length} meeting${sent.length > 1 ? 's' : ''}${later ? ` (${later} scheduled)` : ''}`)
      if (!failed.length) route()
    }
  })
  return form
}

let homeFind = ''               // what is being looked for among the meetings
let homeShow = 'all'

function meetingRow(m) {
  const p = PLATFORMS[m.platform] || { name: 'Meeting', icon: 'meetings' }
  const live = ['starting', 'joining', 'recording'].includes(m.status)
  const took = m.recordingSince && m.endedAt ? duration(m.recordingSince, m.endedAt) : m.status === 'recording' ? `${duration(m.recordingSince)} so far` : null
  const at = m.status === 'scheduled' ? `Joins ${when(m.joinAt)}` : new Date(m.createdAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  return h('li', {}, h('a', { class: `mt${live ? ' live' : ''}${['failed', 'cancelled'].includes(m.status) ? ' off' : ''}`, href: `#/meetings/${m.id}` },
    h('span', { class: `mt-sign ${m.platform}`, 'aria-hidden': 'true' }, icon(p.icon)),
    h('span', { class: 'mt-main' },
      h('span', { class: 'mt-title' }, nameOf(m)),
      m.gist && h('span', { class: 'mt-gist' }, m.gist),
      h('span', { class: 'mt-sub' }, [at, took, m.platform === 'here' ? 'From this computer' : m.title ? p.name : null].filter(Boolean).join(' · '))),
    pill(m), icon('next', 'mt-go')))
}

/** Under which heading a meeting goes. */
function meetingDay(m) {
  if (['starting', 'joining', 'recording', 'summarising'].includes(m.status)) return 'On now'
  if (m.status === 'scheduled') return 'Coming up'
  const day = d => new Date(d.getFullYear(), d.getMonth(), d.getDate()), then = new Date(m.createdAt)
  const gap = Math.round((day(new Date()) - day(then)) / 86_400_000)
  return gap <= 0 ? 'Today' : gap === 1 ? 'Yesterday' : gap < 7 ? then.toLocaleDateString([], { weekday: 'long' }) : then.toLocaleDateString([], { month: 'long', year: 'numeric' })
}

const SHOW = {
  all: ['All', () => true], live: ['On now', m => ACTIVE.has(m.status) && m.status !== 'scheduled'], notes: ['With notes', m => m.status === 'done'],
  off: ['Didn’t work', m => ['failed', 'cancelled'].includes(m.status)],
}

/** Every meeting, newest first, by day. */
function meetingsCard(meetings) {
  const body = h('div', { class: 'ms-body' })
  const draw = () => {
    const find = homeFind.trim().toLowerCase()
    const list = meetings.filter(SHOW[homeShow][1]).filter(m => !find || `${nameOf(m)} ${m.gist || ''} ${PLATFORMS[m.platform]?.name || ''}`.toLowerCase().includes(find))
    for (const b of chips.children) b.setAttribute('aria-pressed', String(b.dataset.show === homeShow))
    const days = new Map()
    for (const m of list) { const d = meetingDay(m); days.set(d, [...(days.get(d) || []), m]) }
    const order = d => ({ 'On now': 0, 'Coming up': 1 })[d] ?? 2
    const soonest = ms => [...ms].sort((a, b) => Date.parse(a.joinAt) - Date.parse(b.joinAt))
    body.replaceChildren(...(list.length
      ? [...days].sort((a, b) => order(a[0]) - order(b[0])).map(([d, ms]) => h('section', { class: 'ms-day' }, h('h3', {}, d), h('ul', {}, (d === 'Coming up' ? soonest(ms) : ms).map(meetingRow))))
      : [h('div', { class: 'ag-none' }, icon(meetings.length ? 'searchCall' : 'notes'), h('p', {}, meetings.length ? 'Nothing like that.' : 'Your meetings and notes will collect here.'))]))
  }
  const chips = h('div', { class: 'cal-seg', role: 'group', 'aria-label': 'Show' }, Object.entries(SHOW).map(([id, [label]]) => h('button', { type: 'button', 'data-show': id, onclick: () => { homeShow = id; draw() } }, label)))
  const search = h('input', { type: 'search', id: 'home-search', placeholder: 'Search meetings', 'aria-label': 'Search your meetings', value: homeFind })
  search.addEventListener('input', () => { homeFind = search.value; draw() })
  draw()
  return h('section', { class: 'card ms', 'aria-labelledby': 'mine' },
    h('div', { class: 'ms-top' }, h('h2', { id: 'mine' }, 'Meetings', meetings.length > 0 && h('span', { class: 'day-load' }, meetings.length)),
      meetings.length > 0 && h('div', { class: 'ms-tools' }, h('span', { class: 'search' }, icon('searchCall'), search), chips)), body)
}

async function renderHome(token) {
  let meetings
  try { meetings = await api('/api/app/meetings') } catch { meetings = null }
  if (token !== renderToken) return
  const list = meetings ? meetingsCard(meetings) : h('section', { class: 'card ms' }, h('p', { class: 'alert bad' }, 'Couldn’t load your meetings. Is the server running?'))
  // Keep whatever is being typed if this is only a refresh of the list.
  const old = view.querySelector('.ms')
  if (old) {
    const was = document.activeElement?.id === 'home-search' ? document.activeElement.selectionStart : null
    old.replaceWith(list)
    if (was !== null) { const s = list.querySelector('#home-search'); s?.focus({ preventScroll: true }); s?.setSelectionRange(was, was) }
    view.querySelector('.hs')?.replaceWith(homeTiles(meetings || [], false))
  } else view.replaceChildren(homeHero(sendForm()), homeTiles(meetings || [], true), list)
  if (meetings?.some(m => ACTIVE.has(m.status))) schedule(() => renderHome(token), 5000)
}

/** Three things worth seeing first: what wants you, what's next, and what Buddy has saved you. */
function homeTiles(meetings, first) {
  const tile = (cls, href, sign, big, small, more) => h(href ? 'a' : 'div', { class: `hs-tile ${cls}`, href },
    h('span', { class: 'hs-sign', 'aria-hidden': 'true' }, icon(sign)),
    h('span', { class: 'hs-main' }, h('strong', {}, big), h('span', {}, small)),
    more || (href && icon('next', 'hs-go')))
  if (!meetings.length) return h('div', { class: 'hs' },
    tile('lime', null, 'link', 'Paste a link', 'Teams, Meet or Zoom'), tile('white', null, 'joining', 'Let Buddy in', 'It asks everyone first'), tile('deep', null, 'sparkle', 'Get the notes', 'Decisions, actions, who said what'))
  const link = m => `#/meetings/${m.id}`
  // One with no name is told apart by when it was.
  const called = m => m.title || `${nameOf(m)}, ${sameDate(m.createdAt, Date.now()) ? clock(m.createdAt) : new Date(m.createdAt).toLocaleDateString([], { day: 'numeric', month: 'short' })}`
  const on = meetings.filter(m => ['recording', 'joining', 'starting'].includes(m.status))
  const recording = on.filter(m => m.status === 'recording').length
  const live = on.find(m => m.status === 'recording') || on[0]
  const bars = h('span', { class: 'sound-bars' }, Array.from({ length: 7 }, () => h('i')))
  const several = () => {
    const t = tile('live', '#/', recording ? 'recording' : 'joining', `${on.length} on now`, [recording && `Buddy’s in ${recording}`, on.length > recording && `${recording ? 'w' : 'W'}aiting for ${on.length - recording}`].filter(Boolean).join(', '), bars)
    t.addEventListener('click', e => { e.preventDefault(); view.querySelector('[data-show="live"]').click(); view.querySelector('.ms').scrollIntoView({ behavior: 'smooth' }) })
    return t
  }
  const toShare = meetings.filter(m => m.status === 'done' && m.share === 'waiting'), ready = meetings.filter(m => m.status === 'done')
  const next = meetings.filter(m => m.status === 'scheduled' && Date.parse(m.joinAt) > Date.now()).sort((a, b) => Date.parse(a.joinAt) - Date.parse(b.joinAt))[0]
  const mins = meetings.reduce((n, m) => n + (m.recordingSince && m.endedAt ? Math.max(0, Date.parse(m.endedAt) - Date.parse(m.recordingSince)) : 0), 0) / 60_000
  const say = n => (n < 60 ? `${n} min` : `${Math.floor(n / 60)} h ${n % 60} min`)
  const number = h('span', {}, say(Math.round(mins)))
  if (first && mins >= 2) window.Look?.count(number, Math.round(mins), say)
  return h('div', { class: 'hs' },
    on.length > 1 ? several()
      : live ? tile('live', link(live), live.status, called(live), live.status === 'recording' ? 'Buddy’s in there now' : statusOf(live).label, bars)
      : toShare.length ? tile('lime', link(toShare[0]), 'send', toShare.length === 1 ? called(toShare[0]) : `${toShare.length} to check`, toShare.length === 1 ? 'Check the notes and share' : 'Notes ready to check and share')
        : ready.length ? tile('lime', link(ready[0]), 'sparkle', called(ready[0]), 'Your latest notes') : tile('lime', null, 'sparkle', 'Nothing yet', 'Your notes will be here'),
    next ? tile('white', link(next), 'scheduled', nameOf(next), `Joins ${when(next.joinAt)}`) : tile('white', '#/day', 'calendar', 'Nothing lined up', 'See what’s in your calendar'),
    tile('deep', null, 'clock', number, 'of meetings, written up for you'))
}

function homeHero(form) {
  return h('section', { class: 'hh', 'aria-labelledby': 'welcome-title' },
    h('div', { class: 'hh-main' },
      h('h1', { id: 'welcome-title' }, h('b', {}, 'Be present. '), h('span', {}, 'We’ll take notes.')),
      h('p', { class: 'hh-sub' }, 'Paste a Teams, Meet or Zoom link. Buddy joins, listens and writes it up.'),
      form),
    h('div', { class: 'hh-bot', 'data-buddy': '', 'aria-hidden': 'true' },
      h('div', { class: 'orbit orbit-one' }), h('div', { class: 'orbit orbit-two' }),
      h('div', { class: 'companion-head' }, h('div', { class: 'companion-face' },
        h('span', { class: 'eye eye-left' }), h('span', { class: 'eye eye-right' }), h('span', { class: 'smile' }))),
      h('div', { class: 'scene-caption' }, h('span', { class: 'sound-bars' }, ...Array.from({ length: 9 }, () => h('i'))))))
}

// ---------------------------------------------------------------------------
// One meeting

let selectedTab = 'notes'
let turnSearch = ''             // what is being looked for in the transcript
let meetingShown = null         // the meeting as last drawn, so nothing is redrawn for nothing

/** The panel at the top of a meeting: what it was, how it is going, and what can be done. */
function meetingHead(m) {
  const here = m.platform === 'here', live = ['starting', 'joining', 'recording'].includes(m.status)
  const s = here && m.status === 'recording' ? { ...STATUS.recording, label: 'Taking notes', guide: 'From this computer. What’s said appears below every half a minute or so.' } : statusOf(m)
  const act = (cls, sign, label, work) => { const b = h('button', { class: cls, type: 'button' }, icon(sign), label); b.addEventListener('click', () => work(b)); return b }
  const post = async (what, b, busy) => {
    b.disabled = true
    if (busy) b.replaceChildren(busy)
    try { return await api(`/api/app/meetings/${m.id}/${what}`, { method: 'POST', body: '{}' }) } catch (e) { toast(e.message); b.disabled = false }
  }
  const actions = []
  if (live) {
    const stop = act('mh-stop', 'stop', m.stopRequested ? (here ? 'Stopping…' : 'Leaving…') : here ? 'Stop and write the notes' : 'Stop and leave', async b => {
      if (!here && !await ask({ yes: 'Leave now' }, 'Make Buddy leave the meeting now? It will write notes from what it has recorded so far.')) return
      await post('stop', b, here ? 'Stopping…' : 'Leaving…')
      route()
    })
    if (m.stopRequested) stop.disabled = true
    // "Buddy, give us five minutes" pauses it; so does this.
    if (m.status === 'recording' && !here && !m.stopRequested) actions.push(m.pausedAt
      ? act('mh-main', 'play', 'Carry on', async b => { if (await post('resume', b)) route() })
      : act('mh-quiet', 'pause', 'Pause notes', async b => { if (await post('pause', b)) route() }))
    actions.push(stop)
  }
  if (m.status === 'scheduled') actions.push(act('mh-quiet', 'remove', 'Cancel', async b => {
    if (await ask({ yes: 'Cancel Buddy' }, 'Cancel Buddy for this meeting? It won’t join.')) { await post('stop', b); route() }
  }))
  // The server re-sends it: this page only has the link with its passcode masked.
  if (!here && !m.declined && (m.status === 'failed' || m.status === 'cancelled')) actions.push(act('mh-main', 'retry', 'Try again', async b => {
    const rec = await post('retry', b)
    if (rec) location.hash = `#/meetings/${rec.id}`
  }))
  const toShare = m.summary && m.status === 'done'
  if (toShare) actions.push(act('mh-main', 'send', m.share === 'shared' ? 'Share again' : 'Check and share', () => shareDialog(m)))
  if (m.summary) actions.push(
    act(toShare ? 'mh-quiet' : 'mh-main', 'copy', 'Copy notes', async () => { try { await navigator.clipboard.writeText(m.summary); toast('Notes copied') } catch { toast('Couldn’t copy — select the text instead') } }),
    act('mh-quiet', 'download', 'Download', () => download(`meeting-notes-${m.id}.md`, m.summary)))

  const place = PLATFORMS[m.platform] || { name: 'Meeting', icon: 'meetings' }
  const took = m.recordingSince && (m.status === 'recording' ? `Recording for ${duration(m.recordingSince)}` : m.endedAt ? duration(m.recordingSince, m.endedAt) : null)
  const people = m.attendees || []
  return h('section', { class: `mh ${s.tone}${live ? ' live' : ''}${s === PAUSED ? ' paused' : ''}`, 'aria-live': 'polite' },
    h('div', { class: 'mh-top' },
      h('p', { class: 'mh-status' }, live ? h('span', { class: 'next-dot', 'aria-hidden': 'true' }) : icon(m.status in STATUS ? m.status : 'info'), s.label),
      h('h1', {}, nameOf(m)),
      h('p', { class: 'mh-meta' }, h('span', {}, icon(place.icon), place.name), h('span', {}, icon('calendar'), m.status === 'scheduled' ? `Joins ${when(m.joinAt)}` : when(m.createdAt)), took && h('span', {}, icon('clock'), took)),
      people.length > 0 && h('p', { class: 'mh-people' }, faces({ names: people, people: people.length }, 6), h('span', {}, `${people.slice(0, 3).join(', ')}${people.length > 3 ? ` and ${people.length - 3} more` : ''}`))),
    h('div', { class: 'mh-bot', 'data-buddy': m.status === 'recording' ? 'live' : m.summary ? 'happy' : '', 'aria-hidden': 'true' }),
    actions.length > 0 && h('div', { class: 'mh-acts' }, actions),
    s.step >= 0 && s.step < 4 && !here && h('ol', { class: 'mh-steps', 'aria-label': 'Progress' }, STEPS.map((label, i) =>
      // "Let in" is what it is waiting for, not what has happened.
      h('li', { class: i < s.step ? 'done' : i === s.step ? 'now' : null, 'aria-current': i === s.step ? 'step' : null }, m.status === 'joining' && i === s.step ? 'Waiting to be let in' : label))),
    s.guide && h('p', { class: 'mh-guide' }, s.guide),
    m.status === 'recording' && !here && m.pausedAt && h('p', { class: 'mh-paused' }, icon('pause'),
      h('span', {}, h('strong', {}, `Paused for ${duration(m.pausedAt)}. `),
        `Buddy isn’t taking notes or talking, and won’t come back on its own. Say “${m.botName}, we’re back” or press Carry on.`)),
    m.status === 'recording' && !here && !m.pausedAt && h('p', { class: 'mh-guide' }, icon('tip'), m.talk
      ? `Say “${m.botName}, what did we decide about…?” and it answers out loud. “${m.botName}, give us five minutes” pauses it.`
      : `Anyone can say “${m.botName}, note that…” and it goes in the notes.`))
}

/** Anything about it that went wrong, or is worth knowing. */
function meetingTrouble(m) {
  return [
    m.note && h('p', { class: 'alert warn' }, m.note),
    m.status === 'recording' && m.askedInChat === false && h('p', { class: 'alert warn' }, m.talk ? 'Buddy asked out loud, but couldn’t post in the meeting’s chat. Please check everyone is happy to be recorded.' : 'Buddy couldn’t post in the meeting’s chat, so nobody has been asked yet. Please ask everyone whether they’re happy to be recorded.'),
    m.status === 'failed' && h('div', { class: 'alert bad' }, m.error || 'Buddy stopped without saying why.',
      // Let down at the door: that already says why.
      !m.notLetIn && m.platform !== 'here' && h('ul', {},
        h('li', {}, 'Did anyone let it in from the lobby? It waits about 5 minutes.'),
        h('li', {}, 'Does the meeting allow guests, or need a passcode?'),
        h('li', {}, 'Was the link for a meeting that had ended, or not started?'))),
  ].filter(Boolean)
}

const KIND_LABEL = { action: 'Action', decision: 'Decision', note: 'Note' }

/** What people asked Buddy to record by name, as it happened. */
function requestedList(m) {
  if (!m.requested?.length) return null
  return h('section', { class: 'nt requested', 'aria-labelledby': 'requested-h' },
    h('h2', { id: 'requested-h' }, h('span', { class: 'nt-sign' }, icon('note')), 'Asked to note during the meeting'),
    h('ul', { class: 'req-list' }, m.requested.map(r => h('li', {},
      h('span', { class: `kind ${r.kind}` }, icon({ action: 'action', decision: 'decision' }[r.kind] || 'note'), KIND_LABEL[r.kind] || 'Note'),
      h('span', { class: 'req-main' },
        h('span', { class: 'req-text' }, r.text),
        (r.owner || r.due) && h('span', { class: 'req-meta' },
          [r.owner && `Owner: ${r.owner}`, r.due && `Due: ${r.due}`].filter(Boolean).join(' · ')),
        r.quote && h('span', { class: 'req-quote' }, `“${r.quote}”`))))))
}

/** A line of the notes, with its bold and italics. */
function noteLine(text) {
  const p = markdown(text).firstElementChild
  return p?.tagName === 'P' ? [...p.childNodes] : [text]
}

/** The notes' markdown, section by section: [{ title, items, rows, body }]. */
function noteSections(text) {
  const out = []
  let now = null
  const open = title => out.push(now = { title, items: [], rows: [], body: [] })
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim(), head = /^#{1,6}\s+(.*)$/.exec(line)
    if (head) { open(head[1].replace(/\*/g, '').trim()); continue }
    if (!now) { if (!line) continue; open('') }
    now.body.push(raw)
    const item = /^(?:[-*•]|\d+[.)])\s+(.*)$/.exec(line)
    if (/^\|.*\|$/.test(line)) { if (!/^[\s|:-]+$/.test(line)) now.rows.push(line.slice(1, -1).split('|').map(c => c.trim())) }
    else if (item) now.items.push(item[1])
    else if (line && now.items.length && /^\s/.test(raw)) now.items[now.items.length - 1] += ` ${line}`
  }
  return out.filter(s => s.body.some(l => l.trim()))
}

/** An action, as { owner, what, due }: from "**Sam**: do it — due Friday". */
function actionOf(text) {
  const m = /^\*\*(.+?)\*\*\s*:?\s*(.*)$/.exec(text)
  let owner = m ? m[1].replace(/:$/, '') : null, what = m ? m[2] : text
  const due = /\s+[—–-]\s+(?:due:?\s+)?([^—–]*(?:date given|today|tomorrow|week|month|day|\d)[^—–]*)$/i.exec(what)
  if (due) what = what.slice(0, due.index)
  if (owner && /not stated|unassigned|unknown/i.test(owner)) owner = null
  return { owner, what: what.trim(), due: due && !/no date/i.test(due[1]) ? due[1].replace(/\.$/, '').trim() : null }
}

/** The actions in a section, from its bullets or its table. */
function actionsIn(s) {
  if (s.items.length) return s.items.map(actionOf)
  const [head = [], ...rows] = s.rows, col = re => head.findIndex(c => re.test(c))
  const what = Math.max(0, col(/action|task|what/i)), owner = col(/owner|who/i), due = col(/due|when|date/i)
  return rows.map(r => ({ what: r[what] || '', owner: r[owner] || null, due: r[due] || null })).filter(a => a.what)
}

/** Things to do, to tick off. The ticks are kept on this computer. */
function actionList(m, acts, count) {
  const key = `done:${m.id}`
  const done = new Set((() => { try { return JSON.parse(localStorage.getItem(key) || '[]') } catch { return [] } })())
  const tally = () => { const n = acts.filter(a => done.has(a.what)).length; count.textContent = n ? `${n} of ${acts.length} done` : `${acts.length}` }
  tally()
  return h('ul', { class: 'nt-acts' }, acts.map(a => {
    const tick = h('input', { type: 'checkbox', checked: done.has(a.what), 'aria-label': `Done: ${a.what}` })
    const li = h('li', { class: done.has(a.what) ? 'ticked' : null },
      h('label', {}, tick, h('span', { class: 'nt-what' }, noteLine(a.what))),
      (a.owner || a.due) && h('span', { class: 'nt-who' }, a.owner && h('span', { class: 'nt-owner' }, faces({ names: [a.owner] }), a.owner), a.due && h('span', { class: 'nt-due' }, icon('calendar'), a.due)))
    tick.addEventListener('change', () => {
      done[tick.checked ? 'add' : 'delete'](a.what)
      li.classList.toggle('ticked', tick.checked)
      tally()
      if (tick.checked) window.Look?.burst(tick, acts.every(a => done.has(a.what)) ? 60 : 14)
      try { localStorage.setItem(key, JSON.stringify([...done])) } catch { /* private window */ }
    })
    return li
  }))
}

function notesPanel(m) {
  const requested = requestedList(m)
  const reminder = window.desktopCompanion && (m.summary || ACTIVE.has(m.status)) && noteReminder(m)
  if (!m.summary) {
    const none = (sign, title, why) => h('div', { class: 'nt nt-none' }, icon(sign), h('h3', {}, title), h('p', {}, why))
    const writing = m.status === 'summarising'
    return h('div', { class: 'nts' }, requested,
      ACTIVE.has(m.status) ? none(writing ? 'sparkle' : 'notes', writing ? 'Writing your notes' : 'Your notes will be here', writing ? 'This takes a minute or two.' : 'They’re written when the meeting ends.')
        : m.summaryError ? notesFailed(m)
          : !m.transcript ? none('notes', 'No notes for this one', 'Nothing was transcribed.')
            : none('notes', 'Notes are switched off', 'The full transcript is available.'), reminder)
  }
  const card = (cls, sign, title, ...inside) => h('section', { class: `nt ${cls}` }, h('h2', {}, h('span', { class: 'nt-sign' }, icon(sign)), title), ...inside)
  const list = s => (s.items.length ? h('ul', { class: 'nt-list' }, s.items.map(t => h('li', {}, noteLine(t)))) : markdown(s.body.join('\n')))
  const main = [], side = []
  for (const s of noteSections(m.summary)) {
    if (/^summary/i.test(s.title) || !s.title) main.push(card('nt-sum', 'sparkle', s.title || 'Notes', markdown(s.body.join('\n'))))
    else if (/^(attendees|participants)/i.test(s.title)) continue           // they are at the top
    else if (/^action/i.test(s.title)) {
      const acts = actionsIn(s)
      if (!acts.length) { side.push(card('nt-act', 'action', s.title, markdown(s.body.join('\n')))); continue }
      const count = h('span', { class: 'nt-count' }), c = card('nt-act', 'action', s.title, actionList(m, acts, count))
      c.querySelector('h2').append(count)
      side.push(c)
    } else if (/^decision/i.test(s.title)) side.push(card('nt-dec', 'decision', s.title, list(s)))
    else if (/question/i.test(s.title)) side.push(card('nt-q', 'help', s.title, list(s)))
    else if (/^topic/i.test(s.title) && s.items.length) {
      main.push(card('nt-top', 'conversation', s.title, h('div', { class: 'nt-topics' }, s.items.map(t => {
        const b = /^\*\*(.+?)\*\*\s*:?\s*(.*)$/.exec(t)
        return h('div', {}, b && h('h3', {}, b[1].replace(/:$/, '')), h('p', {}, noteLine(b ? b[2] : t)))
      }))))
    } else main.push(card('nt-more', /shown/i.test(s.title) ? 'screen' : 'notes', s.title, list(s)))
  }
  // Whether the notes reached the meeting's chat, and if not, why.
  const posted = m.notesPosted === true
    ? h('p', { class: 'hint' }, icon('chats'), m.notesPostedBy === 'graph' ? ' Posted in the meeting chat after the meeting.' : ' Posted in the meeting chat.')
    : m.notesPostError ? h('p', { class: 'hint' }, icon('chats'), ` Not posted in the meeting chat: ${m.notesPostError}. Copy them from here to share.`) : null
  for (const w of m.work || []) {
    const copy = h('button', { class: 'secondary small', type: 'button', onclick: async () => { try { await navigator.clipboard.writeText(w.text); toast('Copied') } catch { toast('Couldn’t copy — select the text instead') } } }, icon('copy'), 'Copy')
    main.push(card('nt-work', 'note', 'Work you asked for', h('p', { class: 'hint' }, `“${w.asked}”. Only you have this.`), markdown(w.text), h('div', { class: 'row' }, copy)))
  }
  if (reminder) (side.length ? side : main).push(reminder)
  // Neither column much longer than the other.
  while (main.length && side.length > main.length + 1) main.push(side.pop())
  return h('div', { class: 'nts' }, posted, shareBar(m),
    h('div', { class: `nt-grid${side.length && main.length ? '' : ' one'}` }, main.length > 0 && h('div', {}, main), side.length > 0 && h('div', {}, side)))
}

/** Where sharing the notes has got to. */
function shareBar(m) {
  if (m.status !== 'done' || !m.share) return null
  const button = (cls, sign, label, work) => h('button', { class: cls, type: 'button', onclick: work }, icon(sign), label)
  if (m.share === 'waiting') return h('section', { class: 'sb', 'aria-label': 'Sharing' }, h('span', { class: 'sb-sign' }, icon('lock')),
    h('div', {}, h('strong', {}, 'Only you have these'), h('p', {}, 'See what everyone would get, change anything, and share it when you’re happy.')),
    h('div', { class: 'sb-acts' }, button('call-yes', 'send', 'Check and share', () => shareDialog(m)), button('call-no', 'remove', 'Keep to myself', () => shareAnswer(m, { how: 'none' }))))
  const how = { chat: 'in the meeting’s chat', copied: 'by copying them', email: 'by email' }[m.sharedHow] || ''
  return h('p', { class: 'sb-done' }, icon(m.share === 'shared' ? 'done' : 'lock'), m.share === 'shared' ? `You shared these ${how}, ${when(m.sharedAt).replace('Today, ', 'today at ')}.` : 'You’re keeping these to yourself.')
}

async function shareAnswer(m, body) {
  const r = await api(`/api/app/meetings/${m.id}/share`, { method: 'POST', body: JSON.stringify(body) }).catch(e => { toast(e.message); return null })
  if (r) { meetingShown = null; route() }
  return r
}

/** What everyone would get, to look over, change, and say yes or no to. */
async function shareDialog(m) {
  let p
  try { p = await api(`/api/app/meetings/${m.id}/share`) } catch (e) { toast(e.message); return }
  const box = h('textarea', { class: 'sh-text', id: 'sh-text', 'aria-label': 'What will be shared', spellcheck: 'true' })
  const block = part => part.text
  box.value = p.draft || [p.heading, ...p.parts.filter(x => x.on).map(block)].join('\n\n')
  const note = h('span', { class: 'sh-note', role: 'status' })
  // Kept as it is changed, so closing this loses nothing.
  let timer = null
  const changed = () => {
    for (const c of chips.children) c.setAttribute('aria-pressed', String(box.value.includes(p.parts[c.dataset.n].text)))
    note.textContent = 'Saving…'
    clearTimeout(timer)
    timer = setTimeout(async () => { try { await api(`/api/app/meetings/${m.id}/share`, { method: 'PUT', body: JSON.stringify({ text: box.value }) }); note.textContent = 'Saved. Nothing’s been shared.' } catch (e) { note.textContent = e.message } }, 700)
  }
  box.addEventListener('input', changed)
  const chips = h('div', { class: 'sh-chips', role: 'group', 'aria-label': 'Parts to include' }, p.parts.map((part, n) => h('button', { type: 'button', 'data-n': n, 'aria-pressed': String(box.value.includes(part.text)), onclick: () => {
    if (box.value.includes(part.text)) box.value = box.value.replace(part.text, '').replace(/\n{3,}/g, '\n\n').trim()
    else if (box.value.includes(part.text.split('\n')[0])) { toast('You’ve changed that part, so edit it in the box.'); box.focus(); return }
    else {
      // Back where it belongs: after the last part before it that is still there.
      const before = p.parts.slice(0, n).reverse().find(x => box.value.includes(x.text))
      box.value = before ? box.value.replace(before.text, () => `${before.text}\n\n${part.text}`) : `${box.value.trim()}\n\n${part.text}`
    }
    changed()
  } }, icon('check'), part.title)))
  const done = () => { clearTimeout(timer); dialog.close() }
  const copy = async () => { try { await navigator.clipboard.writeText(box.value); return true } catch { box.select(); toast('Couldn’t copy. Press Ctrl+C.'); return false } }
  const empty = () => { if (box.value.trim()) return false; toast('There’s nothing in it to share.'); box.focus(); return true }
  const share = h('button', { class: 'primary', type: 'button' }, icon('send'), p.canPost ? 'Share in the meeting’s chat' : p.chatUrl ? 'Copy, and open the chat' : 'Copy to share')
  share.addEventListener('click', async () => {
    if (empty()) return
    share.disabled = true
    clearTimeout(timer)
    if (p.canPost) { if (await shareAnswer(m, { how: 'chat', text: box.value })) { toast('Shared in the meeting’s chat.'); done(); return } }
    else if (await copy() && await shareAnswer(m, { how: 'copied', text: box.value })) { if (p.chatUrl) window.open(p.chatUrl, '_blank', 'noopener'); toast(p.chatUrl ? 'Copied. Paste it in the chat.' : 'Copied. Paste it wherever you like.'); done(); return }
    share.disabled = false
  })
  const email = h('button', { class: 'secondary', type: 'button' }, icon('email'), 'Email it')
  email.addEventListener('click', async () => {
    if (empty()) return
    const [first, ...rest] = box.value.split('\n'), long = box.value.length > 1500
    if (long && !await copy()) return
    if (!await shareAnswer(m, { how: 'email', text: box.value })) return
    done()
    // A long one does not fit in the link that starts an email.
    toast(long ? 'Copied. Paste it into the email.' : 'Opening your email…')
    location.href = `mailto:?subject=${encodeURIComponent(first.slice(0, 120))}&body=${encodeURIComponent(long ? '' : rest.join('\r\n').trim())}`
  })
  const reset = h('button', { class: 'sh-reset', type: 'button' }, icon('retry'), 'Start again')
  reset.addEventListener('click', async () => { if (!await ask({ yes: 'Start again' }, 'Put it back to Buddy’s notes? Your changes here are lost.')) return; box.value = [p.heading, ...p.parts.filter(x => x.on).map(block)].join('\n\n'); changed() })
  const dialog = h('dialog', { class: 'look sh', 'aria-labelledby': 'sh-title' }, h('div', { class: 'look-in' },
    h('div', { class: 'look-top' }, h('div', {}, h('h2', { id: 'sh-title' }, 'Check before you share'), h('p', {}, 'This is exactly what people will see. Change anything you like.')),
      h('button', { class: 'cal-close', type: 'button', 'aria-label': 'Close', onclick: () => dialog.close() }, icon('remove'))),
    chips, box,
    h('div', { class: 'sh-under' }, note, reset),
    h('div', { class: 'sh-acts' }, share, email, h('button', { class: 'secondary', type: 'button', onclick: async () => { if (await shareAnswer(m, { how: 'none' })) done() } }, icon('lock'), 'Keep to myself')),
    !p.canPost && h('p', { class: 'hint' }, p.chatUrl ? 'Buddy has left, so it can’t post in the chat itself. You paste it, so it comes from you.' : 'Buddy copies it for you to paste in the chat, so it comes from you.')))
  dialog.addEventListener('click', e => { if (e.target === dialog) dialog.close() })
  dialog.addEventListener('close', () => dialog.remove())
  document.body.append(dialog)
  dialog.showModal()
  box.scrollTop = 0
  box.setSelectionRange(0, 0)
  box.focus({ preventScroll: true })
}

function noteReminder(m) {
  const next = new Date(Date.now() + 60 * 60_000)
  next.setMinutes(Math.ceil(next.getMinutes() / 15) * 15, 0, 0)
  const time = whenPicker({ value: localInputValue(next), label: 'Remind me on' })
  const message = h('input', { type: 'text', maxlength: '240', placeholder: 'What would you like to remember?', 'aria-label': 'Reminder message' })
  const save = h('button', { type: 'submit', class: 'secondary small' }, icon('remind'), 'Remind me')
  const feedback = h('p', { class: 'hint', role: 'status' }, 'Your desktop robot will bring these notes back at the time you choose.')
  const form = h('form', { class: 'nt nt-nudge' }, h('h2', {}, h('span', { class: 'nt-sign' }, icon('remind')), 'A nudge for later'),
    message, h('div', { class: 'row' }, time, save), feedback)
  form.addEventListener('submit', async event => {
    event.preventDefault()
    const at = new Date(time.value)
    if (!Number.isFinite(at.getTime()) || at.getTime() <= Date.now()) { feedback.textContent = 'Choose a time in the future.'; return }
    save.disabled = true
    try {
      const result = await window.desktopCompanion.remind({ id: m.id, at: at.toISOString(), text: message.value })
      feedback.textContent = `Reminder saved for ${at.toLocaleString()}.${result.paused ? ' Robot reminders are paused; resume them from the tray menu.' : ''}`
    } catch (error) { feedback.textContent = error.message || 'Could not save this reminder. Please try again.' }
    finally { save.disabled = false }
  })
  return form
}

const HOW_NAMED = {
  'meeting-ui': 'Name matched from the meeting', 'voice-match': 'Name inferred from this voice in the same audio clip', overlap: 'More than one person talking',
  'speaker-change': 'Speaker changed during this passage', 'conflicting-evidence': 'Conflicting speaker information', unknown: 'Speaker could not be identified',
  'only-person': 'The only other person in the meeting', notetaker: 'Buddy’s reply',
}

/** What was said, as a conversation. */
function transcriptPanel(m) {
  if (!m.transcript) {
    const why = !ACTIVE.has(m.status) ? 'There is no transcript for this meeting.' : m.platform === 'here' ? 'What’s said appears here every half a minute or so.' : 'It starts about half a minute after Buddy is let in.'
    return h('div', { class: 'nt nt-none' }, icon('transcript'), h('h3', {}, ACTIVE.has(m.status) ? 'Nothing yet' : 'No transcript'), h('p', {}, why))
  }
  const button = (label, work) => { const b = h('button', { class: 'secondary small', type: 'button' }, icon('download'), label); b.addEventListener('click', work); return b }
  const saves = [button('Transcript', () => download(`meeting-transcript-${m.id}.txt`, m.transcript))]
  if (!m.transcriptTurns?.length) return h('div', { class: 'nt' }, h('div', { class: 'tr-bar' }, saves), h('pre', { class: 'transcript', tabindex: '0' }, m.transcript))
  saves.push(button('Speaker data', () => download(`meeting-speakers-${m.id}.json`, JSON.stringify(m.transcriptTurns, null, 2))))

  // One thing after another from the same person is one turn.
  const groups = []
  for (const t of m.transcriptTurns) {
    const who = t.speaker || null, bot = t.attribution === 'notetaker', last = groups.at(-1)
    if (last && who && last.who === who && last.bot === bot && !(t.startMs - last.endMs > 60_000)) { last.said.push(t); last.endMs = t.endMs }
    else groups.push({ who, bot, how: t.attribution, startMs: t.startMs, endMs: t.endMs, said: [t] })
  }
  const clockAt = ms => {
    if (!Number.isFinite(ms)) return ''
    const s = Math.floor(ms / 1000), two = n => String(n).padStart(2, '0'), hrs = Math.floor(s / 3600), mins = Math.floor(s / 60) % 60
    return hrs ? `${hrs}:${two(mins)}:${two(s % 60)}` : `${mins}:${two(s % 60)}`
  }
  const marked = (text, find) => {
    if (!find) return [text]
    const out = [], low = text.toLowerCase()
    for (let at = 0; ;) {
      const i = low.indexOf(find, at)
      if (i < 0) { out.push(text.slice(at)); return out }
      out.push(text.slice(at, i), h('mark', {}, text.slice(i, i + find.length)))
      at = i + find.length
    }
  }
  const face = g => h('span', { class: 'face', 'aria-hidden': 'true' }, g.bot ? icon('robot') : g.who ? g.who.replace(/@.*/, '').split(/\s+/).slice(0, 2).map(w => [...w][0]?.toUpperCase() || '').join('') : '?')
  const turns = h('ol', { class: 'transcript tr-turns', tabindex: '0', 'aria-label': 'Transcript by speaker' })
  const found = h('span', { class: 'hint', role: 'status' })
  const draw = () => {
    const find = turnSearch.trim().toLowerCase()
    const show = find ? groups.filter(g => g.said.some(t => t.text.toLowerCase().includes(find)) || g.who?.toLowerCase().includes(find)) : groups
    found.textContent = find ? `${show.length} found` : ''
    turns.replaceChildren(...show.map(g => h('li', { class: `tr-turn hue-${hueOf(g.who || '?')}${g.bot ? ' bot' : g.who === 'You' ? ' mine' : ''}${g.who ? '' : ' unsure'}` }, face(g),
      h('div', { class: 'tr-main' },
        h('div', { class: 'tr-who', title: HOW_NAMED[g.how] || HOW_NAMED.unknown }, h('strong', {}, g.who || (g.how === 'overlap' ? 'Several people' : 'Someone')), h('span', { class: 'tr-at' }, clockAt(g.startMs))),
        h('div', { class: 'tr-said' }, g.said.map(t => h('p', {}, marked(t.text, find))))))))
  }
  const search = h('input', { type: 'search', id: 'turn-search', placeholder: 'Search what was said', 'aria-label': 'Search the transcript', value: turnSearch })
  search.addEventListener('input', () => { turnSearch = search.value; draw() })
  draw()
  return h('div', { class: 'nt tr' },
    h('div', { class: 'tr-bar' }, h('span', { class: 'search' }, icon('searchCall'), search), found, h('span', { class: 'tr-saves' }, saves)), turns,
    h('p', { class: 'hint' }, 'Names are worked out from the meeting and people’s voices. Point at one to see how; anything unsure is left unnamed.'),
    h('details', { class: 'transcript-raw' }, h('summary', {}, 'Full text, including bot replies'), h('pre', { class: 'log' }, m.transcript)))
}

/** Who was there, and how much of the talking each did. */
function peoplePanel(m) {
  const spoke = new Map()
  for (const t of m.transcriptTurns || []) {
    if (t.speaker && t.attribution !== 'notetaker' && Number.isFinite(t.endMs - t.startMs)) spoke.set(t.speaker, (spoke.get(t.speaker) || 0) + Math.max(0, t.endMs - t.startMs))
  }
  const names = [...new Set([...spoke.keys(), ...(m.attendees || [])])].sort((a, b) => (spoke.get(b) || 0) - (spoke.get(a) || 0))
  if (!names.length) return h('div', { class: 'nt nt-none' }, icon('people'), h('h3', {}, 'Nobody seen yet'), h('p', {}, 'People show up here once Buddy is in the meeting.'))
  const all = [...spoke.values()].reduce((a, b) => a + b, 0), most = Math.max(1, ...spoke.values())
  return h('div', { class: 'nt' }, h('h2', {}, h('span', { class: 'nt-sign' }, icon('people')), all ? 'Who talked' : 'Who was there', h('span', { class: 'nt-count' }, names.length)),
    h('ul', { class: 'pp' }, names.map(n => {
      const ms = spoke.get(n) || 0, bar = h('i', {})
      bar.style.width = `${(100 * ms) / most}%`
      return h('li', { title: ms ? `${n}: about ${Math.max(1, Math.round(ms / 60_000))} min` : n }, faces({ names: [n] }), h('span', { class: 'pp-name' }, n),
        all > 0 && h('span', { class: 'pp-bar', 'aria-hidden': 'true' }, bar), all > 0 && h('span', { class: 'pp-share' }, ms ? `${Math.max(1, Math.round((100 * ms) / all))}%` : '—'))
    })))
}

/** What people said to the bot and what it said back. */
function conversationPanel(m) {
  if (!m.conversation?.length) {
    return h('div', { class: 'nt nt-none' }, icon('conversation'), h('h3', {}, ACTIVE.has(m.status) ? 'Nothing yet' : 'Nobody spoke to Buddy'),
      h('p', {}, ACTIVE.has(m.status) ? `Say “${m.botName}, …” in the meeting and it will answer out loud.` : 'Not in this meeting, anyway.'))
  }
  const turn = (cls, sign, who, at, text) => h('li', { class: `tr-turn ${cls}` }, h('span', { class: 'face' }, icon(sign)),
    h('div', { class: 'tr-main' }, h('div', { class: 'tr-who' }, h('strong', {}, who), h('span', { class: 'tr-at' }, at)), h('div', { class: 'tr-said' }, h('p', {}, text))))
  return h('div', { class: 'nt' }, h('ol', { class: 'transcript tr-turns' }, m.conversation.flatMap(c => [
    turn('mine', 'people', 'Heard', when(c.at), c.heard),
    c.reply && turn('bot', 'robot', m.botName, c.voice ? `voice: ${c.voice.replace(':', ' · ')}` : '', c.reply),
    c.error && h('li', { class: 'option-warn' }, c.error),
  ])))
}

const chatCount = m => (m.meetingChat?.length || 0) + (m.chat?.messages?.length || 0)
const clock = iso => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })

/** What was shown on screen: each picture Buddy took, and what it showed. */
function screenPanel(m) {
  return h('div', { class: 'nt screen-panel' },
    h('p', { class: 'muted' }, 'Pictures of what was shared on screen, taken each time it changed, and what they showed. The notes use them too.'),
    h('ol', { class: 'screen-list' }, m.screens.map(s => h('li', {},
      h('a', { href: `/api/app/meetings/${m.id}/screens/${s.file}`, target: '_blank', rel: 'noopener', class: 'screen-shot', 'aria-label': `Open the picture from ${clock(s.at)}` },
        h('img', { src: `/api/app/meetings/${m.id}/screens/${s.file}`, alt: '', loading: 'lazy' })),
      h('div', { class: 'screen-text' }, h('div', { class: 'muted' }, clock(s.at)), h('p', {}, s.text))))))
}

/** Messages Buddy read in the meeting's own chat. */
function meetingChatList(m) {
  if (!m.meetingChat?.length) return null
  return h('section', { class: 'meeting-chat' },
    h('h3', {}, 'Written in the meeting chat'),
    h('ol', { class: 'chat-list' }, m.meetingChat.map(c => h('li', {},
      h('div', { class: 'chat-meta' }, h('strong', {}, c.from || 'Someone'), h('span', { class: 'muted' }, c.time || clock(c.at))),
      h('div', { class: 'chat-text' }, c.text)))))
}

/** The meeting's chat: what Buddy read in it, and importing a Teams chat (as the signed-in user). */
function chatPanel(m) {
  const box = h('div', { class: 'nt chat-panel' }, meetingChatList(m))
  const error = h('div', { class: 'alert bad', role: 'alert' })

  if (m.chat) {
    const rewrite = h('button', { class: 'primary small', type: 'button' }, icon('notes'), 'Rewrite notes with the chat')
    rewrite.disabled = ACTIVE.has(m.status)
    rewrite.title = rewrite.disabled ? 'The notes are written when the meeting ends' : ''
    rewrite.addEventListener('click', async () => {
      rewrite.disabled = true
      try { await api(`/api/app/meetings/${m.id}/notes`, { method: 'POST' }); toast('Rewriting the notes'); selectedTab = 'notes'; route() }
      catch (e) { error.replaceChildren(e.message); rewrite.disabled = false }
    })
    const remove = h('button', { class: 'secondary small', type: 'button' }, icon('trash'), 'Remove')
    remove.addEventListener('click', async () => {
      if (!await ask({ yes: 'Remove', danger: true }, 'Remove the imported chat from this meeting? The notes keep what they already say.')) return
      try { await api(`/api/app/meetings/${m.id}/chat`, { method: 'DELETE' }); route() } catch (e) { error.replaceChildren(e.message) }
    })
    box.append(
      h('p', { class: 'muted' }, `${m.chat.topic ? `“${m.chat.topic}” · ` : ''}${m.chat.messages.length} messages ${m.chat.range === 'all' ? 'from the whole chat' : 'from around the meeting'}, imported ${when(m.chat.importedAt)}${m.chat.importedBy ? ` by ${m.chat.importedBy}` : ''}.`),
      error,
      h('div', { class: 'row' }, rewrite, remove),
      m.chat.messages.length
        ? h('ol', { class: 'chat-list' }, m.chat.messages.map(c => h('li', {},
            h('div', { class: 'chat-meta' }, h('strong', {}, c.from), h('span', { class: 'muted' }, new Date(c.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }))),
            h('div', { class: 'chat-text' }, c.text))))
        : h('p', { class: 'empty' }, 'No messages in that window.'))
    return box
  }

  const link = h('input', { type: 'url', id: 'chat-link', autocomplete: 'off', placeholder: 'https://teams.microsoft.com/l/chat/19:…', 'aria-describedby': 'chat-hint' })
  const range = h('select', { id: 'chat-range', 'aria-label': 'Which messages' },
    h('option', { value: 'meeting' }, 'During this meeting (±15 min)'),
    h('option', { value: 'all' }, 'The whole chat'))
  const go = h('button', { class: 'primary small', type: 'button' }, icon('chats'), 'Import chat')
  go.addEventListener('click', async () => {
    error.replaceChildren()
    if (!link.value.trim()) { error.append('Paste the chat’s link first.'); link.focus(); return }
    go.disabled = true
    go.replaceChildren('Importing…')
    try {
      const chat = await api(`/api/app/meetings/${m.id}/chat`, { method: 'POST', body: JSON.stringify({ link: link.value.trim(), range: range.value }) })
      toast(`Imported ${chat.messages.length} messages`)
      route()
    } catch (e) {
      error.append(e.message)
      if (e.consent) error.append(' ', allowChatLink(m))
      go.disabled = false
      go.replaceChildren(icon('chats'), 'Import chat')
    }
  })

  box.append(h('p', {}, 'Bring in the meeting’s Teams chat, so the notes include what was written as well as what was said.'))
  if (!authState?.configured) {
    box.append(h('p', { class: 'alert warn' }, 'Importing chats needs Microsoft sign-in, which isn’t set up here yet: an admin registers the app (see GUIDE.md in Buddy’s repository), then adds its ID to server/.env.'))
  } else if (!authState.user?.chat) {
    box.append(h('p', {}, allowChatLink(m), ' The first time, Microsoft asks you to allow Buddy to read chats you’re a member of.'))
  } else {
    box.append(
      h('div', { class: 'field' },
        h('label', { for: 'chat-link' }, 'Chat link'),
        link,
        h('div', { class: 'hint', id: 'chat-hint' }, 'In Teams, open the chat, then use its “Copy link” option. A meeting’s own join link works too if it starts with /l/meetup-join/. You’ll only get chats you’re a member of.')),
      h('div', { class: 'row' }, range, go),
      error)
  }
  return box
}

/** Off to Microsoft to allow reading Teams chats, and back to this meeting. */
function allowChatLink(m) {
  return h('a', { class: 'btn primary small', href: `/api/auth/login?scope=chat&returnTo=${encodeURIComponent(`/#/meetings/${m.id}`)}` },
    icon('microsoft'), 'Allow access to your Teams chats')
}

function contentCard(m) {
  const tabs = [
    ['notes', 'Notes', notesPanel, 'notes'],
    ['transcript', 'Transcript', transcriptPanel, 'transcript'],
    ['people', 'People', peoplePanel, 'people', m.attendees?.length],
    ...(m.talk || m.conversation?.length ? [['conversation', 'With Buddy', conversationPanel, 'conversation', m.conversation?.length]] : []),
    ...(m.platform === 'here' ? [] : [['chats', 'Chat', chatPanel, 'chats', chatCount(m)]]),
    ...(m.screens?.length ? [['screen', 'Screen', screenPanel, 'screen', m.screens.length]] : []),
  ]
  if (!tabs.some(t => t[0] === selectedTab)) selectedTab = 'notes'
  const panel = h('div', { class: 'meet-panel', role: 'tabpanel', id: 'panel', tabindex: '0' })
  const bar = h('div', { class: 'meet-tabs', role: 'tablist', 'aria-label': 'Meeting content' })

  const select = (key, focus) => {
    selectedTab = key
    for (const btn of bar.children) {
      const on = btn.dataset.key === key
      btn.setAttribute('aria-selected', String(on))
      btn.tabIndex = on ? 0 : -1
      if (on && focus) btn.focus()
    }
    const [, , render] = tabs.find(t => t[0] === key)
    panel.replaceChildren(render(m))
    panel.setAttribute('aria-labelledby', `tab-${key}`)
  }

  for (const [key, label, , sign, count] of tabs) {
    const btn = h('button', { role: 'tab', type: 'button', id: `tab-${key}`, 'aria-controls': 'panel' }, icon(sign), label, count > 0 && h('em', {}, count))
    btn.dataset.key = key
    btn.addEventListener('click', () => select(key))
    btn.addEventListener('keydown', (e) => {
      const i = tabs.findIndex(t => t[0] === key)
      if (e.key === 'ArrowRight') select(tabs[(i + 1) % tabs.length][0], true)
      if (e.key === 'ArrowLeft') select(tabs[(i + tabs.length - 1) % tabs.length][0], true)
    })
    bar.append(btn)
  }
  select(selectedTab)
  return h('div', {}, bar, panel)
}

function detailsCard(m) {
  const log = h('pre', { class: 'log' }, 'Loading…')
  const details = h('details', {},
    h('summary', {}, icon('robot'), 'Technical details'),
    h('dl', { class: 'meta' },
      h('dt', {}, 'Meeting link'), h('dd', {}, m.url),
      h('dt', {}, 'Passcode'), h('dd', {}, m.hasPasscode ? 'given (hidden)' : 'none'),
      h('dt', {}, 'Reference'), h('dd', {}, m.id),
      h('dt', {}, 'Joined as'), h('dd', {}, m.botName),
      h('dt', {}, 'Avatar'), h('dd', {}, m.avatar === false ? 'Camera off' : 'Robot'),
      h('dt', {}, 'Audio received'), h('dd', {}, `${m.segments || 0} segments`),
      m.summaryProvider && [h('dt', {}, 'Notes written by'), h('dd', {}, m.summaryProvider)],
      m.summaryError && [h('dt', {}, 'Summary error'), h('dd', {}, m.summaryError)]),
    h('p', { class: 'muted' }, 'What Buddy reported while it worked — useful if someone is helping you work out a problem:'),
    log)
  details.addEventListener('toggle', async () => {
    if (!details.open) return
    try { log.textContent = await api(`/api/app/meetings/${m.id}/log`) }
    catch (e) { log.textContent = e.message }
  })

  const card = h('section', { class: 'card' }, details)
  if (m.platform === 'here') details.querySelector('dl').replaceChildren(h('dt', {}, 'Reference'), h('dd', {}, m.id), h('dt', {}, 'Audio received'), h('dd', {}, `${m.segments || 0} segments`))
  if (!ACTIVE.has(m.status)) {
    const del = h('button', { class: 'danger small', type: 'button' }, icon('trash'), 'Delete this meeting')
    del.addEventListener('click', async () => {
      if (!await ask({ yes: 'Delete', danger: true }, 'Delete the recording, transcript and notes for this meeting? This can’t be undone.')) return
      try {
        await api(`/api/app/meetings/${m.id}`, { method: 'DELETE' })
        toast('Meeting deleted')
        location.hash = '#/'
      } catch (e) { alert(e.message) }
    })
    card.append(h('div', { class: 'row' }, del))
  }
  return card
}

async function renderMeeting(id, token, first) {
  let m
  try { m = await api(`/api/app/meetings/${encodeURIComponent(id)}`) }
  catch (e) {
    if (token !== renderToken) return
    view.replaceChildren(
      h('a', { class: 'back', href: '#/' }, icon('back'), 'All meetings'),
      h('div', { class: 'card' }, h('p', {}, e.message)))
    return
  }
  if (token !== renderToken) return

  // Nothing new, or something is open or being typed in: leave the page be.
  const now = JSON.stringify(m)
  const again = () => schedule(() => renderMeeting(id, token, false), 4000)
  if (!first && (now === meetingShown || picking() || view.contains(document.activeElement) && document.activeElement.matches('input[type="text"], input[type="url"]'))) { if (ACTIVE.has(m.status)) again(); return }
  meetingShown = now
  if (first) turnSearch = ''
  // Everyone in it gets a colour of their own.
  calHues = new Map([...new Set([...(m.transcriptTurns || []).map(t => t.speaker), ...(m.attendees || [])].filter(Boolean))].map((name, i) => [name, (i + 1) % CAL_HUES]))

  // Leave an open details panel, the search and the scroll position alone on refresh.
  const openDetails = view.querySelector('.meet-foot details')?.open
  const searching = document.activeElement?.id === 'turn-search' ? document.activeElement.selectionStart : null
  const scroll = view.querySelector('.transcript')?.scrollTop
  const pinnedToBottom = (() => {
    const t = view.querySelector('.transcript')
    return !t || t.scrollHeight - t.scrollTop - t.clientHeight < 40
  })()

  // A bot that never got in has nothing to show; skip the empty tabs.
  const hasContent = m.segments > 0 || m.transcript || m.summary || ACTIVE.has(m.status)
  view.replaceChildren(...[
    h('a', { class: 'back', href: '#/' }, icon('back'), 'All meetings'),
    meetingHead(m),
    ...meetingTrouble(m),
    hasContent && contentCard(m),
    h('div', { class: 'meet-foot' }, detailsCard(m)),
  ].filter(Boolean))
  if (openDetails) view.querySelector('.meet-foot details').open = true
  const t = view.querySelector('.transcript')
  if (t) t.scrollTop = pinnedToBottom && m.status === 'recording' ? t.scrollHeight : (scroll ?? 0)
  if (searching !== null) { const q = view.querySelector('#turn-search'); q?.focus({ preventScroll: true }); q?.setSelectionRange(searching, searching) }
  if (first) document.title = `${nameOf(m)} · Buddy`

  if (ACTIVE.has(m.status)) schedule(() => renderMeeting(id, token, false), 4000)
}

// ---------------------------------------------------------------------------
// Settings: who writes the transcript, who writes the notes

let settingsSeq = 0

/** Save one change and redraw from what the server says is now true. */
async function saveSetting(changes, token, errorBox) {
  const seq = ++settingsSeq
  try {
    const next = await api('/api/app/settings', { method: 'PUT', body: JSON.stringify(changes) })
    if (token !== renderToken || seq !== settingsSeq) return
    drawSettings(next, token)
    refreshNotices()
    toast('Saved')
  } catch (e) {
    errorBox.replaceChildren(e.message)
    renderSettings(token)
  }
}

/** One radio group of services, with "Automatic" first. */
function serviceGroup({ name, group, labels, token, errorBox, extras }) {
  const inUse = group.options.find(o => o.id === group.using)
  const radio = (value, checked, disabled) => {
    const input = h('input', { type: 'radio', name, value, checked, disabled })
    input.addEventListener('change', () => saveSetting({ [name]: value || null }, token, errorBox))
    return input
  }

  const auto = h('label', { class: 'option' },
    radio('', !group.chosen),
    h('span', { class: 'option-main' },
      h('span', { class: 'option-title' }, 'Automatic'),
      h('span', { class: 'option-detail' }, labels.automatic)))

  const options = group.options.map(o => h('label', { class: 'option' },
    radio(o.id, group.chosen === o.id, !o.available),
    h('span', { class: 'option-main' },
      h('span', { class: 'option-title' }, o.label,
        !o.available ? h('span', { class: 'pill' }, 'Not set up')
          : o.warning ? h('span', { class: 'pill wait' }, 'Not running')
          : h('span', { class: 'pill ok' }, 'Ready')),
      h('span', { class: 'option-detail' }, o.detail),
      !o.available && h('span', { class: 'option-detail' }, o.needs),
      o.cost && h('span', { class: 'option-cost' }, o.cost),
      o.warning && h('span', { class: 'option-warn' }, o.warning),
      o.id === 'ollama' && name === 'summary' && group.ollamaModels?.find(m => m.id === group.ollamaModel)?.cloud
        && h('span', { class: 'option-warn' }, 'This model runs on Ollama’s servers, so transcripts are sent there.'),
      extras?.(o))))

  return h('fieldset', {},
    h('legend', {}, h('h2', {}, labels.icon && icon(labels.icon), labels.title, labels.info && info(labels.info, labels.title))),
    h('p', { class: 'in-use' }, inUse
      ? ['Now using: ', h('strong', {}, inUse.label)]
      : h('strong', {}, labels.off)),
    h('div', { class: 'options' }, auto, options))
}

/** A model dropdown shown under the service it belongs to. */
function modelPicker({ id, label, value, models, onPick }) {
  // It sits inside the option's <label>, and labels cannot nest, so the
  // caption is a plain span tied to the select by aria-labelledby. A select is
  // interactive content, so clicking it does not also toggle the radio.
  const select = h('select', { id, 'aria-labelledby': `${id}-label` },
    models.map(m => h('option', { value: m.id, selected: m.id === value }, m.label)))
  select.addEventListener('change', () => onPick(select.value))
  return h('span', { class: 'sub' }, h('span', { class: 'sub-label', id: `${id}-label` }, label), select)
}

// ---------------------------------------------------------------------------
// Settings → Connections: places Buddy can look things up (server/connections.js)

const CONNECT = {
  gateway: { name: 'AI gateway', sign: 'hub', tag: 'Everything in one place', say: 'One address and key that opens all the places your gateway knows.', placeholder: 'https://your-gateway.example.com/mcp',
    steps: ['In your gateway, connect what Buddy should know about, and put it in a group called Buddy.', 'Make an access key that only opens that group.', 'Copy the group’s MCP address and the key here.'] },
  zapier: { name: 'Zapier', sign: 'lightning', tag: 'Thousands of apps', say: 'Google Drive, Notion, SharePoint, Slack: whatever your Zapier can reach.', placeholder: '', address: 'https://mcp.zapier.com/api/v1/connect',
    steps: [['Go to ', ['https://mcp.zapier.com', 'mcp.zapier.com'], ', press Add MCP server and choose Other.'], 'Add the apps and searches Buddy should have.', 'On its Connect tab, press Generate token, and paste it here.'] },
  mcp: { name: 'Any MCP server', sign: 'connect', tag: 'Anything that speaks MCP', say: 'A knowledge base, a wiki, your own tool: if it has an address, it fits.', placeholder: 'https://example.com/mcp',
    steps: ['Find the server’s MCP address. It often ends in /mcp.', 'If it wants a key or access token, make one.', 'Paste both here. Ones that insist on a sign-in page aren’t supported yet.'] },
}

/** The box to connect one. */
function connectDialog(kind, done) {
  const k = CONNECT[kind]
  const name = h('input', { type: 'text', id: 'cn-name', value: kind === 'mcp' ? '' : k.name, maxlength: 60, placeholder: 'Company handbook', autocomplete: 'off' })
  const where = h('input', { type: 'url', id: 'cn-where', value: k.address || '', placeholder: k.placeholder, autocomplete: 'off', spellcheck: 'false' })
  const key = h('input', { type: 'password', id: 'cn-key', placeholder: kind === 'mcp' ? 'If it needs one' : 'Paste it here', autocomplete: 'off', spellcheck: 'false' })
  const error = h('div', { class: 'alert bad', role: 'alert' })
  const go = h('button', { class: 'primary', type: 'submit' }, icon('connect'), 'Connect')
  const form = h('form', { class: 'look-in', novalidate: true },
    h('div', { class: 'look-top' }, h('h2', { id: 'cn-title' }, h('span', { class: 'nt-sign' }, icon(k.sign)), `Connect ${kind === 'mcp' ? 'an MCP server' : kind === 'gateway' ? 'your AI gateway' : k.name}`),
      h('button', { class: 'cal-close', type: 'button', 'aria-label': 'Close', onclick: () => dialog.close() }, icon('remove'))),
    h('ol', { class: 'cn-steps' }, k.steps.map(s => h('li', {}, [s].flat(1).map(part => (Array.isArray(part) ? h('a', { href: part[0], target: '_blank', rel: 'noopener' }, part[1]) : part))))),
    h('div', { class: 'field' }, h('label', { for: 'cn-where' }, 'Address'), where),
    h('div', { class: 'field' }, h('label', { for: 'cn-key' }, kind === 'zapier' ? 'Token' : 'Key'), key, h('div', { class: 'hint' }, 'Kept on ', location.hostname === 'localhost' ? 'this computer' : 'the server', ' and never shown again.')),
    h('div', { class: 'field' }, h('label', { for: 'cn-name' }, 'What to call it'), name),
    error, h('div', { class: 'row' }, go))
  const dialog = h('dialog', { class: 'look cn-dialog', 'aria-labelledby': 'cn-title' }, form)
  form.addEventListener('submit', async e => {
    e.preventDefault()
    error.replaceChildren()
    if (!where.value.trim()) { where.focus(); return }
    go.disabled = true
    go.replaceChildren(icon('refresh'), 'Trying it…')
    try {
      const made = await api('/api/app/connections', { method: 'POST', body: JSON.stringify({ kind, name: name.value, address: where.value, key: key.value }) })
      dialog.close()
      toast(made.tools.some(t => t.on) ? `Connected to ${made.name}.` : `Connected to ${made.name}, but it has nothing Buddy can look things up with.`)
      done()
    } catch (err) { error.replaceChildren(err.message); go.disabled = false; go.replaceChildren(icon('connect'), 'Connect') }
  })
  dialog.addEventListener('click', e => { if (e.target === dialog) dialog.close() })
  dialog.addEventListener('close', () => dialog.remove())
  view.append(dialog)
  dialog.showModal()
  ;(k.address ? key : where).focus()
}

const connOpen = new Set()      // connections whose tools are unfolded

/** One connection: what it is, whether it is on, and what it can be asked. */
function connectionCard(c, redo) {
  const change = async body => { try { await api(`/api/app/connections/${c.id}`, { method: 'POST', body: JSON.stringify(body) }) } catch (e) { toast(e.message) } redo() }
  const toggle = (label, on, off, work, about) => {
    const box = h('input', { type: 'checkbox', role: 'switch', checked: on, disabled: off })
    box.addEventListener('change', () => work(box))
    return h('label', { class: 'cn-toggle' }, box, h('span', {}, label, about && info(about, label.toLowerCase())))
  }
  const looks = c.tools.filter(t => t.looks), does = c.tools.length - looks.length, ready = !c.error && looks.some(t => t.on)
  const again = h('button', { class: 'secondary small', type: 'button' }, icon('refresh'), 'Check again')
  again.addEventListener('click', async () => { again.disabled = true; again.replaceChildren(icon('refresh'), 'Checking…'); try { await api(`/api/app/connections/${c.id}/check`, { method: 'POST', body: '{}' }) } catch (e) { toast(e.message) } redo() })
  const remove = h('button', { class: 'secondary small', type: 'button' }, icon('trash'), 'Remove')
  remove.addEventListener('click', async () => { if (!await ask({ yes: 'Disconnect', danger: true }, `Disconnect ${c.name}? Buddy forgets its key.`)) return; try { await api(`/api/app/connections/${c.id}`, { method: 'DELETE' }) } catch (e) { toast(e.message) } redo() })
  const list = h('details', { class: 'cn-tools', open: connOpen.has(c.id), ontoggle: e => connOpen[e.currentTarget.open ? 'add' : 'delete'](c.id) },
    h('summary', {}, looks.length ? `${looks.length} thing${looks.length === 1 ? '' : 's'} it can look up` : 'Nothing it can look up'),
    h('ul', {}, looks.map(t => {
      const box = h('input', { type: 'checkbox', checked: t.on, 'aria-label': t.title })
      box.addEventListener('change', () => change({ tool: { name: t.name, on: box.checked } }))
      return h('li', {}, h('label', {}, box, h('span', {}, h('strong', {}, t.title), t.description && h('span', {}, t.description))))
    })),
    does > 0 && h('p', { class: 'hint' }, icon('lock'), ` ${does} more could change things, so Buddy never uses ${does === 1 ? 'it' : 'them'}.`))
  return h('section', { class: `cn-card${c.on ? '' : ' off'}` },
    h('div', { class: 'cn-top' }, h('span', { class: `cn-sign ${c.kind}` }, icon(CONNECT[c.kind]?.sign || 'connect')),
      h('div', { class: 'cn-name' }, h('strong', {}, c.name), h('span', {}, c.site)),
      h('span', { class: `pill ${c.error ? 'bad' : !c.on ? '' : ready ? 'ok' : 'wait'}` }, icon(c.error ? 'failed' : ready && c.on ? 'done' : 'info'), c.error ? 'Not reachable' : !c.on ? 'Off' : ready ? 'Ready' : 'Nothing switched on')),
    c.error && h('p', { class: 'alert bad' }, `Buddy can’t reach it: ${c.error}.`),
    h('div', { class: 'cn-row' },
      toggle('On', c.on, false, box => change({ on: box.checked })),
      toggle('Use it in meetings', c.meetings, !c.on, async box => {
        if (box.checked && !await ask({ yes: 'Let them ask' }, `Let people in your meetings ask Buddy about ${c.name}?\n\nAnyone there can ask, including guests, and everyone hears the answer. Only do this if that’s fine for everything it can see.`)) { box.checked = false; return }
        change({ meetings: box.checked })
      }, 'Off: only you can ask, by talking to the robot on your desktop. On: anyone in a meeting Buddy is talking in can ask, and it answers out loud to everyone.'),
      h('span', { class: 'cn-acts' }, again, remove)),
    list)
}

/** Ask it something, to see that it works. */
function connectionTry() {
  const q = h('input', { type: 'text', placeholder: 'How much leave do I get?', 'aria-label': 'A question to try', maxlength: 400 })
  const go = h('button', { class: 'call-yes', type: 'submit' }, icon('sparkle'), 'Ask')
  const out = h('div', { class: 'cn-answer', 'aria-live': 'polite', hidden: true })
  const form = h('form', { class: 'cn-try', novalidate: true }, h('h3', {}, 'Try it'), h('div', {}, q, go), out)
  form.addEventListener('submit', async e => {
    e.preventDefault()
    if (!q.value.trim()) { q.focus(); return }
    go.disabled = true
    out.hidden = false
    out.replaceChildren(h('span', { class: 'face' }, icon('robot')), h('p', { class: 'cn-wait' }, 'Looking…'))
    try {
      const r = await api('/api/app/connections/try', { method: 'POST', body: JSON.stringify({ question: q.value }) })
      out.replaceChildren(h('span', { class: 'face' }, icon('robot')), h('div', {}, h('p', {}, r.answer), r.from.length > 0 && h('p', { class: 'cn-from' }, icon('done'), `Looked in ${r.from.join(' and ')}`)))
    } catch (err) { out.replaceChildren(h('span', { class: 'face' }, icon('failed')), h('p', {}, err.message)) }
    go.disabled = false
  })
  return form
}

function connectionsPanel() {
  const cards = h('div', { class: 'cn-cards' }), tryIt = h('div', {})
  const redo = async () => {
    let list
    try { list = await api('/api/app/connections') } catch (e) { cards.replaceChildren(h('p', { class: 'alert bad' }, e.message)); return }
    cards.replaceChildren(...list.map(c => connectionCard(c, redo)))
    const any = list.some(c => c.on && c.tools.some(t => t.on))
    if (any !== tryIt.childElementCount > 0) tryIt.replaceChildren(...(any ? [connectionTry()] : []))
  }
  redo()
  return h('div', { class: 'conns' },
    h('section', { class: 'cn-hero' },
      h('div', {}, h('h2', {}, 'Plug Buddy into what you know'), h('p', {}, 'Connect a knowledge base and ask away: “Buddy, what’s our refund policy?” It looks it up and tells you.')),
      h('div', { class: 'cn-orbit', 'aria-hidden': 'true' }, h('span', { class: 'cn-core' }, icon('robot')), ['books', 'email', 'chats', 'calendar', 'folder', 'lightning'].map((s, i) => h('span', { class: `cn-dot d${i}` }, icon(s))))),
    cards,
    tryIt,
    h('h3', { class: 'cn-add' }, 'Add a connection'),
    h('div', { class: 'cn-tiles' }, Object.entries(CONNECT).map(([kind, k]) => h('button', { type: 'button', class: 'cn-tile', onclick: () => connectDialog(kind, redo) },
      h('span', { class: `cn-sign ${kind}` }, icon(k.sign)), h('strong', {}, k.name), h('em', {}, k.tag), h('span', {}, k.say), h('b', {}, 'Connect', icon('next'))))),
    h('p', { class: 'hint cn-note' }, icon('lock'), ' Buddy only looks things up: it never uses anything that could change or send something. What it finds goes to your AI service to work out the answer. For anything from work, check your employer is happy with that.'))
}

function drawSettings(s, token) {
  const errorBox = h('div', { class: 'alert bad', role: 'alert' })
  const t = s.transcription
  const n = s.summary

  const transcripts = serviceGroup({
    name: 'transcription', group: t, token, errorBox,
    labels: {
      title: 'Who writes the transcript',
      icon: 'waveform',
      info: 'Turns the meeting audio into text, in the background, all through the meeting. Charged per hour of audio: about $0.36 an hour on Azure, OpenAI or Azure OpenAI; free with Whisper on this computer. The transcript is what the notes are written from.',
      automatic: 'Use the first service that’s set up.',
      off: 'Nothing is set up yet, so meetings are recorded but not transcribed.',
    },
    // The Whisper built into the desktop app has one model; a Whisper server can fetch others.
    extras: o => o.id === 'local-whisper' && o.available && t.whisperModels.length > 0 && modelPicker({
      id: 'whisper-model', label: 'Speech model', value: t.whisperModel,
      models: t.whisperModels,
      onPick: v => saveSetting({ whisperModel: v }, token, errorBox),
    }),
  })

  const notes = serviceGroup({
    name: 'summary', group: n, token, errorBox,
    labels: {
      title: 'Who writes the notes',
      icon: 'notes',
      info: 'Reads the whole transcript once, when the meeting ends, and writes the summary, decisions, action items and open questions. Charged per word read and written: a few cents per meeting-hour, so pick on quality rather than price.',
      automatic: 'Use the first service that’s set up.',
      off: 'Nothing is set up yet, so there will be a transcript but no notes.',
    },
    extras: o => (o.id === 'anthropic' ? claudeModelChoice(o, n, token, errorBox) : null) || (o.id === 'ollama' && o.available && modelPicker({
      id: 'ollama-model', label: 'Model', value: n.ollamaModel,
      models: [
        ...(n.ollamaModel ? [] : [{ id: '', label: 'Choose a model…' }]),
        ...n.ollamaModels.map(m => ({
          id: m.id,
          label: m.cloud ? `${m.id} — runs on Ollama’s servers, not this computer` : m.size ? `${m.id} (${m.size})` : m.id,
        })),
      ],
      onPick: v => v && saveSetting({ ollamaModel: v }, token, errorBox),
    })),
  })

  const fallback = h('input', { type: 'checkbox', checked: n.fallback })
  fallback.addEventListener('change', () => saveSetting({ fallback: fallback.checked }, token, errorBox))

  view.replaceChildren(
    pageHead('Settings', 'Make Buddy yours. Changes apply straight away, even to a meeting that’s being recorded.'),
    errorBox,
    sideTabs('set', 'Settings', [
      ['meetings', 'In meetings', 'meetings', afterMeetingCard(s, token, errorBox)],
      ['transcript', 'Transcript', 'waveform', h('section', { class: 'card' }, transcripts)],
      ['notes', 'Notes', 'notes', h('section', { class: 'card' }, notes,
      h('label', { class: 'check' }, fallback,
        h('span', {}, 'If this service fails, try the others that are set up',
          info('If the chosen service is down or its login has expired when a meeting ends, the notes are written by the next service that is set up instead of not at all. No extra cost unless the first one fails.', 'the backup setting'),
          h('div', { class: 'hint' }, 'So a meeting still gets notes if, say, a login has expired.'))))],
      ['voice', 'Talking back', 'voice', voiceSection(s.voice, token, errorBox)],
      ...(s.storage ? [['storage', 'Where meetings are kept', 'folder', storageCard(s.storage, token, errorBox)]] : []),
      ['connections', 'Connections', 'connect', connectionsPanel()],
      ['cost', 'What it costs', 'cost', costCard(s, token, errorBox)],
    ]),
    h('p', { class: 'muted keys-note' }, icon('lock'), 'Keys and passwords for these services are kept on the server, not here. To set up another service, ask whoever runs this app.'),
  )
}

const sizeOf = b => b < 1e6 ? `${Math.max(1, Math.round(b / 1e3))} KB` : b < 1e9 ? `${(b / 1e6).toFixed(b < 1e7 ? 1 : 0)} MB` : `${(b / 1e9).toFixed(1)} GB`
const countOf = n => `${n} meeting${n === 1 ? '' : 's'}`

/** Settings → Where meetings are kept: Buddy's own folder, a cloud folder on this computer, or any other. */
function storageCard(st, token, errorBox) {
  const desk = window.desktopCompanion
  const status = h('p', { class: 'store-status', role: 'status', 'aria-live': 'polite' })
  const buttons = []
  const card = h('section', { class: 'card store-card' })

  async function move(folder, label) {
    if (!await ask({ yes: 'Move them' }, `Move ${countOf(st.meetings)} (${sizeOf(st.bytes)}) to ${label}?\n\n${folder}\n\nEverything goes: the audio, transcripts, notes and pictures. Buddy copies each meeting, checks the copy, then removes the original.`)) return
    for (const b of buttons) b.disabled = true
    card.classList.add('is-moving')
    status.replaceChildren(icon('moving'), `Moving ${countOf(st.meetings)} to ${label}…`)
    try {
      const next = await api('/api/app/storage', { method: 'PUT', body: JSON.stringify({ folder }) })
      if (token !== renderToken) return
      const fresh = storageCard(next, token, errorBox)
      card.replaceWith(fresh)
      toast(`Your meetings are in ${next.label} now`)
      window.Look?.burst(fresh.querySelector('.store-big'), 40)
    } catch (e) {
      errorBox.replaceChildren(e.message)
      card.classList.remove('is-moving')
      status.replaceChildren()
      for (const b of buttons) b.disabled = b.dataset.current === 'true'
    }
  }

  const place = p => {
    const b = h('button', { type: 'button', class: 'store-place', 'data-kind': p.kind, 'data-current': String(p.current), disabled: p.current, 'aria-pressed': String(p.current) },
      h('span', { class: 'store-ico' }, icon(p.kind)),
      h('span', { class: 'store-name' }, h('strong', {}, p.label), h('span', { class: 'store-path', title: p.folder }, p.folder)),
      p.current ? h('span', { class: 'pill ok' }, icon('done'), 'In use') : h('span', { class: 'store-go' }, 'Move here', icon('open')))
    b.addEventListener('click', () => move(p.folder, p.label))
    buttons.push(b)
    return b
  }
  const other = desk?.pickFolder && h('button', { type: 'button', class: 'store-place store-other' },
    h('span', { class: 'store-ico' }, icon('folder')),
    h('span', { class: 'store-name' }, h('strong', {}, 'Another folder…'), h('span', { class: 'store-path' }, 'Anywhere on this computer, a network drive or another synced folder')),
    h('span', { class: 'store-go' }, 'Choose', icon('open')))
  other?.addEventListener('click', async () => {
    const folder = await desk.pickFolder(st.folder).catch(() => null)
    if (folder) move(folder, folder.split(/[\\/]/).filter(Boolean).pop() || folder)
  })
  if (other) buttons.push(other)
  const open = desk?.openFolder && h('button', { type: 'button', class: 'secondary small' }, icon('folder'), 'Open folder')
  open?.addEventListener('click', () => desk.openFolder())

  card.append(...[
    h('h2', {}, icon('folder'), 'Where meetings are kept'),
    st.missing && h('div', { class: 'alert warn' }, h('strong', {}, `Buddy can’t reach ${st.missing}. `),
      'New meetings are kept on this computer meanwhile. When it’s back, Buddy moves them across by itself.'),
    h('div', { class: 'store-now', 'data-kind': st.kind },
      h('span', { class: 'store-big' }, icon(st.kind)),
      h('div', {}, h('span', { class: 'store-kicker' }, 'Your meetings are in'), h('h3', {}, st.label),
        h('code', { class: 'store-path' }, st.folder),
        h('p', { class: 'store-stats' }, `${countOf(st.meetings)} · ${sizeOf(st.bytes)}`)),
      open),
    h('p', {}, 'Each meeting keeps everything together in one folder: the audio, transcript, notes and pictures. ',
      'Put them in OneDrive, Dropbox or Google Drive and that app backs them up, so you can read your notes on any device.'),
    h('div', { class: 'store-places' }, st.places.map(place), other),
    status,
    h('p', { class: 'hint' }, 'Not while Buddy is in a meeting. Buddy’s own settings stay on this computer.'),
  ].filter(Boolean))
  return card
}

/**
 * A question in Buddy's own look, not the browser's: resolves true for yes.
 * The text's first paragraph is the question, the rest says more.
 */
function ask({ yes = 'Yes', no = 'Cancel', danger = false } = {}, text) {
  const [question, ...more] = String(text).split('\n\n')
  return new Promise(resolve => {
    const box = h('dialog', { class: 'ask', 'aria-labelledby': 'ask-q' })
    const done = answer => { box.close(); box.remove(); resolve(answer) }
    const ok = h('button', { class: danger ? 'danger' : 'primary', type: 'button' }, yes)
    const cancel = h('button', { class: 'secondary', type: 'button' }, no)
    ok.addEventListener('click', () => done(true))
    cancel.addEventListener('click', () => done(false))
    box.addEventListener('cancel', e => { e.preventDefault(); done(false) })
    box.addEventListener('click', e => { if (e.target === box) done(false) })
    box.append(h('h2', { id: 'ask-q' }, question), ...more.map(p => h('p', {}, p)), h('div', { class: 'ask-acts' }, cancel, ok))
    document.body.append(box)
    box.showModal()
    ;(danger ? cancel : ok).focus()
  })
}

/** The notes couldn't be written: say so, say it tries again, and let people try now. */
function notesFailed(m) {
  const again = h('button', { class: 'primary small', type: 'button' }, icon('retry'), 'Try again now')
  again.addEventListener('click', async () => {
    again.disabled = true
    try { await api(`/api/app/meetings/${m.id}/notes`, { method: 'POST' }); toast('Writing the notes again'); route() }
    catch (e) { toast(e.message); again.disabled = false }
  })
  const left = Math.max(0, 3 - (m.notesTries || 1))
  return h('div', { class: 'alert warn notes-failed' },
    h('div', {}, h('strong', {}, 'The notes couldn’t be written. '),
      left ? `Buddy will try again by itself ${left === 1 ? 'once more' : `${left} more times`}. ` : '',
      'The full transcript is here either way.'),
    again)
}

/** Settings → Voice: whether the bot answers out loud, and in whose voice. */
function voiceSection(v, token, errorBox) {
  const talk = h('input', { type: 'checkbox', checked: v.talk })
  talk.addEventListener('change', () => saveSetting({ talk: talk.checked }, token, errorBox))

  const using = v.options.find(o => o.id === v.using)
  const backups = v.backups.map(id => v.options.find(o => o.id === id)?.label).filter(Boolean)

  const radio = (value, checked, disabled) => {
    const input = h('input', { type: 'radio', name: 'voice', value, checked, disabled })
    input.addEventListener('change', () => saveSetting({ voice: value || null }, token, errorBox))
    return input
  }

  const options = v.options.map(o => h('label', { class: 'option' },
    radio(o.id, v.chosen === o.id, !o.available),
    h('span', { class: 'option-main' },
      h('span', { class: 'option-title' }, o.label,
        o.available ? h('span', { class: 'pill ok' }, 'Ready') : h('span', { class: 'pill' }, 'Not set up')),
      h('span', { class: 'option-detail' }, o.detail),
      !o.available && h('span', { class: 'option-detail' }, o.needs),
      o.available && voicePicker(o, token, errorBox))))

  return h('section', { class: 'card' },
    h('fieldset', {},
      h('legend', {}, h('h2', {}, icon('voice'), 'Talking back')),
      h('label', { class: 'check' }, talk,
        h('span', {}, h('strong', {}, 'Answer out loud when someone says its name'),
          info('When someone says its name ("Buddy, what did we decide?" or "Buddy, action item for Sam…"), it answers out loud and notes what it was asked to. To do that it has to listen to everything live: with paid services that makes it the costliest part, and What it costs below says how much. Off: it still records, transcribes and writes the notes; it just stays silent.', 'talking back'),
          h('div', { class: 'hint' }, 'Applies to meetings from now on.'))),
      v.talk && talkStyle(v, token, errorBox),
      h('p', { class: 'in-use' }, v.realtime?.on && !v.realtime.picked ? ['Voice in meetings: ', h('strong', {}, `Realtime’s own — ${v.realtime.voice}`), '. The desktop robot uses ', h('strong', {}, using?.label || 'no voice'), '.'] : using
        ? ['Voice: ', h('strong', {}, `${using.label} — ${using.voice}`), backups.length ? `. If that fails: ${backups.join(', then ')}.` : '']
        : h('strong', {}, 'No voice service is set up, so it cannot talk yet.')),
      h('div', { class: 'options' },
        h('label', { class: 'option' }, radio('', !v.chosen),
          h('span', { class: 'option-main' },
            h('span', { class: 'option-title' }, 'Automatic'),
            h('span', { class: 'option-detail' }, v.realtime?.on ? `Realtime’s own voice (${v.realtime.voice}), the quickest.` : 'Use the first voice service that’s set up.'))),
        options)))
}

/** Under "Claude — API key": which Claude model writes the notes, with prices. */
function claudeModelChoice(o, n, token, errorBox) {
  if (!n.claudeModels?.length) return null
  if (!o.available) {
    return h('span', { class: 'option-detail' },
      'Models: ' + n.claudeModels.map(m => `${m.label} ${m.cost.replace('per meeting-hour', '/ h')}`).join(' · '))
  }
  return modelPicker({
    id: 'claude-model', label: 'Model', value: n.anthropicModel,
    models: n.claudeModels.map(m => ({ id: m.id, label: `${m.label} — ${m.note} (${m.cost})` })),
    onPick: v => saveSetting({ anthropicModel: v }, token, errorBox),
  })
}

/** Realtime (about a second) or standard (a few seconds), and realtime's memory. */
function talkStyle(v, token, errorBox) {
  if (!v.realtime) {
    return h('p', { class: 'option-cost' }, `Answers in 3–8 seconds. ${/^free/i.test(v.standardCost) ? 'Free.' : `${v.standardCost}.`}`)
  }
  const rt = v.realtime
  const radio = (value, checked) => {
    const input = h('input', { type: 'radio', name: 'talk-style', value, checked })
    input.addEventListener('change', () => saveSetting({ realtime: value === 'realtime' }, token, errorBox))
    return input
  }
  const memory = h('select', { id: 'rt-memory', 'aria-labelledby': 'rt-memory-label' },
    h('option', { value: 'all', selected: rt.memory === 'all' }, `Whole meeting (${rt.cost.all})`),
    h('option', { value: '5m', selected: rt.memory === '5m' }, `Last 5 minutes (${rt.cost['5m']})`))
  memory.addEventListener('change', () => saveSetting({ realtimeMemory: memory.value }, token, errorBox))
  return h('div', { class: 'options' },
    h('label', { class: 'option' }, radio('realtime', rt.on),
      h('span', { class: 'option-main' },
        h('span', { class: 'option-title' }, 'Realtime', h('span', { class: 'pill ok' }, icon('lightning'), rt.picked ? '1 to 2 seconds' : 'about 1 second'),
          info('A voice model hears the meeting directly and starts answering about a second after you stop talking. Every time someone pauses it re-reads the conversation so far to decide whether it was spoken to, and that re-reading is most of the cost.', 'realtime replies')),
        h('span', { class: 'option-detail' }, `Hears the meeting directly and answers straight away, ${rt.picked ? 'in the voice you picked below' : 'in its own voice'}. ${rt.deployment}.`),
        h('span', { class: 'option-cost' }, rt.memory === '5m' ? rt.cost['5m'] : rt.cost.all),
        rt.on && h('span', { class: 'sub' },
          h('span', { class: 'sub-label', id: 'rt-memory-label' }, 'What it remembers when answering',
            info('Whole meeting: it can answer about anything said since it joined, but re-reads more each time, so the cost grows through the meeting (about $3.25 an hour). Last 5 minutes: it forgets older conversation, roughly halving the cost (about $1.65 an hour); it can still answer about what was just said. The transcript and notes always cover the whole meeting either way.', 'memory')),
          memory,
          h('span', { class: 'option-detail' }, 'The transcript and the notes always cover the whole meeting.')))),
    h('label', { class: 'option' }, radio('standard', !rt.on),
      h('span', { class: 'option-main' },
        h('span', { class: 'option-title' }, 'Standard', h('span', { class: 'pill' }, '3–8 seconds'),
          info('Each sentence is transcribed, sent to the notes service to decide whether and how to answer, then spoken with the voice chosen below. Slower, because the three steps run one after another. It costs about the same as realtime with a short memory, because every sentence of three or more words goes to the notes service.', 'standard replies')),
        h('span', { class: 'option-detail' }, 'Transcribes each sentence, answers with the notes service, then speaks with the voice chosen below.'),
        h('span', { class: 'option-cost' }, v.standardCost))))
}

/** What running a meeting costs with the choices on this page. */
function costCard(s, token, errorBox) {
  const c = s.cost
  const remembered = (() => { try { return JSON.parse(localStorage.getItem('costInputs') || '{}') } catch { return {} } })()
  const hours = h('input', { type: 'number', id: 'cost-hours', min: '0.5', max: '12', step: '0.5', value: remembered.hours ?? 4 })
  const people = h('input', { type: 'number', id: 'cost-people', min: '1', max: '50', step: '1', value: remembered.people ?? 3 })
  const monthly = h('p', { class: 'cost-total' })
  const share = h('input', { type: 'checkbox', checked: s.shareBots })
  share.addEventListener('change', () => saveSetting({ shareBots: share.checked }, token, errorBox))

  const recalc = () => {
    const perDay = Math.max(0, Number(hours.value) || 0)
    const sharing = s.shareBots ? Math.max(1, Number(people.value) || 1) : 1
    const perUser = c.perHour * perDay * c.workingDays / sharing
    monthly.replaceChildren('≈ ', h('strong', {}, `$${perUser.toFixed(0)}`), ` per user per month`,
      h('span', { class: 'muted' }, ` at ${perDay} h of calls a day${sharing > 1 ? `, ${sharing} colleagues sharing Buddy in each meeting` : ''}`))
    try { localStorage.setItem('costInputs', JSON.stringify({ hours: hours.value, people: people.value })) } catch { /* private window */ }
  }
  hours.addEventListener('input', recalc)
  people.addEventListener('input', recalc)
  recalc()

  return h('section', { class: 'card cost' },
    h('h2', {}, icon('cost'), 'What it costs',
      info('Worked out from the choices in Settings, at list prices. Per meeting-hour means Buddy in one meeting for one hour. The monthly figure multiplies that by the hours of calls you enter, over 22 working days, divided by the people sharing Buddy in each meeting. Hosting this app adds a flat amount for the whole organisation, not per person.', 'the cost estimate')),
    h('table', { class: 'cost-table' },
      h('tbody', {},
        c.parts.map(p => h('tr', {}, h('td', {}, p.label), h('td', { class: 'num' }, p.perHour ? `$${p.perHour.toFixed(2)}` : 'free'))),
        h('tr', { class: 'total' }, h('td', {}, 'Per meeting-hour'), h('td', { class: 'num' }, `$${c.perHour.toFixed(2)}`)))),
    h('div', { class: 'cost-inputs' },
      h('label', { for: 'cost-hours' }, 'Hours of calls per person per day', hours),
      s.shareBots && h('label', { for: 'cost-people' }, 'People per meeting', people)),
    monthly,
    h('label', { class: 'check' }, share,
      h('span', {}, h('strong', {}, 'One Buddy per meeting'),
        info('If three colleagues each send Buddy to the same call, it joins once; the others are taken to that meeting’s page. Everyone gets the same transcript and notes, and the meeting is paid for once, not three times. The biggest single saving for an organisation.', 'sharing a notetaker'),
        h('div', { class: 'hint' }, 'When someone sends Buddy to a meeting it’s already in, they get that one instead of paying for a second.'))),
    h('p', { class: 'hint' }, c.perHour
      ? `Estimates from list prices (USD, ${c.pricesAsOf}), over ${c.workingDays} working days a month.`
      : 'Nothing here costs anything per meeting: Whisper and Kokoro run on this computer, and Claude uses the subscription you already have.'))
}

/** What Buddy does in meetings, and with the notes after. */
function afterMeetingCard(s, token, errorBox) {
  const post = h('input', { type: 'checkbox', role: 'switch', checked: s.postNotes })
  post.addEventListener('change', () => saveSetting({ postNotes: post.checked }, token, errorBox))
  const screens = h('input', { type: 'checkbox', role: 'switch', checked: s.readScreens })
  screens.addEventListener('change', () => saveSetting({ readScreens: screens.checked }, token, errorBox))
  return h('section', { class: 'card' },
    h('h2', {}, icon('notes'), 'During and after the meeting'),
    h('div', { class: 'asks' }, icon('people'), h('div', {}, h('strong', {}, 'It always asks first'),
      h('p', {}, 'When Buddy is let in it asks whether everyone is happy to be recorded, out loud and in the chat. Anyone can say or type ', h('b', {}, '“Buddy, please leave the meeting”'), ' and it goes. If that’s in the first 5 minutes, nothing is kept.'))),
    h('label', { class: 'check' }, screens,
      h('span', {}, h('strong', {}, 'Read what’s shared on screen'),
        info('When someone shares their screen, Buddy takes a picture each time it changes (at most every 10 seconds) and your notes model reads it: slide titles, key text and figures. The notes get a “What was shown” section, the meeting page a Screen tab, and when it talks back it can answer questions about what is on screen. Each picture costs about a cent or less to read. Pictures are kept with the meeting on this computer. A picture of someone’s camera is recognised, thrown away unread, and that camera is not looked at again.', 'reading shared screens'),
        h('div', { class: 'hint' }, 'Slides and documents shown in the meeting go into the notes, even when nobody reads them out.'))),
    h('p', { class: 'hint' }, 'The meeting’s chat is always read and included in the notes.'),
    h('label', { class: 'check' }, post,
      h('span', {}, h('strong', {}, 'Ask me to share the notes'),
        info('When the notes are written, Buddy lets you know. You see exactly what people would get, change anything or leave parts out, and share it. Nothing is ever sent by itself, whether this is on or off.', 'sharing the notes'),
        h('div', { class: 'hint' }, 'After each meeting, you check them and change anything first. Nobody gets them until you say so.'))))
}

/** A voice dropdown with a play button, filled in once the list arrives. */
function voicePicker(o, token, errorBox) {
  const id = `voice-${o.id}`
  const select = h('select', { id, 'aria-labelledby': `${id}-label` }, h('option', { value: o.voice }, o.voice))
  const play = h('button', { class: 'secondary small', type: 'button' }, icon('play'), 'Play sample')
  select.addEventListener('change', () => saveSetting({ voices: { [o.id]: select.value } }, token, errorBox))
  play.addEventListener('click', async (e) => {
    e.preventDefault()
    play.disabled = true
    play.textContent = 'Loading…'
    try {
      const res = await fetch('/api/app/voice-sample', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: o.id, voice: select.value }),
      })
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Couldn’t play that voice.')
      const audio = new Audio(URL.createObjectURL(await res.blob()))
      play.textContent = 'Playing…'
      await audio.play()
      await new Promise(r => { audio.onended = r })
    } catch (err) {
      errorBox.replaceChildren(err.message)
    } finally {
      play.disabled = false
      play.replaceChildren(icon('play'), 'Play sample')
    }
  })
  api(`/api/app/voices?provider=${encodeURIComponent(o.id)}`).then(list => {
    if (!list?.length) return
    const current = select.value
    select.replaceChildren(...list.map(v => h('option', { value: v.id, selected: v.id === current }, v.label)))
    if (!list.some(v => v.id === current)) select.prepend(h('option', { value: current, selected: true }, current))
  }).catch(() => {})
  return h('span', { class: 'sub' },
    h('span', { class: 'sub-label', id: `${id}-label` }, 'Voice'),
    h('span', { class: 'row' }, select, play))
}

async function renderSettings(token) {
  let s
  try { s = await api('/api/app/settings') }
  catch (e) {
    if (token === renderToken) view.replaceChildren(h('div', { class: 'card' }, h('p', {}, e.message)))
    return
  }
  if (token !== renderToken) return
  drawSettings(s, token)
  if (!s.canChange) {
    // Everyone can see how Buddy is set up; only admins can change it.
    for (const el of view.querySelectorAll('input, select, button:not(.info-btn):not([role=tab])')) if (!el.closest('.conns')) el.disabled = true
    view.prepend(h('div', { class: 'alert warn' }, h('strong', {}, 'Only an admin can change these settings.'),
      'They apply to everyone’s meetings. Ask whoever runs Buddy if something should change.'))
  }
}

// ---------------------------------------------------------------------------
// My day: the calendar, what clashes and what could move (server/pa.js)

const SUGGESTION = {
  clash: ['Clash', 'bad', 'clash'], reply: ['Needs an answer', 'wait', 'help'], full: ['Full day', 'wait', 'full'], marathon: ['No break', 'wait', 'rest'],
  lunch: ['No lunch', '', 'rest'], hours: ['Out of hours', '', 'hours'], focus: ['Focus time', 'ok', 'focus'],
}

/** Side by side when they overlap: which lane each is in, of how many. */
function lanes(events) {
  const out = [], sorted = [...events].sort((a, b) => a.from - b.from || b.to - a.to)
  let group = [], until = 0
  const settle = () => { const n = Math.max(0, ...group.map(e => e.lane)) + 1; for (const e of group) e.of = n; group = [] }
  for (const e of sorted) {
    if (group.length && e.from >= until) { settle(); until = 0 }
    const taken = group.filter(x => x.to > e.from).map(x => x.lane)
    e.lane = 0
    while (taken.includes(e.lane)) e.lane++
    group.push(e); out.push(e)
    until = Math.max(until, e.to)
  }
  settle()
  return out
}

const CAL_HUES = 6
let calView = (() => { try { return localStorage.getItem('calView') } catch { return null } })()
let calDay = null               // the day looked at in the Day view, as a date string
let calMonth = null             // the month looked at, "YYYY-MM"; null for this one
const calMonths = new Map()     // months read so far, so that going back to one is instant
let calTimer = null

const clockOf = iso => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
const spanOf = (a, b) => `${clockOf(a)} – ${clockOf(b)}`
const minsOf = d => d.getHours() * 60 + d.getMinutes()
const sameDate = (iso, date) => new Date(iso).toDateString() === new Date(date).toDateString()
const lasts = m => (m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`)
const longOf = e => Math.round((Date.parse(e.end) - Date.parse(e.start)) / 60_000)
/** Something to turn up to: not all day, not marked free, not declined. */
const turnsUp = e => !e.allDay && e.busy !== false && e.reply !== 'declined'
const isOver = e => Date.parse(e.end) <= Date.now()
const isOn = e => Date.parse(e.start) <= Date.now() && !isOver(e)

let calHues = new Map()         // the week's meetings, each with its colour

/** A colour for a name: the same one each time, so a weekly meeting is easy to spot. */
function hueOf(text) {
  if (calHues.has(text)) return calHues.get(text)
  let n = 7
  for (const ch of String(text).toLowerCase()) n = (n * 31 + ch.codePointAt(0)) >>> 0
  return n % CAL_HUES
}

/** Spread the colours over the week's meetings, rather than leave it to chance. */
function pickHues(day) {
  const used = Array(CAL_HUES).fill(0)
  calHues = new Map()
  for (const title of [...new Set(day.days.flatMap(d => d.events.map(e => e.title)))].sort()) {
    let hue = hueOf(title)
    while (used[hue] > Math.min(...used)) hue = (hue + 1) % CAL_HUES
    used[hue]++; calHues.set(title, hue)
  }
}

/** Who is in it, as overlapping initials. */
function faces(e, most = 4) {
  if (!e.names.length) return null
  const initials = name => name.replace(/@.*/, '').split(/[\s._-]+/).filter(Boolean).slice(0, 2).map(w => [...w][0].toUpperCase()).join('') || '?'
  const shown = e.names.slice(0, most), more = Math.max(e.people || 0, e.names.length) - shown.length
  return h('span', { class: 'faces', 'aria-hidden': 'true' }, shown.map(n => h('span', { class: `face hue-${hueOf(n)}` }, initials(n))), more > 0 && h('span', { class: 'face more' }, `+${more}`))
}
const withWhom = (e, most = 3) => (e.names.length ? `with ${e.names.slice(0, most).join(', ')}${Math.max(e.people || 0, e.names.length) > most ? ` and ${Math.max(e.people || 0, e.names.length) - most} more` : ''}` : '')
const whereOf = e => (e.where && !/^https?:/.test(e.where) ? e.where : '')

function sendButton(e, send, cls) {
  if (!e.canJoin || isOver(e)) return null
  const button = h('button', { class: cls, type: 'button' }, icon('robot'), 'Send Buddy')
  button.addEventListener('click', () => send(e, button))
  return button
}

/** The calendar: what is next, then the week, or one day of it. */
function calendarCard(day, { send }) {
  pickHues(day)
  const card = h('section', { class: 'card cal', 'aria-label': 'Your calendar' })
  const pop = h('div', { class: 'cal-pop', popover: 'auto', role: 'dialog' })
  const body = h('div', { class: 'cal-body' })
  const total = day.days.reduce((n, d) => n + d.meetings, 0)
  const last = day.days[day.days.length - 1]
  const short = (iso, month) => new Date(iso).toLocaleDateString([], month ? { day: 'numeric', month: 'long' } : { day: 'numeric' })
  const oneMonth = new Date(day.days[0].date).getMonth() === new Date(last.date).getMonth()

  const look = (view, date) => {
    if (view) { calView = view; try { localStorage.setItem('calView', view) } catch { /* private window */ } }
    if (date) calDay = date
    const now = calView || (window.innerWidth < 720 ? 'day' : 'week')
    for (const b of seg.children) b.setAttribute('aria-pressed', String(b.dataset.view === now))
    title.hidden = now === 'month'
    body.replaceChildren(now === 'day' ? dayAgenda(day, { look, send }) : now === 'month' ? monthView({ look, show }) : weekGrid(day, { look, show }))
  }
  const seg = h('div', { class: 'cal-seg', role: 'group', 'aria-label': 'Show' },
    [['day', 'Day', 'list'], ['week', 'Week', 'columns'], ['month', 'Month', 'week']].map(([id, label, sign]) => h('button', { type: 'button', 'data-view': id, onclick: () => look(id) }, icon(sign), label)))

  /** What a meeting is about, beside it. */
  const show = (e, from) => {
    const close = h('button', { class: 'cal-close', type: 'button', 'aria-label': 'Close', onclick: () => pop.hidePopover() }, icon('remove'))
    const row = (sign, ...what) => h('p', { class: 'cal-row' }, icon(sign), h('span', {}, ...what))
    pop.className = `cal-pop hue-${hueOf(e.title)}`
    pop.setAttribute('aria-label', e.title)
    pop.replaceChildren(...[
      h('div', { class: 'cal-pop-top' }, h('strong', {}, e.title), close),
      h('div', { class: 'cal-pills' },
        e.idea && h('span', { class: 'pill ok' }, icon('sparkle'), e.idea === 'move' ? 'Could move here' : 'Could keep free'),
        isOn(e) && !e.idea && !e.allDay && h('span', { class: 'pill ok' }, 'On now'),
        e.clash && h('span', { class: 'pill bad' }, icon('clash'), 'Clash'),
        (e.reply === 'waiting' || e.reply === 'tentative') && h('span', { class: 'pill wait' }, icon('help'), e.reply === 'waiting' ? 'Not answered' : 'Maybe'),
        e.reply === 'declined' && h('span', { class: 'pill' }, 'Declined')),
      row('clock', new Date(e.start).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' }), h('br'), e.allDay ? 'All day' : `${spanOf(e.start, e.end)} · ${lasts(longOf(e))}`),
      e.names.length > 0 && row('people', faces(e, 5), h('br'), withWhom(e, 4).replace(/^with /, '')),
      whereOf(e) && row('connect', whereOf(e)),
      e.recurring && row('refresh', 'Repeats'),
      h('div', { class: 'cal-acts' }, sendButton(e, send, 'primary small'),
        /^https:\/\//.test(e.url || '') && h('a', { class: 'btn secondary small', href: e.url, target: '_blank', rel: 'noopener' }, icon('openOut'), 'Open in calendar')),
    ].filter(Boolean))
    try { pop.hidePopover() } catch { /* not open */ }
    try { pop.showPopover({ source: from }) } catch { /* an old browser: the details are in its tooltip */ }
  }

  let next = upNext(day, send)
  const title = h('h2', {}, `${short(day.days[0].date, !oneMonth)} – ${short(last.date, true)}`, h('span', { class: 'day-load' }, total ? `${total} meeting${total === 1 ? '' : 's'}` : 'Nothing on'))
  card.append(next.el, h('div', { class: 'cal-bar' }, title, seg), body, pop)
  look()

  // The clock moves on: the countdown, the line across today, and what is next.
  clearInterval(calTimer)
  calTimer = setInterval(() => {
    if (!card.isConnected) return clearInterval(calTimer)
    const fresh = upNext(day, send)
    if (fresh.key === next.key) { const said = fresh.el.querySelector('.next-when').textContent, at = next.el.querySelector('.next-when'); if (at.textContent !== said) at.textContent = said; next.el.querySelector('.ribbon')?.replaceWith(fresh.el.querySelector('.ribbon') || '') }
    else { next.el.replaceWith(fresh.el); next = fresh }
    for (const line of body.querySelectorAll('.cal-now')) line.style.top = `${(minsOf(new Date()) - Number(line.dataset.from)) * Number(line.dataset.px)}px`
    for (const chip of body.querySelectorAll('.cal-now-chip')) chip.textContent = clockOf(new Date())
  }, 20_000)
  return card
}

/** The dark panel at the top: the meeting on now or next, and how today looks. */
function upNext(day, send) {
  const now = Date.now(), today = day.days[0].events.filter(turnsUp)
  const all = day.days.flatMap(d => d.events).filter(e => turnsUp(e) && Date.parse(e.end) > now).sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
  const on = all.filter(e => Date.parse(e.start) <= now).pop()
  const e = on || all[0]
  const left = today.filter(x => Date.parse(x.end) > now).length
  const free = today.length ? Math.max(...today.map(x => Date.parse(x.end))) : 0

  let said = 'All clear'
  if (e) {
    const mins = Math.max(1, Math.ceil((Date.parse(e.start) - now) / 60_000))
    said = on ? `On now · ${lasts(Math.max(1, Math.ceil((Date.parse(e.end) - now) / 60_000)))} left`
      : mins < 60 ? `Up next · in ${mins} min`
        : sameDate(e.start, now) ? `Up next · in ${lasts(Math.round(mins / 15) * 15)}`
          : `Up next · ${new Date(e.start).toLocaleDateString([], { weekday: 'long' })}`
  }
  const el = h('div', { class: `cal-next${on ? ' live' : ''}` },
    h('div', { class: 'next-main' },
      h('p', { class: 'next-kicker' }, h('span', { class: 'next-dot', 'aria-hidden': 'true' }), h('span', { class: 'next-when' }, said)),
      h('p', { class: 'next-title' }, e ? e.title : 'Nothing else this week'),
      e && h('p', { class: 'next-meta' }, icon('clock'), `${spanOf(e.start, e.end)}`, faces(e), e.names.length > 0 && h('span', {}, withWhom(e, 2)))),
    h('div', { class: 'next-side' },
      h('div', { class: 'next-stat' }, h('strong', {}, left), h('span', {}, 'left today')),
      left > 0 && h('div', { class: 'next-stat' }, h('strong', {}, clockOf(free)), h('span', {}, 'all done')),
      e && sendButton(e, send, 'next-send')),
    today.length > 0 && ribbon(day, today))
  return { el, key: `${e?.key}|${Boolean(on)}|${left}` }
}

/** Today on one line, with where it has got to. */
function ribbon(day, today) {
  const at = t => { const [x, y] = t.split(':').map(Number); return x * 60 + y }
  const start = new Date(day.days[0].date).getTime()
  const from = e => Math.max(0, (Date.parse(e.start) - start) / 60_000), to = e => Math.min(1440, (Date.parse(e.end) - start) / 60_000)
  const first = Math.floor(Math.min(at(day.hours.start), ...today.map(from)) / 60) * 60, last = Math.ceil(Math.max(at(day.hours.end), ...today.map(to)) / 60) * 60
  const pct = m => `${(100 * (m - first)) / (last - first)}%`
  const bar = h('div', { class: 'ribbon-bar' }, today.map(e => {
    const bit = h('span', { class: isOver(e) ? 'over' : isOn(e) ? 'on' : null })
    bit.style.left = pct(from(e)); bit.style.width = `calc(${(100 * (to(e) - from(e))) / (last - first)}% - 2px)`
    return bit
  }))
  const now = minsOf(new Date())
  if (now > first && now < last) { const dot = h('i', { class: 'ribbon-now' }); dot.style.left = pct(now); bar.append(dot) }
  const every = last - first > 720 ? 180 : 120
  const ticks = h('div', { class: 'ribbon-ticks' }, Array.from({ length: Math.floor((last - first) / every) + 1 }, (_, i) => {
    const t = h('span', {}, new Date(2000, 0, 1, (first + i * every) / 60).toLocaleTimeString([], { hour: 'numeric' })); t.style.left = pct(first + i * every); return t
  }))
  return h('div', { class: 'ribbon', 'aria-hidden': 'true' }, bar, ticks)
}

/** The week side by side, with where Buddy would move things drawn in. */
function weekGrid(day, { look, show }) {
  const HOUR = 72, minutes = iso => minsOf(new Date(iso)), at = t => minutes(`2000-01-01T${t}`)
  const weekend = d => [0, 6].includes(new Date(d.date).getDay())
  const cols = day.days.filter((d, i) => !weekend(d) || i === 0 || d.events.length)
  const parts = cols.map(d => {
    const start = Date.parse(d.date), end = start + 86_400_000
    const timed = d.events.filter(e => !e.allDay).map(e => ({ ...e, from: Date.parse(e.start) <= start ? 0 : minutes(e.start), to: Date.parse(e.end) >= end ? 1440 : minutes(e.end) || 1440 }))
    const ideas = day.suggestions.flatMap(s => [s.move && { title: s.event.title, ...s.move.to, idea: 'move' }, s.hold && { title: 'Focus time', ...s.hold, idea: 'hold' }]).filter(x => x && sameDate(x.start, d.date)).map(x => ({ ...x, names: [], from: minutes(x.start), to: minutes(x.end) }))
    return { d, all: d.events.filter(e => e.allDay), shown: lanes([...timed, ...ideas]) }
  })
  const every = parts.flatMap(p => p.shown)
  const first = Math.floor(Math.min(at(day.hours.start), ...every.map(e => e.from)) / 60)
  const last = Math.ceil(Math.max(at(day.hours.end), ...every.map(e => e.to)) / 60)
  const y = m => (m / 60 - first) * HOUR
  const now = new Date(), mins = minsOf(now), showNow = mins >= first * 60 && mins < last * 60

  const block = e => {
    const tall = Math.max(16, y(e.to) - y(e.from) - 2)
    const kind = [e.idea && 'idea', e.clash && 'clash', (e.reply === 'tentative' || e.reply === 'waiting') && 'maybe', (e.busy === false || e.reply === 'declined') && 'free', !e.idea && isOver(e) && 'over', !e.idea && isOn(e) && turnsUp(e) && 'on', tall < 30 ? 'tiny' : tall < 44 && 'half'].filter(Boolean).join(' ')
    const button = h('button', { type: 'button', class: `cal-event hue-${hueOf(e.title)} ${kind}`,
      'aria-label': `${e.idea === 'move' ? 'Could move here: ' : e.idea ? 'Could keep free: ' : ''}${e.title}, ${spanOf(e.start, e.end)}${e.clash ? ', clash' : ''}`,
      title: `${e.title}\n${spanOf(e.start, e.end)}` },
      h('strong', {}, e.idea && icon('sparkle'), e.title),
      h('span', { class: 'cal-time' }, tall < 30 ? clockOf(e.start) : spanOf(e.start, e.end)),
      tall > 96 && e.of === 1 && faces(e, 3), e.clash && icon('clash', 'cal-warn'))
    button.addEventListener('click', () => show(e, button))
    const el = h('li', {}, button)
    el.style.top = `${y(e.from)}px`; el.style.height = `${tall}px`
    el.style.left = `${(100 / e.of) * e.lane}%`; el.style.width = `calc(${100 / e.of}% - 4px)`
    return el
  }
  const line = cls => { const l = h('li', { class: `cal-now ${cls}`, 'aria-hidden': 'true', 'data-from': first * 60, 'data-px': HOUR / 60 }); l.style.top = `${y(mins)}px`; return l }

  const grid = h('div', { class: 'cal-grid', role: 'group', 'aria-label': 'Your week' },
    h('div', { class: 'cal-corner' }),
    parts.map(p => {
      const busy = h('i', {}); busy.style.width = `${Math.min(100, (p.d.minutes / 480) * 100)}%`
      return h('div', { class: `cal-head${sameDate(now, p.d.date) ? ' today' : ''}` },
        h('button', { type: 'button', 'aria-label': `${new Date(p.d.date).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' })}: ${p.d.meetings} meetings. Open this day`, onclick: () => look('day', p.d.date) },
          h('span', { class: 'cal-dow' }, new Date(p.d.date).toLocaleDateString([], { weekday: 'short' })), h('span', { class: 'cal-num' }, new Date(p.d.date).getDate()),
          h('span', { class: 'cal-busy', title: `${lasts(p.d.minutes)} of meetings` }, busy)),
        p.all.map(e => h('span', { class: `cal-all hue-${hueOf(e.title)}`, title: e.title }, e.title)))
    }),
    h('ol', { class: 'cal-hours', 'aria-hidden': 'true' }, Array.from({ length: last - first }, (_, i) => { const t = h('li', {}, new Date(2000, 0, 1, first + i).toLocaleTimeString([], { hour: 'numeric' })); t.style.top = `${i * HOUR}px`; return t }),
      showNow && (() => { const l = line('cal-now-at'); l.append(h('span', { class: 'cal-now-chip' }, clockOf(now))); return l })()),
    parts.map(p => {
      const today = sameDate(now, p.d.date)
      return h('ol', { class: `cal-day${today ? ' today' : ''}${weekend(p.d) ? ' weekend' : ''}`, 'aria-label': new Date(p.d.date).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' }) },
        p.shown.map(block), showNow && line(today ? 'here' : 'there'))
    }))
  grid.style.setProperty('--days', cols.length)
  grid.style.setProperty('--tall', `${(last - first) * HOUR}px`)
  grid.style.setProperty('--hour', `${HOUR}px`)
  grid.style.setProperty('--open', `${y(at(day.hours.start))}px`)
  grid.style.setProperty('--shut', `${y(at(day.hours.end))}px`)
  const box = h('div', { class: 'cal-scroll', tabindex: '0', role: 'region', 'aria-label': 'Week calendar' }, grid)
  // Open at now, or at the start of the working day; drawn again, stay where it was.
  const was = view.querySelector('.cal-scroll')?.scrollTop
  requestAnimationFrame(() => { box.scrollTop = was ?? Math.max(0, y(showNow ? mins : at(day.hours.start)) - 160) })
  return h('div', {}, box, h('p', { class: 'cal-key' },
    h('span', {}, icon('clash'), 'Clash'), h('span', { class: 'k maybe' }, 'Not confirmed'), every.some(e => e.idea) && h('span', { class: 'k idea' }, 'Where I’d put it'), h('span', {}, 'Press a meeting for more')))
}

const NOTE = { busiest: 'rising', lightest: 'leaf', clashes: 'clash', full: 'full', stretches: 'focus', clear: 'rest', answers: 'help', repeats: 'refresh', people: 'people', late: 'hours', coming: 'airplane' }

/** A month, for planning ahead, with what is worth knowing about the weeks to come. */
function monthView({ look, show }) {
  const box = h('div', { class: 'cal-month' })
  const name = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
  const key = calMonth || name(new Date())
  const turn = (m, n) => { const [y, mm] = m.split('-').map(Number); calMonth = name(new Date(y, mm - 1 + n, 1)); look('month') }

  const chip = e => {
    const kind = [isOver(e) && 'over', !turnsUp(e) && !e.allDay && 'free', (e.reply === 'waiting' || e.reply === 'tentative') && 'maybe', e.allDay && 'all'].filter(Boolean).join(' ')
    const button = h('button', { type: 'button', class: `mo-event hue-${hueOf(e.title)} ${kind}`, title: e.allDay ? e.title : `${e.title}\n${spanOf(e.start, e.end)}`, 'aria-label': `${e.title}, ${e.allDay ? 'all day' : spanOf(e.start, e.end)}${e.clash ? ', clash' : ''}` },
      e.clash && icon('clash'), !e.allDay && h('span', { class: 'mo-at' }, clockOf(e.start).replace(':00', '').replace(/\s/g, '')), h('strong', {}, e.title))
    button.addEventListener('click', () => show(e, button))
    return h('li', {}, button)
  }
  const cell = d => {
    const date = new Date(d.date), today = sameDate(date, Date.now()), most = d.events.length > 4 ? 3 : 4
    const said = `${date.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' })}: ${d.unread ? 'not read yet' : d.meetings ? `${d.meetings} meeting${d.meetings === 1 ? '' : 's'}, ${lasts(d.minutes)}` : 'nothing on'}`
    const el = h('div', { class: `mo-day${today ? ' today' : ''}${d.outside ? ' outside' : ''}${d.unread ? ' unread' : ''}${!today && date < new Date() ? ' past' : ''}${[0, 6].includes(date.getDay()) ? ' weekend' : ''}` },
      h('button', { type: 'button', class: 'mo-top', disabled: d.unread, 'aria-label': `${said}. Open this day`, title: said, onclick: () => look('day', d.date) },
        h('span', { class: 'mo-num' }, date.getDate()), d.minutes > 0 && h('span', { class: 'mo-load' }, d.minutes < 60 ? `${d.minutes}m` : `${String(Math.round(d.minutes / 30) / 2).replace('.5', '½')}h`)),
      h('ul', {}, d.events.slice(0, most).map(chip)),
      d.events.length > most && h('button', { type: 'button', class: 'mo-more', onclick: () => look('day', d.date) }, `+${d.events.length - most} more`))
    // The fuller the day, the deeper its colour: eight hours is as deep as it goes.
    el.style.setProperty('--load', `${Math.round(Math.min(1, d.minutes / 480) * 30)}%`)
    return el
  }
  const draw = m => {
    const [y, mm] = m.month.split('-').map(Number)
    const arrow = (n, label, sign, off) => h('button', { type: 'button', class: 'mo-step', 'aria-label': label, title: label, disabled: off, onclick: () => turn(m.month, n) }, icon(sign))
    const inMonth = m.days.filter(d => !d.outside)
    const meetings = inMonth.reduce((n, d) => n + d.meetings, 0)
    box.replaceChildren(...[
      h('div', { class: 'mo-bar' }, arrow(-1, 'Previous month', 'previous', m.month <= m.first), h('h2', { 'aria-live': 'polite' }, new Date(y, mm - 1, 1).toLocaleDateString([], { month: 'long', year: 'numeric' })), arrow(1, 'Next month', 'next', m.month >= m.last),
        m.month !== m.first && h('button', { type: 'button', class: 'mo-now', onclick: () => { calMonth = null; look('month') } }, 'This month'),
        h('span', { class: 'day-load' }, meetings ? `${meetings} meeting${meetings === 1 ? '' : 's'}` : 'Nothing on')),
      h('div', { class: 'mo-names', 'aria-hidden': 'true' }, Array.from({ length: 7 }, (_, i) => h('span', {}, new Date(2024, 0, 1 + i).toLocaleDateString([], { weekday: 'short' })))),
      h('div', { class: 'mo-grid', role: 'group', 'aria-label': 'Month' }, m.days.map(cell)),
      h('div', { class: 'mo-key' }, h('span', {}, 'Quiet'), h('i', { class: 'mo-scale' }), h('span', {}, 'Full day'), m.readTo && h('span', { class: 'mo-read' }, `Read as far as ${new Date(Date.parse(m.readTo) - 1).toLocaleDateString([], { day: 'numeric', month: 'long' })}`)),
      lookAhead(m, look)].filter(Boolean))
  }
  const known = calMonths.get(key)
  if (known) draw(known)
  else box.append(h('p', { class: 'ag-none' }, 'Looking through the month…'))
  api(`/api/app/day/month?month=${key}`).then(m => {
    calMonths.set(key, m)
    if (box.isConnected && !picking() && JSON.stringify(m) !== JSON.stringify(known)) draw(m)
  }).catch(e => { if (box.isConnected && !known) box.replaceChildren(h('p', { class: 'ag-none' }, e.message)) })
  return box
}

/** The next four weeks: the numbers, how heavy each week is, and what stands out. */
function lookAhead(m, look) {
  const { totals, weeks, notes } = m.ahead
  if (!weeks.length) return null
  const hours = n => (n < 60 ? lasts(n) : `${String(Math.round(n / 30) / 2).replace('.5', '½')} h`)
  const tile = (value, label, sign, tone) => h('div', { class: `la-tile ${tone || ''}` }, icon(sign), h('strong', {}, value), h('span', {}, label))
  const top = Math.max(...weeks.map(w => w.minutes), 1)
  const jump = date => { const d = new Date(date), month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; if (month !== m.month) { calMonth = month; look('month') } else { const at = [...document.querySelectorAll('.mo-day')][m.days.findIndex(x => sameDate(x.date, date))]; if (!at) return; at.scrollIntoView({ block: 'center', behavior: 'smooth' }); at.classList.add('found'); setTimeout(() => at.classList.remove('found'), 2200) } }
  return h('section', { class: 'la', 'aria-labelledby': 'la-title' },
    h('h2', { id: 'la-title' }, icon('sparkle'), 'Looking ahead', h('span', { class: 'day-load' }, 'The next four weeks')),
    h('div', { class: 'la-tiles' }, tile(hours(totals.minutes), 'in meetings', 'clock'), tile(`${totals.share}%`, 'of your working time', 'rising'), tile(totals.clashes, totals.clashes === 1 ? 'clash' : 'clashes', 'clash', totals.clashes ? 'bad' : ''), tile(totals.clear, totals.clear === 1 ? 'day with no meetings' : 'days with no meetings', 'leaf')),
    h('div', { class: 'la-cols' },
      h('div', { class: 'la-weeks' }, h('h3', {}, 'Hours in meetings, week by week'),
        h('ol', {}, weeks.map(w => {
          const bar = h('i', {}); bar.style.width = `${(100 * w.minutes) / top}%`
          return h('li', { title: `${w.name}: ${hours(w.minutes)} in ${w.meetings} meeting${w.meetings === 1 ? '' : 's'}, ${w.share}% of your working time` },
            h('span', { class: 'la-week' }, w.name), h('span', { class: 'la-bar', 'aria-hidden': 'true' }, bar), h('span', { class: 'la-hours' }, hours(w.minutes)))
        })),
        h('p', { class: 'hint' }, 'Weeks further off usually fill up, so these are so far.')),
      h('ul', { class: 'la-notes' }, notes.map(x => h('li', { class: x.kind === 'clashes' || x.kind === 'full' ? 'hot' : null }, h('span', { class: 'la-sign' }, icon(NOTE[x.kind] || 'tip')),
        h('div', {}, h('strong', {}, x.title), h('p', {}, x.why)),
        x.date && h('button', { type: 'button', class: 'la-go', 'aria-label': `Show on the calendar: ${x.title}`, title: 'Show on the calendar', onclick: () => jump(x.date) }, icon('next')))))))
}

/** One day, top to bottom, with the gaps in it. */
function dayAgenda(day, { look, send }) {
  // The week ahead; or, for a day picked from the month, the week that one is in.
  let days = day.days
  if (calDay && !days.some(x => x.date === calDay)) {
    const far = [...calMonths.values()].find(m => m.days.some(x => x.date === calDay))?.days
    const i = far ? far.findIndex(x => x.date === calDay) : -1
    if (i >= 0) days = far.slice(i - (i % 7), i - (i % 7) + 7)
  }
  const d = days.find(x => x.date === calDay) || days[0]
  const strip = h('div', { class: 'cal-strip', role: 'group', 'aria-label': 'Day' }, days.map(x => h('button', { type: 'button', 'aria-pressed': String(x === d),
    'aria-label': `${new Date(x.date).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' })}: ${x.meetings} meetings`, onclick: () => look('day', x.date) },
    h('span', { class: 'cal-dow' }, new Date(x.date).toLocaleDateString([], { weekday: 'short' })), h('span', { class: 'cal-num' }, new Date(x.date).getDate()),
    h('span', { class: 'cal-dots', 'aria-hidden': 'true' }, Array.from({ length: Math.min(5, x.meetings) }, () => h('i', {}))))))
  const rows = []
  let until = null
  for (const e of d.events) {
    if (turnsUp(e)) {
      const gap = until && Math.round((Date.parse(e.start) - until) / 60_000)
      if (gap >= 15) rows.push(h('li', { class: 'ag-gap' }, h('span', {}, `${lasts(gap)} free`)))
      until = Math.max(until || 0, Date.parse(e.end))
    }
    const kind = [e.clash && 'clash', isOver(e) && 'over', isOn(e) && turnsUp(e) && 'on', (e.reply === 'tentative' || e.reply === 'waiting') && 'maybe', (e.busy === false || e.reply === 'declined') && 'free'].filter(Boolean).join(' ')
    rows.push(h('li', { class: `ag-row hue-${hueOf(e.title)} ${kind}` },
      h('div', { class: 'ag-time' }, e.allDay ? h('strong', {}, 'All day') : [h('strong', {}, clockOf(e.start)), h('span', {}, lasts(longOf(e)))]),
      h('div', { class: 'ag-card' },
        h('div', { class: 'ag-what' }, h('strong', {}, e.title), isOn(e) && turnsUp(e) && h('span', { class: 'pill ok' }, 'On now'),
          e.clash && h('span', { class: 'pill bad' }, icon('clash'), 'Clash'), e.reply === 'waiting' && h('span', { class: 'pill wait' }, icon('help'), 'Not answered'),
          h('span', { class: 'ag-who' }, faces(e), h('span', {}, [withWhom(e), whereOf(e)].filter(Boolean).join(' · ')))),
        sendButton(e, send, 'secondary small'))))
  }
  return h('div', {}, strip,
    h('p', { class: 'ag-sum' }, h('strong', {}, new Date(d.date).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' })), d.meetings ? `${d.meetings} meeting${d.meetings === 1 ? '' : 's'} · ${lasts(d.minutes)}` : ''),
    rows.length ? h('ol', { class: 'agenda' }, rows) : h('div', { class: 'ag-none' }, icon('rest'), h('p', {}, 'Nothing on. The day is yours.')))
}

// Replies being looked over, as changed here: kept while the page is drawn again.
const replies = new Map()
const replyOpen = new Set()
const MAIL = { reply: ['Needs a reply', 'wait', 'email'], waiting: ['Gone quiet', '', 'quiet'], todo: ['To do', '', 'action'] }

/** Email: what needs an answer, with one ready to look over. Buddy never sends it. */
function mailCard(mail, { act, again }) {
  if (!mail?.can) return null
  const post = (path, body) => act(path, { method: 'POST', body: JSON.stringify(body || {}) })
  if (!mail.on) {
    return h('section', { class: 'card' }, h('h2', {}, icon('email'), 'Email'),
      h('p', {}, 'Buddy can look through your Gmail every few hours, tell you what needs an answer, remind you about threads that have gone quiet, and write replies for you to look over.'),
      h('p', { class: 'hint' }, trail('It reads with your own Claude account, so the emails it opens go to Claude. It can only read and save drafts: it never sends, deletes or changes anything. Gmail has to be connected at claude.ai → Settings → Connectors.')),
      h('button', { class: 'primary small', type: 'button', onclick: () => post('/api/app/mail', { on: true }) }, icon('google'), 'Read my Gmail'))
  }
  const item = i => {
    const [label, tone, sign] = MAIL[i.kind]
    const text = h('textarea', { rows: Math.min(14, Math.max(4, i.draft.split('\n').length + 1)), 'aria-label': `Reply to ${i.from}` })
    text.value = replies.get(i.id) ?? i.draft
    text.addEventListener('input', () => replies.set(i.id, text.value))
    const keep = h('button', { class: 'primary small', type: 'button' }, icon('done'), 'Save to Gmail drafts')
    keep.addEventListener('click', async () => {
      keep.disabled = true; keep.textContent = 'Saving…'
      try {
        const { url } = await api(`/api/app/mail/${i.id}/draft`, { method: 'POST', body: JSON.stringify({ body: text.value }) })
        replies.delete(i.id); toast('In your Gmail drafts. Open Gmail to send it.')
        if (/^https:\/\/mail\.google\.com\//.test(url)) window.open(url, '_blank', 'noopener')
        again()
      } catch (e) { toast(e.message); keep.disabled = false; keep.replaceChildren(icon('done'), 'Save to Gmail drafts') }
    })
    const copy = h('button', { class: 'secondary small', type: 'button', onclick: async () => { try { await navigator.clipboard.writeText(text.value); toast('Copied') } catch { toast('Couldn’t copy — select the text instead') } } }, icon('copy'), 'Copy')
    return h('li', { class: `heartbeat-item ${i.urgent ? 'P0' : i.kind === 'reply' ? 'P1' : 'P2'}` },
      h('div', { class: 'heartbeat-item-head' }, h('span', { class: `pill ${i.urgent ? 'bad' : tone}` }, icon(sign), i.urgent ? `${label} today` : label), h('strong', {}, i.subject)),
      h('p', {}, i.why),
      h('p', { class: 'hint' }, [i.from, i.when && when(i.when)].filter(Boolean).join(' · ')),
      i.draft && h('details', { class: 'mail-reply', open: replyOpen.has(i.id), ontoggle: e => replyOpen[e.currentTarget.open ? 'add' : 'delete'](i.id) }, h('summary', {}, i.kind === 'waiting' ? 'A nudge, ready to look over' : 'A reply, ready to look over'),
        h('p', { class: 'hint' }, 'To: ', h('strong', {}, i.to.join(', '))), text,
        h('div', { class: 'heartbeat-item-actions' }, keep, copy),
        h('p', { class: 'hint' }, 'It’s saved as a draft. Nothing goes until you send it from Gmail.')),
      h('div', { class: 'heartbeat-item-actions' },
        i.url && h('a', { class: 'btn secondary small', href: i.url, target: '_blank', rel: 'noopener' }, icon('openOut'), 'Open in Gmail'),
        h('button', { class: 'secondary small', type: 'button', onclick: () => post(`/api/app/mail/${i.id}/close`) }, icon('check'), 'Done'),
        h('button', { class: 'secondary small', type: 'button', onclick: () => post(`/api/app/mail/${i.id}/close`) }, icon('remove'), 'Not needed')))
  }
  return h('section', { class: 'card' }, h('h2', {}, icon('email'), 'Email', mail.items.length > 0 && h('span', { class: 'day-load' }, `${mail.items.length} need${mail.items.length === 1 ? 's' : ''} you`)),
    mail.error && h('p', { class: 'alert bad', role: 'alert' }, mail.error),
    mail.items.length ? h('ul', { class: 'heartbeat-list' }, mail.items.map(item)) : h('p', { class: 'muted' }, mail.looking ? 'Reading your email. This takes a minute or two…' : mail.at ? 'Nothing needs you.' : mail.error ? '' : 'Not read yet.'),
    h('div', { class: 'heartbeat-actions' },
      h('button', { class: 'secondary small', type: 'button', disabled: mail.looking, onclick: () => post('/api/app/mail/look') }, icon('refresh'), mail.looking ? 'Reading…' : 'Look again'),
      h('button', { class: 'secondary small', type: 'button', onclick: async () => { if (await ask({ yes: 'Turn off' }, 'Stop reading your Gmail?')) post('/api/app/mail', { on: false }) } }, icon('power'), 'Turn off'),
      h('span', { class: 'hint' }, mail.at ? `Read ${when(mail.at).replace('Today, ', 'at ')}${mail.skipped ? `. Looked past ${mail.skipped} that don’t need you` : ''}.` : '')))
}

let dayShown = null             // the last one drawn, while something on it is changing

async function renderDay(token) {
  let day
  try {
    const [calendar, mail, brief] = await Promise.all([api('/api/app/day'), api('/api/app/mail').catch(() => null), api('/api/app/brief').catch(() => null)])
    day = { ...calendar, mail, brief }
  }
  catch (e) {
    if (token === renderToken) view.replaceChildren(h('div', { class: 'card' }, h('p', {}, e.message)))
    return
  }
  if (token !== renderToken) return
  // Nothing new: leave the page as it is, so what is being typed or read stays put.
  // Nor is a reply pulled away from under someone typing in it.
  if (dayShown === JSON.stringify(day) || view.querySelector('.mail-reply textarea:focus') || picking()) { pollTimer = setTimeout(() => { if (token === renderToken) renderDay(token) }, 2500); return }
  drawDay(day, token)
}

function drawDay(day, token) {
  dayShown = null
  const again = () => { if (token === renderToken) renderDay(token) }
  const act = async (path, options) => {
    try { await api(path, options); dayShown = null; again() }
    catch (e) { toast(e.message) }
  }
  const clock = iso => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  const span = (a, b) => `${clock(a)} – ${clock(b)}`

  // One suggestion: what is wrong, where it could go, and a message to send.
  const suggestion = s => {
    const [label, tone, sign] = SUGGESTION[s.kind] || ['Suggestion', '', 'tip']
    const close = status => act(`/api/app/day/suggestions/${s.id}`, { method: 'POST', body: JSON.stringify({ status }) })
    const copy = s.move?.message && h('button', { class: 'primary small', type: 'button', onclick: async () => {
      try { await navigator.clipboard.writeText(s.move.message); toast('Message copied. Paste it to them.') } catch { toast('Couldn’t copy — select the text instead') }
    } }, icon('copy'), 'Copy message')
    return h('li', { class: `heartbeat-item P${s.priority - 1}` },
      h('div', { class: 'heartbeat-item-head' }, h('span', { class: `pill ${tone}` }, icon(sign), label), h('strong', {}, s.title)),
      h('p', {}, s.why),
      s.move && h('p', { class: 'day-move' }, h('span', {}, `${when(s.move.from.start)}`), icon('arrow'), h('strong', {}, `${when(s.move.to.start).replace(/, [^,]*$/, '')}, ${span(s.move.to.start, s.move.to.end)}`)),
      s.move?.message && h('details', {}, h('summary', {}, 'The message'), h('p', { class: 'day-message' }, s.move.message)),
      h('div', { class: 'heartbeat-item-actions' }, copy,
        s.event?.url && h('a', { class: 'btn secondary small', href: s.event.url, target: '_blank', rel: 'noopener' }, icon('openOut'), 'Open in calendar'),
        h('button', { class: 'secondary small', type: 'button', onclick: () => close('done') }, icon('check'), 'Done'),
        h('button', { class: 'secondary small', type: 'button', onclick: () => close('dismissed') }, icon('remove'), 'Not needed')))
  }

  const send = async (e, button) => {
    if (!await ask({ yes: 'Send Buddy' }, `Send Buddy to “${e.title}”?\n\nIt will ask to join ${Date.parse(e.start) > Date.now() ? `at ${clock(e.start)}` : 'now'}, record and transcribe the meeting, and say so in its chat. Make sure the people in it are happy with that.`)) return
    button.disabled = true
    toast('Finding the link…')
    try {
      const rec = await api('/api/app/day/join', { method: 'POST', body: JSON.stringify({ key: e.key }) })
      toast(rec.shared ? 'Buddy is already going to that one.' : 'Buddy will be there.')
    } catch (err) { toast(err.message); button.disabled = false }
  }
  const address = h('input', { id: 'day-link', type: 'url', placeholder: 'https://…/basic.ics', autocomplete: 'off', spellcheck: 'false' })
  const connect = async (body, button) => {
    const label = [...button.childNodes]
    button.disabled = true; button.replaceChildren(icon('refresh'), 'Reading it…')
    try { await api('/api/app/day/calendars', { method: 'POST', body: JSON.stringify(body) }); toast('Connected.'); again() }
    catch (e) { problem.textContent = e.message; problem.hidden = false; button.disabled = false; button.replaceChildren(...label) }
  }
  const problem = h('p', { class: 'alert bad', hidden: true, role: 'alert' })
  const addLink = h('button', { class: 'primary small', type: 'button' }, icon('connect'), 'Connect')
  addLink.addEventListener('click', () => (address.value.trim() ? connect({ kind: 'link', address: address.value }, addLink) : address.focus()))
  const useClaude = h('button', { class: 'secondary small', type: 'button' }, icon('sparkle'), 'Use my Claude account')
  useClaude.addEventListener('click', () => connect({ kind: 'claude' }, useClaude))
  // Signing in, in Buddy's own browser window.
  const signing = day.signingIn || []
  const isOpen = signing.some(x => x.state === 'open')
  const open = site => act('/api/app/day/calendars', { method: 'POST', body: JSON.stringify({ kind: 'browser', site }) })
  const sites = [['google', 'Google Calendar'], ['outlook', 'Outlook.com'], ['office', 'Outlook (work or school)']]
  const labelOf = site => sites.find(([s]) => s === site)?.[1]
  const signInBox = day.browser && h('div', { class: 'day-signin' },
    h('p', {}, h('strong', {}, 'Sign in with Buddy’s browser')),
    signing.filter(x => x.state === 'failed').map(x => h('p', { class: 'alert bad', role: 'alert' }, x.error.includes(labelOf(x.site)) ? x.error : `${labelOf(x.site)}: ${x.error}`)),
    h('div', { class: 'heartbeat-actions' }, sites.filter(([site]) => !day.calendars.some(c => c.site === site)).map(([site, label], i) => {
      const state = signing.find(x => x.site === site)?.state
      return h('button', { class: `${state === 'open' || (!isOpen && !i) ? 'primary' : 'secondary'} small`, type: 'button', disabled: state === 'reading', onclick: () => open(site) }, icon(site === 'google' ? 'google' : 'outlook'),
        state === 'reading' ? `Reading ${label}…` : state === 'open' ? `${label}: open` : label)
    })),
    isOpen ? h('p', { class: 'alert info', role: 'status' }, `Your browser (${day.browser}) is open. Sign in there, wait until you can see your calendar, then close that window. To add another, press its button: it opens in the same window.`)
      : signing.some(x => x.state === 'reading') ? h('p', { class: 'alert info', role: 'status' }, 'Reading your calendar. This takes up to a minute…')
        : h('p', { class: 'hint' }, `It opens your default browser, ${day.browser}, as a separate one that’s only for Buddy: it can’t see your other tabs, passwords or accounts. You sign in once; after that Buddy reads the calendar in the background, and reads the events: Outlook on this computer, Google with your AI service. For a work calendar, check your employer is happy with that.`))
  const adding = h('div', { class: 'day-connect' }, signInBox,
    h(day.browser ? 'details' : 'div', {}, day.browser && h('summary', {}, 'Other ways to connect'),
    h('label', { for: 'day-link' }, h('strong', {}, 'Paste your calendar’s private link')),
    h('div', { class: 'row' }, address, addLink),
    h('details', {}, h('summary', {}, 'Where do I find it?'), h('ul', { class: 'help-list' },
      h('li', {}, h('strong', {}, 'Google: '), trail('on a computer, calendar.google.com → Settings → your calendar on the left → Integrate calendar → copy “Secret address in iCal format”.')),
      h('li', {}, h('strong', {}, 'Outlook: '), trail('outlook.com → Settings → Calendar → Shared calendars → Publish a calendar → copy the ICS link. A work calendar may have this switched off; check your employer is happy for you to connect it.')),
      h('li', {}, h('strong', {}, 'iCloud: '), 'share the calendar as a Public Calendar and copy the link.')),
      h('p', { class: 'hint' }, 'Anyone with this link can read your calendar, so treat it like a password. Buddy keeps it on this computer and never shows it again.')),
    day.canUseClaude && !day.calendars.some(c => c.kind === 'claude') && h('p', {}, trail('Or, if Google Calendar is connected to your Claude account (claude.ai → Settings → Connectors): '), useClaude)),
    problem)

  // Open before? It stays open when the page is drawn again.
  const moreOpen = Boolean(view.querySelector('.day-more')?.open)
  const hour = new Date().getHours()
  const sections = [pageHead(`Good ${hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening'}.`, day.brief?.ready ? day.brief.text : 'What’s on, what clashes, and what could move.',
    { kicker: [icon('calendar'), new Date().toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' })], cls: 'dy' }), mailCard(day.mail, { act, again })].filter(Boolean)
  if (!day.calendars.length) {
    sections.push(h('section', { class: 'card' },
      h('h2', {}, icon('addCalendar'), 'Connect your calendar'),
      h('p', {}, 'Buddy looks at the week ahead and tells you what clashes, where you have no break, and what could move and to when. It writes the message for you to send.'),
      h('p', { class: 'hint' }, 'It only reads. It never moves, accepts, declines or sends anything.'), adding))
  } else {
    const from = timePicker(day.hours.start, 'Start of your working day')
    const until = timePicker(day.hours.end, 'End of your working day')
    const keep = () => act('/api/app/day/hours', { method: 'POST', body: JSON.stringify({ start: from.value, end: until.value }) })
    from.addEventListener('change', keep); until.addEventListener('change', keep)
    const calendars = h('section', { class: 'card' }, h('h2', {}, icon('calendar'), 'Calendars'),
      h('ul', { class: 'day-calendars' }, day.calendars.map(c => h('li', {},
        h('span', {}, h('strong', {}, c.name), h('span', { class: 'hint' }, c.reading ? ' Reading…' : c.readAt ? ` Read ${when(c.readAt).replace('Today, ', 'at ')}.` : ''), c.error && h('span', { class: 'bad' }, ` ${c.error}`)),
        c.code === 'signed-out' && h('button', { class: 'primary small', type: 'button', onclick: () => open(c.site) }, icon('signIn'), 'Sign in again'),
        h('button', { class: 'secondary small', type: 'button', onclick: async () => { if (await ask({ yes: 'Remove', danger: true }, `Stop reading “${c.name}”?`)) act(`/api/app/day/calendars/${c.id}`, { method: 'DELETE' }) } }, icon('trash'), 'Remove')))),
      h('div', { class: 'heartbeat-actions' },
        h('button', { class: 'secondary small', type: 'button', disabled: day.reading, onclick: async () => { try { await api('/api/app/day/refresh', { method: 'POST', body: '{}' }) } catch (e) { toast(e.message) } again() } }, icon('refresh'), day.reading ? 'Reading…' : 'Read again'),
        h('span', { class: 'day-hours' }, 'I work from ', from, ' to ', until)),
      h('details', { class: 'day-more', open: signing.length > 0 || moreOpen }, h('summary', {}, icon('addCalendar'), 'Connect another calendar'), adding))
    // Out of the way at the bottom, unless one of them wants something.
    const wanted = day.calendars.some(c => c.error || c.code) || signing.length > 0
    if (wanted) sections.push(calendars)
    sections.push(calendarCard(day, { send }))
    sections.push(h('section', { class: 'card' }, h('h2', {}, icon('tip'), 'What I’d change'),
      day.suggestions.length ? h('ul', { class: 'heartbeat-list' }, day.suggestions.map(suggestion))
        : h('p', { class: 'muted' }, day.reading && !day.calendars.some(c => c.readAt) ? 'Reading your calendar…' : 'Nothing. Your week looks fine.'),
      day.suggestions.some(s => s.move) && h('p', { class: 'hint' }, 'Buddy can only see your calendar, so check a new time suits everyone else.')))
    if (!wanted) sections.push(calendars)
  }
  view.replaceChildren(...sections)
  if (day.reading || day.mail?.looking || signing.some(x => x.state !== 'failed')) { dayShown = JSON.stringify(day); pollTimer = setTimeout(again, 2500) }
}

// ---------------------------------------------------------------------------
// Heartbeat: what needs you, checked a few times a day (server/heartbeat.js)

const PRIORITY = {
  P0: { label: 'Today', tone: 'bad', sign: 'lightning' },
  P1: { label: 'This week', tone: 'wait', sign: 'week' },
  P2: { label: 'Good to know', tone: '', sign: 'tip' },
}
let heartAll = false            // every check shown, rather than the last few

/** The line on a heart monitor: beating when it is on, flat when it is off. */
function pulseLine(cls) {
  const NS = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(NS, 'svg')
  svg.setAttribute('viewBox', '0 0 1200 120')
  svg.setAttribute('preserveAspectRatio', 'none')
  svg.setAttribute('class', `hb-line ${cls}`)
  svg.setAttribute('aria-hidden', 'true')
  const beat = x => `H${x + 96} q12 -26 24 0 h22 l10 14 l16 -78 l20 104 l14 -40 h24 q18 -34 36 0`
  const d = cls === 'off' ? 'M0 64 H1200' : `M0 64 ${[0, 300, 600, 900].map(beat).join(' ')} H1200`
  for (const c of ['under', 'over']) {
    const path = document.createElementNS(NS, 'path')
    path.setAttribute('d', d)
    path.setAttribute('class', c)
    path.setAttribute('pathLength', '100')
    svg.append(path)
  }
  return svg
}

const sourceIcon = s => (/mail|outlook/i.test(s) ? 'email' : /chat|teams/i.test(s) ? 'chats' : /calendar/i.test(s) ? 'calendar' : 'notes')

async function renderHeartbeat(token) {
  let hb
  try { hb = await api('/api/app/heartbeat') }
  catch (e) {
    if (token === renderToken) view.replaceChildren(h('div', { class: 'card' }, h('p', {}, e.message)))
    return
  }
  if (token !== renderToken) return
  const redraw = () => { if (token === renderToken) renderHeartbeat(token) }
  const setEnabled = async enabled => {
    try { await api('/api/app/heartbeat', { method: 'POST', body: JSON.stringify({ enabled }) }); redraw() }
    catch (e) { toast(e.message) }
  }
  const runNow = async () => {
    try { await api('/api/app/heartbeat/run', { method: 'POST', body: '{}' }); toast('Checking now. This takes a minute or two.'); setTimeout(redraw, 1500) }
    catch (e) { toast(e.message) }
  }
  const mark = async (item, status, li) => {
    if (status === 'done') window.Look?.burst(li.querySelector('.hb-yes'), hb.inbox.length === 1 ? 60 : 14)
    li.classList.add('going')
    try { await api(`/api/app/heartbeat/items/${item.id}`, { method: 'POST', body: JSON.stringify({ status }) }); setTimeout(redraw, 220) }
    catch (e) { toast(e.message); li.classList.remove('going') }
  }

  const clock = t => new Date(`2000-01-01T${t.padStart(5, '0')}`).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  const times = hb.times.length > 6 ? `every hour from ${clock(hb.times[0])} to ${clock(hb.times[hb.times.length - 1])}` : `at ${hb.times.map(clock).join(', ')}`
  const of = p => hb.inbox.filter(i => i.priority === p)
  const n = hb.inbox.length, today = of('P0').length
  const button = (cls, sign, label, work, off) => h('button', { class: cls, type: 'button', onclick: work, disabled: off }, icon(sign), label)
  const stat = (value, label) => h('div', { class: 'next-stat' }, h('strong', {}, value), h('span', {}, label))

  const hero = h('section', { class: `mh hb${hb.enabled || hb.running ? ' live' : ''}`, 'aria-live': 'polite' },
    h('div', { class: 'mh-top' },
      h('p', { class: 'mh-status' }, hb.enabled || hb.running ? h('span', { class: 'next-dot', 'aria-hidden': 'true' }) : icon('power'), hb.running ? 'Checking now' : hb.enabled ? 'On' : 'Off'),
      h('h1', {}, hb.running && !n ? 'Taking your pulse…' : n ? `${n} thing${n === 1 ? '' : 's'} need${n === 1 ? 's' : ''} you` : hb.lastRun ? 'All clear' : 'Heartbeat'),
      h('p', { class: 'mh-meta' },
        hb.lastRun && h('span', {}, icon('clock'), `Checked ${when(hb.lastRun).replace('Today, ', 'today at ')}`), hb.nextRun && h('span', {}, icon('next'), `Next ${when(hb.nextRun).replace('Today, ', 'today at ')}`),
        !hb.lastRun && h('span', {}, 'It looks through your work while you get on with it, and brings you only what needs you.'))),
    h('div', { class: 'hb-right' },
      h('div', { class: 'hb-stats' }, stat(today, 'today'), stat(of('P1').length, 'this week'), stat(hb.recentlyClosed?.length || 0, 'cleared')),
      h('div', { class: 'mh-acts' },
        !hb.enabled && button('mh-main', 'power', 'Turn on', () => setEnabled(true)),
        button(hb.enabled ? 'mh-main' : 'mh-quiet', 'refresh', hb.running ? 'Checking…' : 'Check now', runNow, hb.running),
        hb.enabled && button('mh-quiet', 'power', 'Turn off', () => setEnabled(false)))),
    pulseLine(hb.running ? 'fast' : hb.enabled ? 'on' : 'off'))

  const dots = c => { const k = { high: 3, medium: 2, low: 1 }[String(c).toLowerCase()] || 0; return k > 0 && h('span', { class: 'hb-sure', title: `${c} confidence`, role: 'img', 'aria-label': `${c} confidence` }, [1, 2, 3].map(i => h('i', { class: i <= k ? 'on' : null }))) }
  const item = i => {
    const li = h('li', { class: `hb-item ${i.priority}` },
      h('span', { class: 'hb-sign', 'aria-hidden': 'true' }, icon(sourceIcon(i.source || ''))),
      h('div', { class: 'hb-body' },
        h('strong', {}, i.title),
        i.detail && h('p', {}, i.detail),
        i.nextStep && h('p', { class: 'hb-next' }, icon('arrow'), h('span', {}, i.nextStep)),
        h('p', { class: 'hb-from' }, [i.source, when(i.createdAt)].filter(Boolean).join(' · '), dots(i.confidence))),
      h('div', { class: 'hb-acts' },
        h('button', { class: 'hb-yes', type: 'button', title: 'Done', 'aria-label': `Done: ${i.title}`, onclick: () => mark(i, 'done', li) }, icon('check')),
        h('button', { class: 'hb-no', type: 'button', title: 'Not needed', 'aria-label': `Not needed: ${i.title}`, onclick: () => mark(i, 'dismissed', li) }, icon('remove'))))
    return li
  }
  const card = (cls, sign, title, ...inside) => h('section', { class: `nt ${cls}` }, h('h2', {}, h('span', { class: 'nt-sign' }, icon(sign)), title), ...inside)

  const main = n
    ? Object.keys(PRIORITY).filter(p => of(p).length).map(p => {
      const c = card(`hb-group ${p}`, PRIORITY[p].sign, PRIORITY[p].label, h('ul', { class: 'hb-list' }, of(p).map(item)))
      c.querySelector('h2').append(h('span', { class: 'nt-count' }, of(p).length))
      return c
    })
    : [h('section', { class: 'nt nt-none' }, icon('heartbeat'), h('h3', {}, hb.lastRun ? 'Nothing waiting on you' : 'Nothing yet'), h('p', {}, hb.lastRun ? 'Enjoy it.' : 'Turn Heartbeat on, or check now.'))]

  // What it can see, if that is not everything.
  if (!hb.connected) main.push(h('section', { class: 'nt hb-connect' }, h('span', { class: 'nt-sign' }, icon('microsoft')),
    h('div', {}, h('h3', {}, authState?.configured ? 'Let it read your Outlook and Teams' : (hb.reads?.gmail || hb.reads?.calendar) ? `It reads your meetings${hb.reads.gmail ? ', Gmail' : ''}${hb.reads.calendar ? ' and calendar' : ''}` : 'It only sees Buddy’s own meetings for now'),
      h('p', {}, authState?.configured ? 'Microsoft asks you to allow reading, not sending, your mail, calendar and chats.'
        : [(!hb.reads?.gmail || !hb.reads?.calendar) ? `Switch on ${[!hb.reads?.gmail && 'Email', !hb.reads?.calendar && 'a calendar'].filter(Boolean).join(' and ')} on My day and Heartbeat reads ${!hb.reads?.gmail && !hb.reads?.calendar ? 'them' : 'it'} too. ` : '', 'Outlook mail and Teams chats need Microsoft sign-in, set up in the setup file. Help says how.'])),
    authState?.configured
      ? h('a', { class: 'btn primary small', href: `/api/auth/login?scope=work&returnTo=${encodeURIComponent('/#/heartbeat')}` }, icon('connect'), 'Connect')
      : (!hb.reads?.gmail || !hb.reads?.calendar) ? h('a', { class: 'btn primary small', href: '#/day' }, icon('calendar'), 'My day') : h('a', { class: 'btn secondary small', href: '#/help' }, icon('help'), 'Help')))

  const said = c => [
    c.error && h('p', { class: 'bad' }, `It didn’t finish: ${c.error}`),
    (c.reflection || c.checked) && h('p', {}, c.reflection || c.checked),
    c.quiet && h('p', {}, c.quiet),
    c.unreachable && h('p', { class: 'hint' }, `Couldn’t see: ${c.unreachable}`),
  ].filter(Boolean)
  const shown = heartAll ? hb.checkpoints : hb.checkpoints.slice(0, 4)
  const side = [
    hb.checkpoints.length > 0 && card('hb-log', 'clock', 'Recent checks',
      h('div', { class: 'nt-topics' }, shown.map(c => h('div', { class: c.error ? 'bad' : c.added ? 'new' : null },
        h('h3', {}, c.kind === 'reflection' ? 'Nightly reflection' : c.reason === 'asked' ? 'Checked when asked' : 'Scheduled check', c.added > 0 && h('span', { class: 'pill ok' }, `${c.added} new`)),
        h('p', { class: 'hb-at' }, when(c.at)), said(c)))),
      hb.checkpoints.length > 4 && h('button', { class: 'secondary small', type: 'button', onclick: () => { heartAll = !heartAll; redraw() } }, icon(heartAll ? 'previous' : 'plus'), heartAll ? 'Show fewer' : `Show all ${hb.checkpoints.length}`)),
    hb.preferences.length > 0 && card('hb-learned', 'learned', 'What it has learned', h('ul', { class: 'nt-list' }, hb.preferences.map(p => h('li', {}, p)))),
    hb.recentlyClosed?.length > 0 && card('hb-closed', 'done', 'Cleared', h('ul', {}, hb.recentlyClosed.slice(0, 6).map(i => h('li', {}, icon(i.status === 'done' ? 'check' : 'remove'), h('span', {}, i.title))))),
    card('hb-how', 'info', 'How it works',
      h('p', {}, 'It checks ', h('strong', {}, times), ' on weekdays: new mail, what you sent, the next two days of your calendar, recent Teams chats and your meetings’ notes. For anything due today, the robot walks over.'),
      h('p', {}, 'It only reads. It never sends, accepts or deletes anything. What it reads goes to the AI service in your setup file, and only when something is new.')),
  ].filter(Boolean)

  view.replaceChildren(hero, h('div', { class: 'nt-grid' }, h('div', {}, main), h('div', {}, side)))
  if (hb.running) pollTimer = setTimeout(redraw, 5000)
}

// ---------------------------------------------------------------------------
// Help: how to use it, and how to set it up

/** A setting in the setup file: its name, and what it is for. */
function setupRow(key, what, example) {
  return h('tr', {}, h('td', {}, h('code', {}, key)), h('td', {}, what, example ? h('div', { class: 'hint' }, 'For example: ', h('code', {}, example)) : null))
}

/** One tab of Help: [id, icon, title, what's in it]. */
function helpSection(id, iconName, title, ...body) {
  return [id, iconName, title, h('section', { class: 'card help-section', 'aria-labelledby': `help-${id}-title` },
    h('h2', { id: `help-${id}-title` }, icon(iconName), title), ...body)]
}

const steps = (...items) => h('ol', { class: 'help-steps' }, items.map(i => h('li', {}, i)))
const bullets = (...items) => h('ul', { class: 'help-list' }, items.filter(Boolean).map(i => h('li', {}, i)))

/**
 * Help: who does each job and where what it needs goes, from the services
 * actually in use, so it can't say one thing while Buddy does another.
 */
function whoDoesWhat(s, place) {
  const stays = new Set(['local-whisper', 'kokoro', 'windows', 'ollama'])
  const names = { 'local-whisper': 'Whisper', 'azure-speech': 'Azure AI Speech', 'azure-openai': 'Azure OpenAI', openai: 'OpenAI',
    'claude-cli': 'Claude, on your Claude account', anthropic: 'Claude', ollama: 'Ollama', kokoro: 'Kokoro', windows: 'Windows voices' }
  const to = id => id.startsWith('azure') ? 'Azure' : id === 'openai' ? 'OpenAI' : 'Claude'
  const row = (job, id, what, backups = []) => h('tr', {},
    h('td', {}, job),
    h('td', {}, h('strong', {}, id ? names[id] || id : 'Nothing set up'),
      backups.length > 0 && h('div', { class: 'hint' }, `If it fails: ${backups.map(b => names[b] || b).join(', then ')}`)),
    h('td', {}, !id ? '' : stays.has(id) ? h('span', { class: 'stays' }, icon('check'), 'Nothing') : `${what} to ${to(id)}`))
  const writers = s.summary.fallback ? s.summary.options.filter(o => o.available && o.id !== s.summary.using && (o.id !== 'ollama' || s.summary.ollamaModel)).map(o => o.id) : []
  const live = s.voice.realtime?.on
  return h('div', { class: 'help-table-wrap' }, h('table', { class: 'help-table who-does' },
    h('thead', {}, h('tr', {}, h('th', {}, 'Job'), h('th', {}, 'Done by'), h('th', {}, 'What leaves ', place))),
    h('tbody', {},
      row('Turning speech into text', s.transcription.using, 'The audio goes'),
      row('Writing notes and answering you', s.summary.using, 'The words go', s.summary.using ? writers : []),
      row('Buddy’s voice', s.voice.using, 'What it says goes', s.voice.backups),
      live && h('tr', {}, h('td', {}, 'Talking in meetings'), h('td', {}, h('strong', {}, 'Azure OpenAI Realtime')),
        h('td', {}, 'The meeting’s sound goes to Azure, in meetings where Talk back is on')),
      row('Looking at screens', s.vision, 'The picture goes'))))
}

async function renderHelp(token) {
  const [status, services] = await Promise.all([api('/api/app/status'), api('/api/app/settings')].map(p => p.catch(() => null)))  // shown without
  if (token !== renderToken) return
  const desktop = status?.launcher === 'process'
  const folder = desktop ? '%APPDATA%\\Buddy' : 'the server’s recordings folder'

  const pages = [
    helpSection('start', 'lightning', 'Getting started',
      steps(
        h('span', {}, h('strong', {}, 'Install Buddy. '), 'Run ', h('code', {}, 'Buddy Setup.exe'), '. Windows may say it “protected your PC” because the app isn’t signed yet: choose ', h('strong', {}, 'More info'), ', then ', h('strong', {}, 'Run anyway'), '.'),
        h('span', {}, h('strong', {}, 'Sign in to Claude Code. '), 'Buddy writes the notes and answers you with your own Claude account, through Claude Code (claude.ai/code). Install it and sign in once; Buddy finds it by itself. Speech to text and Buddy’s voice are built in. If your team uses its own AI services, whoever looks after Buddy sends you a setup file: load it from the tray icon (', h('strong', {}, 'Load setup file…'), ').'),
        h('span', {}, h('strong', {}, 'Check Microsoft Edge is installed. '), 'Buddy joins meetings through Edge, which comes with Windows.'),
      ),
      h('p', {}, 'Buddy runs on your own computer. Closing the window keeps it running in the tray (near the clock) so Buddy can stay in its meetings; quit it from the tray icon. It starts with Windows, so Buddy joins scheduled meetings even when you haven’t opened it. Your computer needs to stay on and connected while Buddy is in a meeting; Buddy stops it going to sleep.')),

    helpSection('send', 'send', 'Sending Buddy',
      steps(
        h('span', {}, 'Paste the meeting link (Teams, Google Meet or Zoom). For Teams and Zoom you can paste the ', h('strong', {}, 'meeting ID'), ' from the invite instead, with its ', h('strong', {}, 'passcode'), '.'),
        h('span', {}, 'Choose the name people will see, and preview how Buddy looks on camera.'),
        h('span', {}, 'Tick the box to confirm everyone in the meeting knows it will be recorded.'),
        h('span', {}, 'Press ', h('strong', {}, 'Join now'), ', or ', h('strong', {}, 'Schedule for later'), ' and pick a time.'),
        h('span', {}, 'In the meeting, ', h('strong', {}, 'let it in from the lobby'), '. It appears within about half a minute, as a guest with the name you chose.'),
      ),
      bullets(
        h('span', {}, h('strong', {}, 'Talk back. '), 'On: it says hello, and answers out loud when someone says its name (“Buddy, note that Priya sends the deck by Friday”). Off: it listens and takes notes without speaking, best for meetings you won’t be in yourself, and cheaper.'),
        desktop && h('span', {}, h('strong', {}, 'On a call already? '), 'When you’re on a Teams, Meet or Zoom call on this computer, Buddy asks whether to join, with a Windows notification and a bar at the top of this window. ', h('strong', {}, 'Check for calls in progress'), ', on Meetings and in the tray menu, looks straight away. If the call is in your calendar it knows the link; if not, paste it. To tell, it asks Windows which app is using the microphone and reads the titles of call windows: it doesn’t listen, and none of it leaves this computer. Turn it off in the tray menu, under Alerts.'),
        desktop && h('span', {}, h('strong', {}, 'Calls with no link. '), 'For a one-to-one, or a call someone just started, press ', h('strong', {}, 'Take notes from here'), '. Buddy records your microphone and what this computer plays, and writes it up like any meeting, with what was said marked You or Others. Nobody else on the call can see that, so ask them first. It hears you even when you’re muted in the call, and stops when the call ends or you press Stop.'),
        h('span', {}, h('strong', {}, 'Several meetings. '), 'Use ', h('strong', {}, 'Add another meeting'), ' to send Buddy to more than one at once.'),
      )),

    helpSection('platforms', 'meetings', 'Teams, Google Meet and Zoom',
      h('p', {}, 'Buddy joins meetings as a guest, the way someone clicking the invite link would, and waits in the lobby until someone lets it in. Here is what to do on each platform.'),

      h('h3', {}, 'Microsoft Teams'),
      steps(
        h('span', {}, h('strong', {}, 'Get the link. '), 'In Teams, open ', h('strong', {}, 'Calendar'), ', open the meeting and copy its join link. Or, once in the meeting, open ', h('strong', {}, 'People'), ', then ', h('strong', {}, 'Share invite'), trail(' → '), h('strong', {}, 'Copy meeting link'), '. For an instant meeting: ', h('strong', {}, trail('Calendar → Meet now → Get a link to share')), '.'),
        h('span', {}, h('strong', {}, 'Or use the meeting ID. '), 'Paste the ', h('strong', {}, 'Meeting ID'), ' from the invite (12–15 digits) and its ', h('strong', {}, 'Passcode'), ' instead of the link. A link that already ends in ', h('code', {}, '?p=…'), ' carries its passcode: leave the passcode box empty.'),
        h('span', {}, h('strong', {}, 'Let it in. '), 'In the meeting, open ', h('strong', {}, 'People'), ': Buddy shows under ', h('strong', {}, 'Waiting in lobby'), '. Press ', h('strong', {}, 'Admit'), '. To skip the lobby every time, set ', h('strong', {}, trail('Meeting options → Who can bypass the lobby')), ' to Everyone.'),
      ),
      h('p', { class: 'hint' }, trail('Needs: anonymous users allowed to join meetings (Teams admin centre → Meetings → Meeting policies → “Anonymous users can join a meeting”). For meetings run by another organisation, their setting applies. Don’t paste a chat link ('), h('code', {}, '/l/chat/…'), '): that is a conversation, not a meeting. Tested in real Teams meetings.'),

      h('h3', {}, 'Google Meet'),
      steps(
        h('span', {}, h('strong', {}, 'Get the link. '), 'Copy the ', h('code', {}, 'meet.google.com/abc-defg-hij'), ' link from the calendar invite, or in the meeting from ', h('strong', {}, 'Meeting details'), trail(' (the ⓘ button) → '), h('strong', {}, 'Copy joining info'), '.'),
        h('span', {}, h('strong', {}, 'Let it in. '), 'Buddy asks to join. The host gets a pop-up: press ', h('strong', {}, 'Admit'), ', or ', h('strong', {}, 'View all'), ' then Admit.'),
      ),
      h('p', { class: 'hint' }, 'Needs: the meeting’s access set so guests can ask to join (in the meeting, ', h('strong', {}, trail('Host controls → Meeting access')), trail(': Open or Trusted). A Restricted meeting turns guests away. Google Meet joining is written but not yet tested in a real meeting: if Buddy doesn’t appear, its log (meeting page → Technical details) says what it saw.')),

      h('h3', {}, 'Zoom'),
      steps(
        h('span', {}, h('strong', {}, 'Get the link. '), 'Copy the ', h('code', {}, 'zoom.us/j/…'), ' link from the invite, or in the meeting from ', h('strong', {}, trail('Participants → Invite → Copy invite link')), '.'),
        h('span', {}, h('strong', {}, 'Or use the meeting ID. '), 'Paste the ', h('strong', {}, 'Meeting ID'), ' (9–11 digits) and its ', h('strong', {}, 'Passcode'), '. A link with ', h('code', {}, '?pwd=…'), ' already carries the passcode.'),
        h('span', {}, h('strong', {}, 'Let it in. '), 'If the meeting has a waiting room, open ', h('strong', {}, 'Participants'), ' and press ', h('strong', {}, 'Admit'), ' next to Buddy.'),
      ),
      h('p', { class: 'hint' }, 'Needs: joining from a web browser allowed, and guests without a Zoom sign-in allowed (Zoom web settings: “Only authenticated users can join meetings” off; the browser join link on). Buddy joins through Zoom’s web client. Zoom joining is written but not yet tested in a real meeting: if Buddy doesn’t appear, check its log.'),
    ),

    helpSection('during', 'notes', 'During and after the meeting',
      bullets(
        h('span', {}, 'Open the meeting from ', h('strong', {}, 'Meetings'), ' to follow along: the transcript fills in as people talk, about half a minute behind.'),
        h('span', {}, 'Press ', h('strong', {}, 'Stop'), ' to make it leave. It also leaves by itself when the meeting ends.'),
        h('span', {}, 'A minute or so after it leaves, the ', h('strong', {}, 'Notes'), ' tab has a summary, decisions and action items. Copy or download them from there.'),
        h('span', {}, h('strong', {}, 'It asks first. '), 'When it’s let in, Buddy asks whether everyone is happy to be recorded: out loud if it’s talking in that meeting, and in the chat either way. Anyone can say or type ', h('strong', {}, '“Buddy, please leave the meeting”'), ' at any time and it goes. In the first 5 minutes that means nothing is kept; after that, the notes up to then are.'),
        h('span', {}, h('strong', {}, 'You share the notes. '), 'Buddy never sends them to anyone by itself. When they’re written you get a notification: press ', h('strong', {}, 'Check and share'), ' to see exactly what people would get, change anything, leave parts out, and share it or keep it to yourself.'),
        h('span', {}, 'What people write in the meeting’s chat is read as the meeting goes and included in the notes; it’s on the ', h('strong', {}, 'Chat'), ' tab.'),
        h('span', {}, 'What’s shared on screen (slides, documents) is read each time it changes and included in the notes, under “What was shown”; the pictures are on the ', h('strong', {}, 'Screen'), ' tab. When it talks back, you can ask it about what’s on screen. Turn this off in Settings.'),
      )),

    ...(desktop ? [helpSection('talk', 'voice', 'Talking to Buddy',
      h('p', {}, 'The robot on your desktop is also an assistant you can talk to. It answers out loud, using the AI service in your setup file, and can do things on your computer.'),
      bullets(
        h('span', {}, h('strong', {}, 'Ctrl+Alt+B'), ', from anywhere: the robot walks on and listens. Say what you want; it knows when you have finished, or press Ctrl+Alt+B again to send it early.'),
        h('span', {}, h('strong', {}, 'Click the robot'), ' whenever it is on screen, or press ', h('strong', {}, 'Ask again'), ' after an answer.'),
        h('span', {}, h('strong', {}, 'Type to it'), ' in the box at the bottom of its speech bubble, and press Enter. It answers the same way, out loud and in the bubble, and can do everything below.'),
        h('span', {}, h('strong', {}, '“Hey Buddy”'), ', hands-free: switch on ', h('strong', {}, 'Listen for “Hey Buddy”'), ' from the tray icon, under Robot companion. Only what follows its name is for it. It is off by default: while it is on, the microphone stays open and each sentence it hears is turned into text to check for its name', services?.transcription.using === 'local-whisper' ? ', on this computer' : ' (a few cents an hour)', '. It pauses while Buddy is recording one of your meetings.'),
      ),
      h('div', { class: 'help-table-wrap' }, h('table', { class: 'help-table' },
        h('thead', {}, h('tr', {}, h('th', {}, 'Say'), h('th', {}, 'What it does'))),
        h('tbody', {}, [
          ['“Take a screenshot”', 'Saves the screen you are working on to Pictures\\Buddy and copies it, ready to paste. The robot is never in it.'],
          ['“Record my screen” … “Stop recording”', 'Saves a video (no sound) to Videos\\Buddy and opens the folder. It stops by itself after an hour; Stop screen recording is also in the tray menu.'],
          ['“What’s this error on my screen?”', 'Looks at your screen and explains.'],
          ['“What did we decide this morning?”', 'Answers from your meetings’ notes. If it isn’t in them, it says so.'],
          ['“Join the meeting I copied at 3pm, notes only”', 'Sends Buddy to the Teams, Meet or Zoom link on your clipboard, now or at that time.'],
          ['“Stop the meeting”', 'Makes Buddy leave the meeting it is in and write the notes.'],
          ['“Remind me in 20 minutes to call Alex”', 'The robot comes back then with the reminder.'],
          ['“Pause water reminders for an hour”', 'Pauses that wellbeing reminder (or all of them).'],
          ['“Check Google News” / “Any news about the All Blacks?”', 'Reads the latest headlines from Google News and tells you the main stories.'],
          ['“What’s the weather in Auckland tomorrow?”', 'Searches the web, reads the top results, and answers with where it found it. “Open the first one” opens a result in your browser.'],
          ['“Find the budget spreadsheet I worked on last month” / “Which documents mention Harbour Street?”', 'Searches your files, by name and by what is inside them, and shows the best ten, numbered.'],
          ['“Summarise the second one” / “When does the lease in number 3 end?”', 'Reads up to three of the files it found and answers from them.'],
          ['“Open the first one” / “Show me where it is”', 'Opens the file in its own app, or shows it in its folder.'],
          ['Anything else', 'Answered briefly by the AI in your setup file, looked up on the web when it needs to be.'],
        ].map(([say, does]) => h('tr', {}, h('td', {}, say), h('td', {}, does)))))),
      h('h3', {}, 'Your files'),
      bullets(
        h('span', {}, h('strong', {}, 'How it searches: '), 'with the Windows Search index (the one the Start menu uses), so it finds words inside documents in about a second. If Windows indexing is off, it matches file names in Desktop, Documents, Downloads and OneDrive.'),
        h('span', {}, h('strong', {}, 'What it can read: '), 'Word, Excel and PowerPoint files, PDFs and text files. Pictures are read by an AI that can see images. Old .doc, .xls and .ppt files, and scanned PDFs, have no text it can read: save them in the new format first.'),
        h('span', {}, h('strong', {}, 'Where it looks: '), 'only your own user folder, OneDrive included. It never lists, reads or opens app data, hidden folders, or files that may hold keys or passwords (such as .env, .pem and .kdbx files, or names with “password”, “credential” or “secret”). Programs and scripts are shown in their folder, never run.'),
        h('span', {}, h('strong', {}, 'Where the text goes: '), 'a file it reads goes to the AI in your setup file, the same one that writes your notes (about 24,000 characters at most; a long file is answered from its first part). With Ollama it never leaves your computer.'),
      ),
      h('p', { class: 'hint' }, 'What you say is sent to the transcription service and the AI in your setup file, the same ones that write the meeting notes. Only a Teams, Meet or Zoom link is ever read from your clipboard.'))] : []),

    helpSection('day', 'week', 'My day: your calendar, with an assistant’s eye',
      h('p', {}, 'Connect a calendar on the ', h('a', { href: '#/day' }, 'My day'), ' page: sign in once in Buddy’s own browser window, or paste the calendar’s private link. Buddy looks at the next week and points out meetings that clash, days with no break or lunch, and invitations you haven’t answered. Where something could move, it finds a time that’s free for you and writes the message.'),
      bullets(
        h('span', {}, h('strong', {}, 'It only reads. '), 'Buddy never moves, accepts or declines a meeting, and never sends the message: you copy it and send it yourself.'),
        h('span', {}, h('strong', {}, 'It sees only your calendar. '), 'A new time is free for you, but check that it suits everyone else.'),
        h('span', {}, h('strong', {}, 'Plan ahead. '), 'Press Month for up to three months of your calendar: the darker the day, the fuller it is. Looking ahead, underneath, shows how heavy each week is, your best clear stretches, clashes to sort out, and what takes up your time.'),
        h('span', {}, h('strong', {}, 'Ask it. '), '“What’s my busiest week?”, “What’s my day like?”, “Do I have any clashes?”, “When am I free tomorrow?”, “What should I move?”'),
        h('span', {}, h('strong', {}, 'Where it goes. '), 'The suggestions are worked out on this computer. When you ask Buddy about your day, the next three working days and a summary of the weeks after them go to the AI that answers you. Outlook’s page is read on this computer, and the only thing Buddy presses there is the arrow to the next month; Google’s goes to your AI service to pick out the events. Connecting through Claude reads the calendar with your own Claude account.'))),
    helpSection('email', 'email', 'Email: what needs an answer',
      h('p', {}, 'On ', h('a', { href: '#/day' }, 'My day'), ', press Read my Gmail. Every few hours from 7am to 8pm, Buddy looks at the last week of your inbox and lists what needs you: people waiting for a reply, things you asked that nobody has answered, and things to do. Each reply is written for you, in your style, to look over and change.'),
      bullets(
        h('span', {}, h('strong', {}, 'It never sends. '), 'Save to Gmail drafts puts the reply in your drafts, word for word as you see it, to the people it shows. You send it from Gmail.'),
        h('span', {}, h('strong', {}, 'Ask it. '), '“What’s in my inbox?”, “Who’s waiting on me?”, “Check my email.”'),
        h('span', {}, h('strong', {}, 'It tells you. '), trail('You get a Windows notification when an email needs an answer, when two meetings clash, and five minutes before a meeting in your calendar. While you’re in a meeting, only the next one. Change it from the tray icon → Robot companion → Email and calendar alerts.')),
        h('span', {}, h('strong', {}, 'Where it goes. '), 'It reads through the Gmail connection on your own Claude account, so the emails it opens go to Claude. Buddy keeps them in memory only, not on disk.'),
        h('span', {}, h('strong', {}, 'The morning brief. '), 'On weekday mornings a Windows notification says how many meetings you have, when the first is, whether any clash, and how many emails need you. Numbers and times only, so it’s fine on a shared screen.'))),
    helpSection('heartbeat', 'heartbeat', 'Heartbeat: what needs you',
      h('p', {}, 'Heartbeat checks your work in the background, every hour from 7am to 6pm on weekdays, and keeps a list on the ', h('a', { href: '#/heartbeat' }, 'Heartbeat'), ' page: P0 for today, P1 for this week, P2 good to know. Each has where it came from, how sure it is, and one next step. For a P0 the robot walks over.'),
      bullets(
        h('span', {}, h('strong', {}, 'Switch it on '), 'on the Heartbeat page, or press Check now. It is off until you do.'),
        h('span', {}, h('strong', {}, 'Talk to it: '), 'ask the robot “what needs me today?”, “check my stuff”, or “I’ve done the lease one”. After a check it comes back and tells you what it found.'),
        h('span', {}, h('strong', {}, 'What it reads: '), 'your meetings’ notes in Buddy, and, once you press ', h('strong', {}, 'Connect Outlook and Teams'), ', new mail, the mail you sent (to see what you already answered), the next two days of your calendar and your recent Teams chats.'),
        h('span', {}, h('strong', {}, 'It only reads. '), 'Buddy never sends, replies, accepts or deletes anything for Heartbeat: the code only reads, and the AI only writes the list.'),
        h('span', {}, h('strong', {}, 'Done or Not needed '), 'clears an item. Each night it looks back at what you finished and what you turned down, and ranks the rest to match.'),
        h('span', {}, h('strong', {}, 'Where it goes: '), 'what it reads is sent to the AI in your setup file, like your meeting notes. With Claude Code it runs on your own Claude subscription; with Ollama nothing leaves the computer.'),
      ),
      h('p', { class: 'hint' }, 'Reading mail, the calendar and chats needs Microsoft sign-in (MS_CLIENT_ID), with the delegated permissions Mail.Read, Calendars.Read and Chat.Read on the app registration.')),

    helpSection('settings', 'settings', 'Settings',
      h('p', {}, 'Settings choose which services do the work. They apply to every meeting from now on.'),
      bullets(
        h('span', {}, h('strong', {}, 'What it costs: '), 'an estimate per meeting-hour, from the choices below. Every (i) explains its option.'),
        h('span', {}, h('strong', {}, 'Who writes the transcript: '), desktop ? 'Whisper, on this computer, unless you choose another. ' : '', 'Only services that are set up can be chosen.'),
        h('span', {}, h('strong', {}, 'Who writes the notes: '), 'Claude, or another service that is set up. If one fails, the others are tried.'),
        h('span', {}, h('strong', {}, 'Talking back: '), 'on or off by default, the voice, and how much of the meeting it remembers when it answers.'),
        h('span', {}, h('strong', {}, 'One Buddy per meeting: '), 'sending Buddy to a meeting it’s already in opens that one instead.'),
        h('span', {}, h('strong', {}, 'Connections: '), 'places Buddy can look things up for you: your AI gateway, Zapier or any MCP server. Add its address and key, then ask, by talking to the robot: “what’s our refund policy?” It only looks; it never uses anything that could change or send something. It’s for your own questions until you switch on Use it in meetings, as anyone there can ask and everyone hears the answer. What it finds goes to your AI service.'),
        h('span', {}, h('strong', {}, 'In meetings: '), 'whether it reads what’s shared on screen, and whether it asks you to share the notes afterwards.'),
        h('span', {}, h('strong', {}, 'Where meetings are kept: '), 'Buddy’s own folder, or OneDrive, Dropbox, Google Drive or any folder you choose. Everything moves there, audio included, and the app for that service backs it up.'),
      )),

    helpSection('setup', 'key', 'What Buddy needs (for whoever sets it up)',
      desktop && h('p', {}, h('strong', {}, 'On this computer, Buddy needs no keys. '), 'Whisper and Kokoro are built in, and Claude Code, signed in, writes the notes. Everything below is only for a team that wants its own AI services.'),
      h('p', {}, desktop ? 'Those go in a ' : 'Buddy needs one ', h('strong', {}, 'setup file'), ' with the keys for the AI services it uses: a plain text file, one setting per line, like ', h('code', {}, 'AZURE_SPEECH_REGION=westus2'), '. Each person loads it once from the tray icon (', h('strong', {}, 'Load setup file…'), '); Buddy keeps a copy in ', h('code', {}, desktop ? '%APPDATA%\\Buddy\\notetaker.env' : 'server/.env'), '. ',
        h('strong', {}, 'It contains keys: '), 'send it to people directly (not to a group or channel), and make a new one if a key changes.'),

      ...(desktop ? [
        h('h3', {}, 'Built in, free'),
        bullets(
          h('span', {}, h('strong', {}, 'Whisper '), 'writes the transcripts and hears you when you talk to the robot, on this computer. No key, and the audio never leaves the computer. It starts when first needed and stops after ten quiet minutes.'),
          h('span', {}, h('strong', {}, 'Kokoro '), 'is the speaking voice, for the robot and for Buddy in meetings: natural, with 28 voices to choose from in Settings. Also on this computer, and free.'),
          h('span', {}, 'They are used before any paid service, unless Settings chooses another.'),
        ),
      ] : []),

      h('h3', {}, 'Required'),
      h('div', { class: 'help-table-wrap' }, h('table', { class: 'help-table' },
        h('thead', {}, h('tr', {}, h('th', {}, 'Setting'), h('th', {}, 'What it is for, and without it'))),
        h('tbody', {},
          ...(desktop ? [] : [setupRow('TRANSCRIBE_PROVIDER, AZURE_SPEECH_KEY, AZURE_SPEECH_REGION', trail('The transcript (speech to text), from Azure AI Speech: the key and region of your Speech resource (Azure portal → the resource → Keys and Endpoint). Without it: meetings are recorded but there is no transcript or notes. OpenAI (OPENAI_API_KEY) or a Whisper server (WHISPER_URL) also work.'), 'azure-speech, westus2')]),
          setupRow('SUMMARY_PROVIDER, AZURE_OPENAI_ENDPOINT, AZURE_OPENAI_API_KEY, AZURE_OPENAI_CHAT_DEPLOYMENT', `The notes, and Buddy’s answers when you talk or type to it. ${desktop ? 'Free: a signed-in Claude Code on this computer (no settings needed), or Ollama. With keys: ' : ''}Azure OpenAI (the endpoint, key and the name of the chat model deployment), Claude (ANTHROPIC_API_KEY) or OpenAI. Without any of them: ${desktop ? 'transcripts, but ' : ''}no notes, and the robot cannot answer.`, 'azure-openai'),
        ))),

      h('h3', {}, 'Optional'),
      h('div', { class: 'help-table-wrap' }, h('table', { class: 'help-table' },
        h('thead', {}, h('tr', {}, h('th', {}, 'Setting'), h('th', {}, 'What it adds'))),
        h('tbody', {},
          setupRow('AZURE_REALTIME_ENDPOINT, AZURE_REALTIME_API_KEY, AZURE_REALTIME_DEPLOYMENT', 'Talking back in meetings in about a second, with an Azure OpenAI realtime deployment (in a region that offers it, such as East US 2). Without it, talking back takes 3 seconds or more.', 'gpt-realtime'),
          setupRow('AZURE_SPEECH_KEY, AZURE_SPEECH_REGION', desktop ? 'Azure’s transcripts and voices instead of the built-in ones (choose them in Settings). Better at telling speakers apart; charged per hour.' : 'Gives Buddy a natural voice. Without it, the robotic Windows voice is used.'),
          setupRow('A model that can read images', 'Reading shared screens and “what’s on my screen?”: Claude Code, or Claude (ANTHROPIC_API_KEY), OpenAI or Azure OpenAI. Ollama cannot read images.'),
          setupRow('MS_CLIENT_ID, MS_TENANT_ID', 'Microsoft sign-in: people sign in with their work account, can import Teams chats, and the notes are posted in the meeting chat even when the organiser ends the meeting for everyone. Needs an app registration in Entra (see GUIDE.md in Buddy’s repository).'),
          setupRow('ALLOWED_USERS, ADMIN_EMAILS', 'With sign-in: the only people who may sign in, and who may change Settings (emails, comma-separated).'),
          setupRow('DATA_KEY', 'Encrypts the stored Microsoft sign-in token: 32 random bytes, base64. Never change it once set.'),
          setupRow('NEWS_REGION, NOTES_TIMEZONE', 'The country for news, and the time zone for dates in the notes. Otherwise taken from this computer’s time zone.', 'NZ'),
          setupRow('BOT_MAX_CONCURRENT, BOT_MAX_MINUTES, BOT_ADMIT_TIMEOUT_S', 'Limits: meetings at once on this computer, the longest meeting (default 240 minutes), and how long to wait in a lobby (default 300 seconds).', '3'),
        ))),
      h('p', { class: 'hint' }, 'News and web look-ups need no keys.'),

      h('h3', {}, 'What Buddy finds by itself'),
      h('p', {}, 'Each time it starts, Buddy checks which services are available and uses the best of them; ', h('strong', {}, 'Settings'), ' shows each as Ready or Not set up.'),
      bullets(
        h('span', {}, h('strong', {}, 'Claude Code '), 'is found automatically: if it is installed and signed in on this computer, Buddy can use it with that person’s own Claude login, no key needed. The Claude desktop chat app on its own does not count.'),
        h('span', {}, h('strong', {}, 'Services with keys '), '(Azure Speech, Azure OpenAI, OpenAI, Claude API, Azure Realtime) are used as soon as their keys are in the setup file.'),
        h('span', {}, h('strong', {}, 'Ollama '), 'is listed in Settings when it is running; pick a model there to use it.'),
        h('span', {}, h('strong', {}, 'Whisper and Kokoro on this computer '), desktop ? 'are built into the app, so they are always there.' : 'only when WHISPER_URL is set and a Whisper server is running.'),
        h('span', {}, h('strong', {}, 'The order it picks in, '), 'unless Settings chooses: notes and answers from the Claude API, then OpenAI, Azure OpenAI, Claude Code, Ollama; transcripts from Whisper on this computer, then OpenAI, Azure OpenAI, Azure Speech.'),
        h('span', {}, h('strong', {}, 'If one fails '), '(an expired login, Ollama not running, a wrong key), the next available one is tried, so a meeting is not left without notes. Keys are only checked when first used, so a wrong key shows up then, not when Buddy starts.'),
      ),

      h('h3', {}, 'Using Claude Code instead of keys'),
      bullets(
        h('span', {}, 'With Claude Code signed in and no other AI key, Buddy writes notes and answers questions with it automatically.'),
        desktop
          ? h('span', {}, 'With the built-in Whisper and Kokoro, that is all of Buddy at no cost beyond the Claude subscription.')
          : h('span', {}, h('strong', {}, 'It cannot turn speech into text: '), 'meetings, and talking to the robot by voice, still need a transcription service. Typing to the robot works with Claude Code alone.'),
        h('span', {}, 'It reads shared screens too, and answers in a meeting in 3–8 seconds. It uses that person’s own Claude subscription; for a team, a Claude API key is billed to the company.'),
      ),

      h('h3', {}, 'On this computer'),
      bullets(
        h('span', {}, 'Windows with Microsoft Edge (Buddy joins meetings through it).'),
        h('span', {}, trail('The microphone allowed for desktop apps (Windows Settings → Privacy & security → Microphone), to talk to the robot.')),
        h('span', {}, 'The computer on and awake while Buddy is in a meeting. Buddy keeps it from sleeping and starts with Windows.'),
      ),
      h('p', { class: 'hint' }, 'GUIDE.md in Buddy’s repository has step-by-step instructions for each service, and a prompt that has an AI agent create the Azure resources for you.')),

    helpSection('files', 'folder', 'Where your files are',
      h('p', {}, 'Each meeting is kept ', services?.storage && services.storage.kind !== 'computer' ? '' : desktop ? 'on this computer, ' : 'on the server, ', 'in ', h('code', {}, services?.storage?.folder || (desktop ? '%APPDATA%\\Buddy\\recordings' : folder)), ', with a folder of its own.', desktop ? [' To open it, right-click Buddy’s icon near the clock and choose ', h('strong', {}, 'Open recordings folder'), '. To keep them somewhere else, such as OneDrive, Dropbox or Google Drive, see ', h('a', { href: '#/settings' }, 'Settings'), '.'] : '', ' Inside:'),
      bullets(
        h('span', {}, 'the audio, in 25-second pieces'),
        h('span', {}, h('code', {}, 'transcript.txt'), ', ', h('code', {}, 'summary.md'), ' (the notes), and what was said to Buddy (', h('code', {}, 'conversation.jsonl'), ')'),
        h('span', {}, 'who was there, pictures of anything shared on screen, and Buddy’s own log'),
      ),
      h('p', {}, 'Deleting a meeting in Buddy deletes its folder.'),
      services && [h('h3', {}, 'Who does the work'),
        whoDoesWhat(services, desktop ? 'this computer' : 'the server'),
        h('p', { class: 'hint' }, 'This is what Buddy is using now. Change it in ', h('a', { href: '#/settings' }, 'Settings'), '.')]),

    helpSection('trouble', 'trouble', 'When something goes wrong',
      bullets(
        h('span', {}, h('strong', {}, 'It never shows up in the lobby. '), 'Give it a minute. Check the link is the meeting’s join link, not a chat link, and the passcode if there is one. On the meeting’s page, open ', h('strong', {}, 'Technical details'), ' at the bottom: its log says what it saw.'),
        h('span', {}, h('strong', {}, 'Nobody let it in. '), 'It waits five minutes in the lobby, then gives up. Press ', h('strong', {}, 'Try again'), ' on the meeting’s page.'),
        h('span', {}, h('strong', {}, '“Transcripts are switched off.” '), desktop ? 'Buddy’s built-in speech is missing: install Buddy again.' : 'No transcription service is set up.'),
        h('span', {}, h('strong', {}, 'It doesn’t answer when spoken to. '), 'Check Talk back was on for that meeting, and say its name at the start of the sentence.'),
        desktop && h('span', {}, h('strong', {}, 'The robot doesn’t hear you. '), trail('In Windows Settings → Privacy & security → Microphone, allow desktop apps to use the microphone. If Ctrl+Alt+B does nothing, another app may already use it: use '), h('strong', {}, 'Talk to Buddy'), ' in the tray menu instead.'),
        h('span', {}, h('strong', {}, 'Buddy won’t start. '), 'Quit it from the tray icon and open it again. What it was doing is in ', h('code', {}, desktop ? '%APPDATA%\\Buddy\\buddy.log' : 'the server’s log'), '. It says what Buddy did, never what was said in your meetings, so it’s safe to send to whoever looks after Buddy.'),
      )),
  ]

  // Short names for the tabs.
  const NAMES = { send: 'Sending Buddy', platforms: 'Teams, Meet and Zoom', during: 'During and after', day: 'My day', email: 'Email', heartbeat: 'Heartbeat', setup: 'What Buddy needs', trouble: 'When it goes wrong' }
  view.replaceChildren(
    pageHead('How can I help?', 'How to send Buddy to your meetings, and how to set it up for your team.', { mood: 'happy' }),
    sideTabs('help', 'Help', pages.map(([id, sign, title, section]) => [id, NAMES[id] || title, sign, section])))
}

// ---------------------------------------------------------------------------
// Routing

// Who is signed in (null until loaded). Without Microsoft sign-in set up,
// everyone is the one local user.
let authState = null

async function loadAuth() {
  try { authState = await api('/api/auth/status') } catch { authState = null }
  return authState
}

function renderAuth() {
  const slot = document.getElementById('auth')
  const nav = document.querySelector('.top nav')
  const settingsLink = document.querySelector('.top nav a[href="#/settings"]')
  slot.replaceChildren()
  const signedIn = Boolean(authState?.signedIn)
  nav.hidden = !signedIn
  if (settingsLink) settingsLink.hidden = !authState?.user?.admin && authState?.configured
  if (!authState?.configured || !signedIn) return
  const out = h('button', { class: 'auth-out', type: 'button', 'aria-label': 'Sign out', title: 'Sign out' }, icon('signOut'))
  out.addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST' }).catch(() => {})
    authState = null
    location.hash = '#/'
    route()
  })
  slot.append(h('span', { class: 'auth-chip in', title: authState.user?.email || '' }, icon('microsoft'),
    h('span', { class: 'auth-name' }, authState.user?.name || 'Signed in'), out))
}

/** Before anything else: sign in with your work account. */
function renderSignIn() {
  document.title = 'Sign in · Buddy'
  const back = encodeURIComponent(location.hash && location.hash !== '#/signin-failed' ? `/${location.hash}` : '/')
  view.replaceChildren(h('section', { class: 'card signin-card', 'aria-labelledby': 'signin-title' },
    h('img', { class: 'brand-mark big', src: '/favicon.svg', alt: '', width: 56, height: 56 }),
    h('h1', { id: 'signin-title' }, 'Sign in to Buddy'),
    h('p', { class: 'muted' }, 'Use your work account, the one you use for Outlook and Teams.'),
    h('a', { class: 'btn primary signin-btn', href: `/api/auth/login?returnTo=${back}` }, icon('microsoft'), 'Sign in with Microsoft'),
    h('p', { class: 'hint' }, 'You’ll see only the meetings you sent Buddy to.')))
}

const loading = () => h('p', { class: 'loading', role: 'status' }, h('i'), h('i'), h('i'), h('span', { class: 'visually-hidden' }, 'Loading…'))

async function route() {
  if (location.hash === '#/signin-failed') {
    toast('Sign-in didn’t complete. Try again, or ask whoever runs Buddy.')
    history.replaceState(null, '', '#/')
  }
  clearTimeout(pollTimer)
  const token = ++renderToken
  if (!authState?.signedIn) await loadAuth()
  if (token !== renderToken) return
  renderAuth()
  if (authState?.configured && !authState.signedIn) {
    notices.replaceChildren()
    return renderSignIn()
  }
  const m = /^#\/meetings\/([\w-]+)$/.exec(location.hash)
  const onSettings = location.hash === '#/settings'
  const onHelp = location.hash === '#/help'
  const onHeartbeat = location.hash === '#/heartbeat'
  const onDay = location.hash === '#/day'
  for (const link of document.querySelectorAll('.top nav a')) {
    const here = onSettings ? link.hash === '#/settings' : onHelp ? link.hash === '#/help' : onHeartbeat ? link.hash === '#/heartbeat' : onDay ? link.hash === '#/day' : link.hash === '#/'
    if (here) link.setAttribute('aria-current', 'page')
    else link.removeAttribute('aria-current')
  }
  refreshNotices()
  if (m) {
    renderMeeting(m[1], token, true)
  } else if (onSettings) {
    document.title = 'Settings · Buddy'
    view.replaceChildren(loading())
    renderSettings(token)
  } else if (onHelp) {
    document.title = 'Help · Buddy'
    renderHelp(token)
  } else if (onHeartbeat) {
    document.title = 'Heartbeat · Buddy'
    view.replaceChildren(loading())
    renderHeartbeat(token)
  } else if (onDay) {
    document.title = 'My day · Buddy'
    dayShown = null
    view.replaceChildren(loading())
    renderDay(token)
  } else {
    selectedTab = 'notes'
    document.title = 'Buddy'
    view.replaceChildren()
    renderHome(token)
  }
  view.focus({ preventScroll: true })
}

window.addEventListener('hashchange', () => { selectedTab = 'notes'; meetingShown = null; window.Look?.arrive(); route() })
window.Look?.arrive()
route()
