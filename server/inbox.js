// Email, for the My day page and the robot: what needs an answer, with one
// ready to look over, and threads that have gone quiet (mail.js). It looks
// every few hours in the working day, once someone has switched it on.
//
// What is kept on disk is only whether it is on, and which threads are dealt
// with. The emails and drafts stay in memory.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import * as store from './store.js'
import { HOSTED } from './config.js'
import { claudeCliAvailable } from './providers.js'
import { readMail, saveDraft } from './mail.js'

const FILE = process.env.INBOX_FILE || path.join(store.HOME, 'inbox.json')
const EVERY_MS = 3 * 3600_000
const AFTER_TROUBLE_MS = 30 * 60_000
const fail = (status, message) => Object.assign(new Error(message), { status })

let state = null
function load() {
  if (!state) { try { state = JSON.parse(readFileSync(FILE, 'utf8')) } catch { state = { users: {} } } }
  return state
}
function save() {
  mkdirSync(path.dirname(FILE), { recursive: true })
  writeFileSync(FILE, JSON.stringify(state, null, 2))
}
const idOf = user => user.id || 'local'
const mine = user => (load().users[idOf(user)] ||= { on: false, closed: {} })
const seen = new Map()           // user -> { at, tried, items, skipped, error, busy }

/** Only what has not been dealt with, or has had something new since. */
const open = user => (seen.get(idOf(user))?.items || []).filter(i => { const c = mine(user).closed[i.id]; return !c || (i.when && Date.parse(i.when) > Date.parse(c.at)) })

/** Look through the mail now. Resolves when done; what went wrong is kept for the page. */
export function look(user) {
  const key = idOf(user), last = seen.get(key) || {}
  if (last.busy) return last.busy
  const busy = readMail({ done: Object.keys(mine(user).closed) })
    .then(got => { if (!mine(user).on) return seen.delete(key); seen.set(key, { at: Date.now(), ...got, error: null }); console.log(`[mail]  looked: ${got.items.length} need them`) })
    .catch(e => { seen.set(key, { ...last, busy: null, tried: Date.now(), error: e.message.slice(0, 200), code: e.code || null }); console.error(`[mail]  could not look: ${e.message.slice(0, 160)}`) })
  seen.set(key, { ...last, busy })
  return busy
}

export async function view(user) {
  const now = seen.get(idOf(user))
  return { can: !HOSTED && await claudeCliAvailable(), on: mine(user).on, looking: Boolean(now?.busy), at: now?.at ? new Date(now.at).toISOString() : null,
    error: now?.error || null, code: now?.code || null, skipped: now?.skipped ?? null, items: mine(user).on ? open(user) : [] }
}

/** On: look once, so that a Gmail that is not connected is found out now. Off: forget what was read. */
export async function turn(user, on) {
  if (on && (HOSTED || !await claudeCliAvailable())) throw fail(400, 'Reading Gmail needs the Claude CLI, signed in, on this computer.')
  mine(user).on = Boolean(on)
  save()
  if (on) look(user)
  else seen.delete(idOf(user))
}

/** Dealt with, or not wanted. It comes back only if something new arrives in it. */
export function close(user, id) {
  const me = mine(user)
  me.closed[id] = { at: new Date().toISOString() }
  for (const [k, c] of Object.entries(me.closed)) if (Date.now() - Date.parse(c.at) > 60 * 86_400_000) delete me.closed[k]
  save()
}

/** Put the reply they have looked over, and perhaps changed, in their Gmail drafts. */
export async function draft(user, id, body) {
  const item = (seen.get(idOf(user))?.items || []).find(i => i.id === id)
  if (!item) throw fail(404, 'That email isn’t on the list any more.')
  if (!item.to.length) throw fail(400, 'I don’t know who that reply should go to.')
  // Who it goes to is what was shown to them, never what the page sends back.
  const { url } = await saveDraft({ to: item.to, subject: /^re:/i.test(item.subject) ? item.subject : `Re: ${item.subject}`, body: String(body ?? item.draft).slice(0, 8000), message: item.message })
  close(user, id)
  return { url }
}

/** The mail in words, for the AI to answer from. Null when it is off or not read yet. */
export function brief(user) {
  const now = seen.get(idOf(user))
  if (!mine(user).on || !now?.at) return null
  const list = open(user)
  const what = { reply: 'needs a reply', waiting: 'no answer yet to what they sent', todo: 'to do' }
  return `${list.length ? list.map((i, n) => `  ${n + 1}. ${JSON.stringify(i.subject)} with ${JSON.stringify(i.from)} (${what[i.kind]}${i.urgent ? ', urgent' : ''}): ${JSON.stringify(i.why)}${i.draft ? ' A reply is ready for them to look over on My day.' : ''}`).join('\n') : '  nothing needs them'}\n  (read ${new Date(now.at).toLocaleTimeString('en-GB')})`
}

/** How many emails needing them came in since then: news, for Heartbeat. */
export const newSince = (user, since) => (mine(user).on ? open(user) : []).filter(i => i.when && Date.parse(i.when) >= since.getTime()).length

/** Whether Buddy reads their Gmail. */
export const isOn = user => Boolean(mine(user).on)

/** What is worth speaking up about (desktop/alerts.js): someone waiting, or anything for today. */
export const alerts = user => (mine(user).on ? open(user) : []).filter(i => i.kind === 'reply' || i.urgent)
  // The last message is part of the id: one more in the same thread is news again.
  .map(i => ({ id: `mail:${i.id}:${i.message || ''}`, from: i.from, why: i.why, urgent: i.urgent }))

/** How many of each, for the morning brief: numbers only. */
export const tally = user => { const n = { reply: 0, waiting: 0, todo: 0 }; for (const i of mine(user).on ? open(user) : []) n[i.kind]++; return n }

export const aboutMail = text => /\b(e-?mails?|mails?|inbox|repl(y|ies)|respond|messages?|gmail|brief|catch me up|need(s|ed)? me|on my plate|follow.?ups?|chase|waiting|urgent)\b/i.test(text)

export function startInbox() {
  if (HOSTED) return
  const tick = () => {
    const hour = new Date().getHours()
    if (hour < 7 || hour >= 20) return
    for (const [id, me] of Object.entries(load().users)) {
      if (!me.on) continue
      const now = seen.get(id)
      if (now?.busy || Date.now() - (now?.at || 0) < EVERY_MS || Date.now() - (now?.tried || 0) < AFTER_TROUBLE_MS) continue
      look({ id, local: id === 'local' })
    }
  }
  setTimeout(tick, 30_000).unref()
  setInterval(tick, 5 * 60_000).unref()
}
