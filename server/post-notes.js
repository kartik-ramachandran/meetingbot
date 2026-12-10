// Posting the notes in the meeting's chat after the meeting, when the bot
// could not: the organiser ended the meeting for everyone, which removes the
// bot at once, or someone removed it. Posted through Microsoft Graph as the
// person who sent the notetaker (ChatMessage.Send), the way Copilot's recap
// arrives after a meeting. Needs Microsoft sign-in, the person's agreement to
// chat access, and the chat's id, which the bot reads from the meeting page.

import * as store from './store.js'
import { graph } from './auth.js'
import { readSummary } from './pipeline.js'
import { AUTH } from './config.js'
import * as settings from './settings.js'
import { chatHtml } from './chat-format.js'

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** The notes' markdown as the little HTML a Teams message shows. */
export function notesHtml(summary, botName = 'Buddy') {
  return `<p><b>Meeting notes from ${esc(botName)}</b></p>${chatHtml(summary)}`
}

/** Once the notes are written, post them in the meeting chat as their owner. */
export async function postNotesLater(meetingId) {
  // The notes may still be being written: wait for them, up to five minutes.
  let rec = await store.get(meetingId)
  for (let i = 0; i < 100 && rec && ['summarising', 'starting', 'joining', 'recording'].includes(rec.status); i++) {
    await new Promise(r => setTimeout(r, 3000))
    rec = await store.get(meetingId)
  }
  if (!rec || rec.notesPosted || settings.get().postNotes === false) return
  const summary = await readSummary(meetingId)
  if (!summary?.trim()) return
  const why = !AUTH ? 'Microsoft sign-in is not set up'
    : rec.ownerId === 'local' ? 'nobody signed in sent Buddy to this meeting'
    : !rec.chatThreadId ? 'the bot never saw the meeting chat’s id' : null
  if (why) {
    console.log(`[chat]  ${meetingId} — notes not posted in the meeting chat (${why}); they are in Buddy`)
    await store.update(meetingId, { notesPostError: why })
    return
  }
  try {
    await graph({ id: rec.ownerId }, `/v1.0/chats/${encodeURIComponent(rec.chatThreadId)}/messages`, {
      method: 'POST',
      body: { body: { contentType: 'html', content: notesHtml(summary, rec.botName) } },
    })
    await store.update(meetingId, { notesPosted: true, notesPostedBy: 'graph', notesPostError: null })
    console.log(`[chat]  ${meetingId} — notes posted in the meeting chat after the meeting, as ${rec.ownerName || rec.ownerId}`)
  } catch (e) {
    await store.update(meetingId, { notesPostError: e.message })
    console.error(`[chat]  ${meetingId} — could not post the notes after the meeting: ${e.message}`)
  }
}
