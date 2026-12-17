// Talking to the ingest API.
//
// The bot authenticates with a token scoped to one meeting, not a user session,
// so a bot that is compromised can only append to the meeting it was sent to.

import { readFile } from 'node:fs/promises'
import path from 'node:path'

/** Retries are worth it: a dropped segment is a hole in the transcript. */
const ATTEMPTS = 3

async function post(url, token, body, headers = {}) {
  let lastError
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, ...headers },
        body,
      })
      if (res.ok) return res
      lastError = new Error(`${res.status} ${await res.text().catch(() => '')}`.trim())
      // A rejection we caused will not fix itself on a retry.
      if (res.status >= 400 && res.status < 500 && res.status !== 429) break
    } catch (e) {
      lastError = e
    }
    await new Promise(r => setTimeout(r, attempt * 1500))
  }
  throw lastError || new Error('request failed')
}

export async function uploadSegment({ apiBase, meetingId, token, file, participants, speechContext }) {
  const buffer = await readFile(file)
  const form = new FormData()
  form.append('audio', new Blob([buffer], { type: 'audio/webm' }), path.basename(file))
  if (participants) form.append('participants', JSON.stringify(participants))
  if (speechContext) form.append('speechContext', JSON.stringify(speechContext))
  await post(`${apiBase}/api/meetings/bot/${meetingId}/chunk`, token, form)
  console.log(`[upload] sent ${path.basename(file)} (${buffer.length} bytes)`)
}

export async function reportStopped({ apiBase, meetingId, token }) {
  await post(`${apiBase}/api/meetings/bot/${meetingId}/stop`, token, undefined)
  console.log('[upload] meeting closed')
}

export async function reportFailed({ apiBase, meetingId, token, reason, notLetIn }) {
  await post(`${apiBase}/api/meetings/bot/${meetingId}/fail`, token,
    JSON.stringify({ reason, ...(notLetIn ? { notLetIn } : {}) }), { 'Content-Type': 'application/json' })
  console.log('[upload] reported failure')
}

/**
 * Wait for the next thing the server wants said, as WAV bytes. The server
 * holds the request open (up to 20 s) and answers the moment a reply is
 * ready; null means nothing came.
 */
export async function fetchSpeech({ apiBase, meetingId, token }) {
  const res = await fetch(`${apiBase}/api/meetings/bot/${meetingId}/speech`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(25000),
  })
  if (res.status === 204 || !res.ok) return null
  return Buffer.from(await res.arrayBuffer())
}

/**
 * One thing someone just said, sent the moment they paused. No retries: an
 * answer to a question from a minute ago is worse than none.
 */
export async function postUtterance({ apiBase, meetingId, token, wav }) {
  await fetch(`${apiBase}/api/meetings/bot/${meetingId}/utterance`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'audio/wav' },
    body: wav,
    signal: AbortSignal.timeout(10000),
  })
}

/** Someone talked over the bot: the server drops what it was about to say. */
export async function postHush({ apiBase, meetingId, token }) {
  await fetch(`${apiBase}/api/meetings/bot/${meetingId}/hush`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000),
  })
}

/**
 * Leaving with the notes: stop counting the meeting as going on and have the
 * server write the notes now, then wait for them (up to `ms`). Returns
 * { text, post } once written (text null when there are none), or null if
 * they did not come in time.
 */
export async function fetchNotes({ apiBase, meetingId, token, ms = 180000 }) {
  await post(`${apiBase}/api/meetings/bot/${meetingId}/wrapup`, token, undefined)
  const until = Date.now() + ms
  while (Date.now() < until) {
    const res = await fetch(`${apiBase}/api/meetings/bot/${meetingId}/notes`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30000),
    }).catch(() => null)
    if (res?.status === 200) return res.json()
    if (res && res.status >= 400 && res.status < 500) return null
  }
  return null
}

/** New messages from the meeting's chat, as they are seen. Its answer: { leave } when one of them told the bot to go. */
export async function postChatMessages({ apiBase, meetingId, token, messages }) {
  const res = await post(`${apiBase}/api/meetings/bot/${meetingId}/chat`, token,
    JSON.stringify({ messages }), { 'Content-Type': 'application/json' })
  return res.json().catch(() => ({}))
}

/** Whether the bot managed to ask, in the chat, if everyone is happy to be recorded. */
export async function reportAsked({ apiBase, meetingId, token, ok }) {
  await post(`${apiBase}/api/meetings/bot/${meetingId}/asked`, token, JSON.stringify({ ok }), { 'Content-Type': 'application/json' })
}

/**
 * A picture of what is shown in the meeting, for the server to read. Its
 * answer: { keep: false } to stop sending, { kind: 'camera' } for someone's
 * camera (never send that video again), { kind: 'screen' } when it was read.
 */
export async function postScreen({ apiBase, meetingId, token, jpeg, track, presenting }) {
  const res = await post(`${apiBase}/api/meetings/bot/${meetingId}/screen?track=${encodeURIComponent(track)}${presenting ? '&presenting=1' : ''}`,
    token, jpeg, { 'Content-Type': 'image/jpeg' })
  return res.json().catch(() => ({}))
}

/** Notes for the meeting so far, for posting when someone asks for a recap. */
export async function fetchRecap({ apiBase, meetingId, token }) {
  const res = await post(`${apiBase}/api/meetings/bot/${meetingId}/recap`, token, undefined)
  return (await res.json().catch(() => ({}))).text || null
}

/**
 * Wait for the next thing the server wants posted in the meeting chat: work
 * someone asked the bot to do. Held open up to 20 s; null when nothing came.
 * An error carries the status: a server without an outbox answers 404.
 */
export async function fetchOutbox({ apiBase, meetingId, token }) {
  const res = await fetch(`${apiBase}/api/meetings/bot/${meetingId}/outbox`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(25000),
  })
  if (res.status === 204) return null
  if (!res.ok) throw Object.assign(new Error(`outbox: ${res.status}`), { status: res.status })
  return res.json()
}

/** Whether an item from the outbox made it into the meeting chat. */
export async function ackOutbox({ apiBase, meetingId, token, id, ok }) {
  await post(`${apiBase}/api/meetings/bot/${meetingId}/outbox`, token,
    JSON.stringify({ id, ok }), { 'Content-Type': 'application/json' })
}

/** Someone in the meeting told the bot to leave: the server decides whether anything is kept. */
export async function reportTold({ apiBase, meetingId, token }) {
  await post(`${apiBase}/api/meetings/bot/${meetingId}/told`, token, undefined)
}

/** The meeting chat's id, so the notes can still be posted if the bot is removed. */
export async function reportThread({ apiBase, meetingId, token, threadId }) {
  await post(`${apiBase}/api/meetings/bot/${meetingId}/thread`, token,
    JSON.stringify({ threadId }), { 'Content-Type': 'application/json' })
}

/** Whether the notes reached the meeting chat. */
export async function reportPosted({ apiBase, meetingId, token, ok }) {
  await post(`${apiBase}/api/meetings/bot/${meetingId}/posted`, token,
    JSON.stringify({ ok }), { 'Content-Type': 'application/json' })
}
