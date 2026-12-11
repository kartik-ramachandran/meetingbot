// Asking first, and leaving when the answer is no.
//
// When Buddy is let in it asks, out loud if it can speak and in the meeting's
// chat either way, whether everyone is happy to be recorded. Anyone can say or
// type "Buddy, please leave the meeting", at any time, and it goes.
//
// Told to go in the first few minutes, that was the answer to the question:
// what it has heard is deleted and no notes are written. Later on it is as
// likely to be someone who has had what they wanted, so the notes are kept,
// and the meeting's page says what happened.

import { EventEmitter } from 'node:events'
import { readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import * as store from './store.js'
import * as files from './files.js'
import { HOSTED } from './config.js'

export const ANSWER_MS = 5 * 60_000

/** 'go', with a meeting's id: someone in it has told Buddy to leave. */
export const leaving = new EventEmitter()

/** What Buddy asks, out loud, when it is let in. */
export const question = botName => `Hi, I’m ${botName}. Is everyone okay with me recording this and taking notes? If not, just say: ${botName}, please leave the meeting.`

/** What it says in the chat as it goes, having been told no. */
export const farewell = 'No problem, I’m leaving now. I haven’t kept anything from this meeting.'

const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// What comes between its name and "leave" when someone is talking to it, rather than about it.
const TO_IT = String.raw`(?:(?:please|just|now|kindly|okay|ok|hey|so|um|uh|thanks|thank you|(?:can|could|would|will) you|you (?:can|should|may|must|need to|have to|could)|(?:i|we)(?:['’]d| would) like you to|(?:i|we) (?:want|need) you to|go ahead and)[\s,.!-]+){0,5}`
const GO = String.raw`(?:(?:leave|exit|drop off|get out of|get off)(?:\s+(?:the|this|our|my))?\s+(?:meeting|call|room)|(?:leave|go away|get out)(?=\s*(?:please|now|thanks|thank you)?\s*(?:[.!?,]|$))|stop (?:recording|listening|taking notes)|(?:don['’]?t|do not) record)`

/**
 * Whether these words tell it to leave: "Buddy, please leave the meeting".
 * Its name is often misheard, so near enough will do. Talk about it leaving
 * is not that, and nor is a notetaker, this one or somebody else's, saying
 * what to say.
 */
export function askedToGo(text, botName = 'Buddy') {
  const said = String(text || '').replace(/\s+/g, ' ')
  const names = [...new Set([botName.trim().split(/\s+/).map(escape).join('[\\s-]*'), 'b[uoa]d+(?:y|ie|i|ies|ys)', 'note[\\s-]?taker'])].filter(Boolean).join('|')
  const spoken = new RegExp(String.raw`(?<before>.{0,40})\b(?:${names})\b[\s,.!:-]*${TO_IT}${GO}`, 'gi')
  for (const m of said.matchAll(spoken)) {
    const saying = /\b(?:say|says|said|saying|type|typing|tell|told|asks?|asked)\b[^.?!]{0,12}$/i.test(m.groups.before)
    const about = /\b(?:did|does|has|will|would|when|why|if|should|was|is|my|a|the|your|before|after|until)\s+$/i.test(m.groups.before)
    if (!saying && !about) return true
  }
  // "Please leave the meeting, Buddy."
  return new RegExp(String.raw`(?:^|[.!?,]\s*|\b(?:please|can you|could you)\s+)(?:leave|exit)(?:\s+(?:the|this|our)\s+(?:meeting|call))?[\s,]+(?:please[\s,]+)?(?:${names})\s*(?:[.!?,]|$)`, 'i').test(said)
    && !/\b(?:don['’]?t|do not|never|not)\s+(?:\w+\s+){0,2}leave\b/i.test(said)
}

// The whole of a message: said to nobody by name, but there is nobody else it could be for.
const PLAIN_NO = /^(?:no[\s,.!-]+|sorry[\s,.!-]+|hi[\s,.!-]+|@\S+[\s,.!-]+)*(?:please\s+)?(?:(?:leave|exit)\s+(?:the|this|our)\s+(?:meeting|call)|please\s+leave|leave\s+please|(?:do not|don['’]?t)\s+record(?:\s+(?:me|us|this|the meeting|this meeting))?|no\s+recording|stop\s+recording)(?:[\s,]+(?:please|now|thanks|thank you))*[\s.!]*$/i

/** Whether something typed in the meeting's chat tells it to go. */
export function typedToGo(text, botName = 'Buddy') {
  return askedToGo(text, botName) || PLAIN_NO.test(String(text || '').trim())
}

/**
 * Someone has told it to go. Resolves with { declined }: whether that was a
 * no to being recorded, so nothing is to be kept. `quiet` when whoever heard
 * is already making it leave.
 */
export async function toldToGo(meetingId, { quiet = false, now = Date.now() } = {}) {
  const rec = await store.get(meetingId)
  if (!rec) return { declined: false }
  if (!rec.toldToLeave && store.ACTIVE.has(rec.status)) {
    const declined = !rec.recordingSince || now - Date.parse(rec.recordingSince) < ANSWER_MS
    await store.update(meetingId, { toldToLeave: new Date(now).toISOString(), ...(declined ? { declined: true } : { note: 'Someone asked Buddy to leave. The notes cover what it heard up to then.' }) })
    console.log(`[leave] ${meetingId} — told to leave${declined ? '; keeping nothing' : ''}`)
    if (!quiet) leaving.emit('go', meetingId)
    return { declined }
  }
  return { declined: rec.declined === true }
}

/** Delete everything a meeting has but the record that it happened. */
export async function keepNothing(meetingId) {
  if (HOSTED) { await files.removeAll(meetingId); return }
  const dir = store.meetingDir(meetingId)
  for (const name of await readdir(dir).catch(() => [])) {
    // The log is still being written until the bot has gone: see botGone.
    if (name !== 'meeting.json') await rm(path.join(dir, name), { recursive: true, force: true }).catch(() => {})
  }
}
