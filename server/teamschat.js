// Importing a Teams chat into a meeting, read as the signed-in user.
//
// The chat is named by its link (…/l/chat/19:…@thread.v2/…, or a meeting's
// own …/l/meetup-join/19:meeting_…@thread.v2/… link), which carries the chat
// ID. Microsoft Graph returns the messages newest first, 50 a page; they are
// kept as plain text, oldest first, beside the meeting's transcript.

import { graph } from './auth.js'
import * as files from './files.js'

const MAX_PAGES = 40          // 2,000 messages: plenty for one meeting

/** The chat ID in a Teams chat or meeting link, or a bare ID. */
export function chatIdFrom(input) {
  const text = decodeURIComponent(String(input || '').trim())
  const m = /(19:[^/?#\s]+@(?:thread\.v2|thread\.tacv2|thread\.skype|unq\.gbl\.spaces))/.exec(text)
  return m ? m[1] : null
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" }

/** Teams message HTML -> readable text. */
export function htmlToText(html) {
  return String(html || '')
    .replace(/<attachment[^>]*>.*?<\/attachment>/gis, '[attachment]')
    .replace(/<(br|\/p|\/div|\/li)\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#\d+|#x[\da-f]+|\w+);/gi, (m, e) => {
      if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1)))
      return ENTITIES[e.toLowerCase()] ?? m
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Read a chat's messages. `from`/`to` (Dates) keep only those in a window;
 * leave them out for the whole chat.
 */
export async function readChat(user, chatId, { from, to } = {}) {
  const chat = await graph(user, `/v1.0/chats/${encodeURIComponent(chatId)}?$select=topic,chatType`)
  const messages = []
  let next = `/v1.0/chats/${encodeURIComponent(chatId)}/messages?$top=50`
  for (let page = 0; next && page < MAX_PAGES; page++) {
    const body = await graph(user, next)
    let older = false
    for (const m of body.value || []) {
      const at = new Date(m.createdDateTime)
      if (from && at < from) { older = true; continue }
      if (to && at > to) continue
      if (m.messageType !== 'message' || m.deletedDateTime) continue
      const text = m.body?.contentType === 'html' ? htmlToText(m.body.content) : String(m.body?.content || '').trim()
      if (!text) continue
      messages.push({
        at: at.toISOString(),
        from: m.from?.user?.displayName || m.from?.application?.displayName || 'Someone',
        text: text.slice(0, 4000),
      })
    }
    // Newest first: once a page reaches before the window, the rest are older still.
    if (older) break
    next = body['@odata.nextLink'] || null
  }
  messages.sort((a, b) => a.at.localeCompare(b.at))
  return { topic: chat.topic || null, chatType: chat.chatType || null, messages }
}

/** Import a chat into a meeting, as `user`, and keep it with the meeting's other files. */
export async function importChat(rec, user, { link, range = 'meeting' }) {
  const chatId = chatIdFrom(link)
  if (!chatId) throw Object.assign(new Error('That doesn’t look like a Teams chat link. Copy it from the chat’s “Copy link” option.'), { status: 400 })
  let window = {}
  if (range === 'meeting') {
    // The meeting, give or take a quarter of an hour either side.
    const start = new Date(rec.recordingSince || rec.launchedAt || rec.createdAt)
    const end = rec.endedAt ? new Date(rec.endedAt) : new Date()
    window = { from: new Date(start.getTime() - 15 * 60_000), to: new Date(end.getTime() + 15 * 60_000) }
  }
  const chat = await readChat(user, chatId, window)
  const saved = { importedAt: new Date().toISOString(), importedBy: user.name || null, range, ...chat }
  await files.writeText(rec.id, 'chat.json', JSON.stringify(saved, null, 2))
  console.log(`[chat]  ${rec.id} — imported ${chat.messages.length} messages`)
  return saved
}

export async function readImportedChat(id) {
  try { return JSON.parse(await files.readText(id, 'chat.json')) } catch { return null }
}

export async function removeChat(id) {
  await files.removeFile(id, 'chat.json')
}
