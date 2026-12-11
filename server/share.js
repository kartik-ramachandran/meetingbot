// Sharing a meeting's notes: only ever by the person who sent Buddy, once
// they have seen what people would get and said yes.
//
// When the notes are written they wait (share: 'waiting'). The meeting's page
// shows them as they would be sent, to change and to leave parts out of; what
// is changed is kept as a draft. Then they approve it, and it is posted in
// the meeting's chat as them, through Microsoft Graph (ChatMessage.Send),
// where they are signed in with Microsoft and the bot saw the chat's id.
// Otherwise it is theirs to paste: they copy it, and the chat is opened.
//
// Buddy posts nothing after a meeting by itself. The transcript is never part
// of what is offered.

import * as store from './store.js'
import * as files from './files.js'
import { graph } from './auth.js'
import { readSummary } from './pipeline.js'
import { AUTH } from './config.js'
import { chatHtml, chatText } from './chat-format.js'

const DRAFT = 'share.txt'
const MOST = 20_000
const fail = (status, message) => Object.assign(new Error(message), { status })

/** Where a person can open the meeting's chat in Teams, if the bot saw its id. */
const chatUrl = rec => (rec.chatThreadId ? `https://teams.microsoft.com/l/chat/${encodeURIComponent(rec.chatThreadId)}/conversations?context=${encodeURIComponent('{"contextType":"chat"}')}` : null)
const canPost = rec => Boolean(AUTH && rec.ownerId && rec.ownerId !== 'local' && rec.chatThreadId)

/** The notes in parts, each as people would see it: [{ title, text, on }]. */
export function partsOf(notes) {
  const out = []
  for (const part of String(notes || '').split(/^(?=##?\s)/m)) {
    const text = chatText(part, { limit: MOST })
    if (!text) continue
    const title = /^##?\s+(.*)$/m.exec(part)?.[1].replace(/[*_]/g, '').trim() || 'Notes'
    // Who was there they know, and a picture of a screen may not be for everyone.
    out.push({ title, text, on: !/^(attendees|participants|what was shown)/i.test(title) })
  }
  return out
}

const heading = rec => `Meeting notes${rec.title ? `: ${rec.title}` : ''} (${new Date(rec.recordingSince || rec.createdAt).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })})`

/** What would be shared, for the person to look over. */
export async function preview(rec) {
  const notes = await readSummary(rec.id)
  if (rec.status !== 'done' || !notes?.trim()) throw fail(409, 'There are no notes to share yet.')
  const draft = await files.readText(rec.id, DRAFT).catch(() => null)
  return { heading: heading(rec), parts: partsOf(notes), draft: draft?.trim() ? draft : null, canPost: canPost(rec), chatUrl: chatUrl(rec), state: rec.share || null, sharedAt: rec.sharedAt || null, sharedHow: rec.sharedHow || null }
}

const tidy = text => { const t = String(text ?? '').replace(/\r\n/g, '\n').slice(0, MOST); if (!t.trim()) throw fail(400, 'There is nothing in it to share.'); return t }

/** Keep what they have changed so far. Nothing is sent. */
export async function keepDraft(rec, text) {
  await files.writeText(rec.id, DRAFT, tidy(text))
}

/**
 * Their answer. `how`: 'chat' to post it in the meeting's chat now; 'copied'
 * or 'email' when they are sending it themselves; 'none' to leave it.
 */
export async function answer(rec, { how, text } = {}, { post = graph } = {}) {
  if (how === 'none') {
    await store.update(rec.id, { share: 'kept' })
    return { state: 'kept' }
  }
  if (!['chat', 'copied', 'email'].includes(how)) throw fail(400, 'That isn’t a way to share it.')
  const approved = tidy(text)
  await files.writeText(rec.id, DRAFT, approved)
  if (how === 'chat') {
    if (!canPost(rec)) throw fail(409, 'Buddy can’t post in this meeting’s chat. Copy it and paste it there instead.')
    try {
      await post({ id: rec.ownerId }, `/v1.0/chats/${encodeURIComponent(rec.chatThreadId)}/messages`, { method: 'POST', body: { body: { contentType: 'html', content: chatHtml(approved) } } })
    } catch (e) { throw fail(502, `It couldn’t be posted: ${e.message}. Nothing was shared.`) }
  }
  const sharedAt = new Date().toISOString()
  await store.update(rec.id, { share: 'shared', sharedAt, sharedHow: how })
  console.log(`[share] ${rec.id} — approved, ${how === 'chat' ? 'posted in the meeting chat' : how}`)
  return { state: 'shared', sharedAt, sharedHow: how }
}

/** Meetings from the last day whose notes are waiting to be looked over, for a notification. */
export const waiting = (records, now = Date.now()) => records.filter(r => r.status === 'done' && r.share === 'waiting' && now - Date.parse(r.endedAt || r.createdAt) < 86_400_000).map(r => ({ id: `share:${r.id}`, meeting: r.id }))
