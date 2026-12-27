// The endpoints the bot calls while it is in a meeting:
//
//   POST /api/meetings/bot/:id/chunk      one audio segment (multipart)
//   POST /api/meetings/bot/:id/utterance  something just said, for a live reply
//   GET  /api/meetings/bot/:id/speech     wait for something to say
//   POST /api/meetings/bot/:id/chat       new messages from the meeting's chat
//   POST /api/meetings/bot/:id/screen     a picture of what is shown (JPEG)
//   POST /api/meetings/bot/:id/recap      notes so far, for the chat, while the meeting goes on
//   POST /api/meetings/bot/:id/thread     the meeting chat's id (for posting after the meeting)
//   POST /api/meetings/bot/:id/posted     whether the bot managed to post the notes
//   POST /api/meetings/bot/:id/wrapup     write the notes now; the bot is about to leave
//   GET  /api/meetings/bot/:id/notes      anything to post in the chat as it goes (never the notes: see share.js)
//   GET  /api/meetings/bot/:id/outbox     wait for something to post in the meeting chat (work it was asked to do)
//   POST /api/meetings/bot/:id/outbox     { id, ok }: whether it posted it
//   POST /api/meetings/bot/:id/asked      whether it managed to ask, in the chat, if everyone is happy to be recorded
//   POST /api/meetings/bot/:id/told       someone in the meeting told it to leave
//   POST /api/meetings/bot/:id/hush       someone talked over it: drop what it was about to say
//   POST /api/meetings/bot/:id/stop       the bot left
//   POST /api/meetings/bot/:id/fail       the bot could not do its job
//
// Served by whichever process does the meeting's work: the server itself on
// one computer, the meeting's own runner when hosted (see meeting-runner.js).

import { mkdir, writeFile, appendFile } from 'node:fs/promises'
import path from 'node:path'
import { timingSafeEqual } from 'node:crypto'
import * as store from './store.js'
import { hush, isPaused, notesPaused, pausedSpans, queueTranscription, transcribed, finish, waitForSpeech, queueUtterance, listenForNo, readSummary, screenSeen, writeRecap } from './pipeline.js'
import * as settings from './settings.js'
import { describeScreen } from './vision.js'
import { chatText } from './chat-format.js'
import { tasksFromChat, waitForOutbox, ackOutbox, putBack } from './tasks.js'
import { readBody, send } from './respond.js'
import { normaliseSpeechContext, participantNames } from './speakers.js'
import { HOSTED } from './config.js'
import { toldToGo, typedToGo, keepNothing, farewell } from './consent.js'

// Meetings started from the web app each get their own token, issued at launch
// and checked against that meeting alone. This shared value is only for a bot
// started by hand with `docker run`, for a meeting id the app has never seen,
// and never when hosted.
export const HAND_RUN_TOKEN = process.env.BOT_TOKEN || 'dev-token'

/**
 * Minimal multipart/form-data parser.
 *
 * Only handles what the bot sends: one binary `audio` part and optional
 * `participants` and `speechContext` text parts.
 */
function parseMultipart(buffer, boundary) {
  const parts = []
  const sep = Buffer.from(`--${boundary}`)
  let start = buffer.indexOf(sep)
  if (start === -1) return parts

  while (start !== -1) {
    const next = buffer.indexOf(sep, start + sep.length)
    if (next === -1) break

    // Skip past the boundary line, then split headers from body on a blank line.
    let cursor = start + sep.length
    if (buffer[cursor] === 0x0d && buffer[cursor + 1] === 0x0a) cursor += 2
    const headerEnd = buffer.indexOf('\r\n\r\n', cursor)
    if (headerEnd === -1 || headerEnd > next) { start = next; continue }

    const headers = buffer.slice(cursor, headerEnd).toString('utf8')
    // The trailing CRLF before the next boundary is not part of the content.
    const body = buffer.slice(headerEnd + 4, next - 2)

    const name = /name="([^"]*)"/.exec(headers)?.[1]
    const filename = /filename="([^"]*)"/.exec(headers)?.[1]
    if (name) parts.push({ name, filename, body })

    start = next
  }
  return parts
}

function authorised(req, rec) {
  const token = rec?.token ?? (HOSTED ? null : HAND_RUN_TOKEN)
  if (!token) return false
  const given = Buffer.from(req.headers.authorization || '')
  const expected = Buffer.from(`Bearer ${token}`)
  return given.length === expected.length && timingSafeEqual(given, expected)
}

const ROUTE = /^\/api\/meetings\/bot\/([^/]+)\/(chunk|stop|fail|speech|utterance|wrapup|notes|chat|screen|recap|thread|posted|outbox|asked|told|hush)(?:\?.*)?$/

/** Handle the request if it is the bot's; false if it is not. */
export async function handleBotRequest(req, res) {
  const m = ROUTE.exec(req.url || '')
  if (!m) return false
  let id
  try { id = decodeURIComponent(m[1]) } catch { send(res, 404, { error: 'not_found' }); return true }
  await handleBot(req, res, id, m[2])
  return true
}

async function handleBot(req, res, meetingId, action) {
  const method = action === 'speech' || action === 'notes' ? 'GET' : 'POST'
  if (req.method !== method && !(action === 'outbox' && req.method === 'GET')) return send(res, 404, { error: 'not_found' })
  // The id becomes a folder name; nothing path-shaped gets near the disk.
  if (!store.ID_PATTERN.test(meetingId)) return send(res, 404, { error: 'not_found' })

  const rec = await store.get(meetingId)
  // The bot retries 5xx but gives up on 4xx, so an auth failure stops it
  // cleanly rather than making it hammer the endpoint.
  if (!authorised(req, rec)) return send(res, 401, { error: 'unauthorized' })

  const dir = store.meetingDir(meetingId)

  try {
    // GET …/speech — the bot waits here (up to 20 s) for the next thing to
    // say, and gets it the moment it is ready. 204 when nothing came.
    // POST …/hush — someone talked over the bot: drop what it was about to say.
    if (action === 'hush') { hush(meetingId); res.writeHead(204); return res.end() }

    if (action === 'speech') {
      const next = await waitForSpeech(meetingId, 20000)
      if (res.destroyed) return
      if (!next) { res.writeHead(204); return res.end() }
      res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': next.audio.length })
      return res.end(next.audio)
    }

    // POST …/utterance — one thing someone just said, sent the moment they
    // paused, so the bot can answer without waiting for a segment to fill.
    if (action === 'utterance') {
      const audio = await readBody(req, 5 * 1024 * 1024)
      send(res, 202, { ok: true })
      if (rec?.talk && audio.length > 44) queueUtterance(meetingId, audio)
      // Notes only: just in case it is being told to leave.
      else if (rec && audio.length > 44) listenForNo(meetingId, audio)
      return
    }

    // POST …/told — someone wrote "Buddy, please leave" in the chat. The bot is
    // on its way out; this settles whether anything is kept (consent.js).
    if (action === 'told') return send(res, 200, await toldToGo(meetingId, { quiet: true }))

    if (action === 'asked') {
      let ok = false
      try { ok = JSON.parse((await readBody(req, 4096)).toString('utf8')).ok === true } catch { /* ignore */ }
      await store.update(meetingId, { askedInChat: ok })
      return send(res, 200, { ok: true })
    }

    // Told no: nothing more is taken in, whatever is still on its way.
    if (rec?.declined && ['chunk', 'chat', 'screen'].includes(action)) {
      await readBody(req)
      return send(res, 200, { ok: true, keep: false })
    }

    if (action === 'chunk') {
      const contentType = req.headers['content-type'] || ''
      const boundary = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType)?.[1]
        || /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType)?.[2]
      if (!boundary) return send(res, 400, { error: 'expected multipart/form-data' })

      const parts = parseMultipart(await readBody(req), boundary.trim())
      const audio = parts.find(p => p.name === 'audio')
      const participants = parts.find(p => p.name === 'participants')
      const contextPart = parts.find(p => p.name === 'speechContext')
      let speechContext = null
      try { if (contextPart && contextPart.body.length <= 512 * 1024) speechContext = normaliseSpeechContext(JSON.parse(contextPart.body.toString('utf8'))) } catch { /* keep audio, unknown speaker */ }

      if (!audio) return send(res, 400, { error: 'missing audio part' })

      // Paused ("Buddy, give us five minutes"): nothing heard in the pause is
      // kept. A piece that is all pause is not saved at all; one that
      // straddles it is cut after it is transcribed (pipeline.js). Without
      // its timing, a piece that arrives in or just after a pause goes.
      const begun = Date.parse(speechContext?.recordingStartedAt || '')
      if (Number.isFinite(begun)) {
        const start = begun + speechContext.startMs, end = begun + speechContext.endMs
        if (pausedSpans(meetingId, start, end).reduce((n, [a, b]) => n + b - a, 0) >= end - start) return send(res, 200, { ok: true, paused: true })
      } else if (notesPaused(meetingId)) return send(res, 200, { ok: true, paused: true })

      await mkdir(dir, { recursive: true })

      const segment = (rec?.segments ?? 0) + 1
      // The filename is the bot's; strip anything path-like before using it.
      const name = path.basename(audio.filename || '') || `segment-${String(segment).padStart(5, '0')}.webm`
      await writeFile(path.join(dir, name), audio.body)

      if (participants) {
        // Participants can change mid-meeting, so this is a log rather than a
        // single value.
        let seen = []
        try { seen = participantNames(JSON.parse(participants.body.toString('utf8'))) } catch { /* malformed metadata must not drop audio */ }
        await appendFile(
          path.join(dir, 'participants.jsonl'),
          JSON.stringify({ at: new Date().toISOString(), participants: seen }) + '\n',
        )
      }

      if (speechContext) await appendFile(path.join(dir, 'speaker-timeline.jsonl'),
        JSON.stringify({ segment, file: name, ...speechContext }) + '\n')

      if (rec) {
        // The first audio is the first sign the bot was let in: the protocol
        // has no separate "admitted" call, and does not need one.
        const changes = { segments: segment, lastSegmentAt: new Date().toISOString() }
        const arrived = rec.status === 'starting' || rec.status === 'joining'
        if (arrived) Object.assign(changes, { status: 'recording', recordingSince: new Date().toISOString() })
        await store.update(meetingId, changes)
      }

      console.log(`[chunk] ${meetingId} #${segment} ${name} (${audio.body.length} bytes)`)

      // Queue the segment for transcription and return immediately — the bot
      // is mid-meeting and should never be left waiting on our model.
      queueTranscription(meetingId, path.join(dir, name), segment, speechContext)
      return send(res, 200, { ok: true, segment })
    }

    if (action === 'stop') {
      console.log(`[stop]  ${meetingId} — ${rec?.segments ?? '?'} segments`)

      // Answer the bot first. It is shutting its container down and has no
      // reason to sit through a summarisation call to do it.
      send(res, 200, { ok: true, segments: rec?.segments })

      if (rec && !store.ACTIVE.has(rec.status)) return
      const endedAt = new Date().toISOString()

      if (rec?.declined) {
        await store.update(meetingId, { status: 'cancelled', endedAt, segments: 0, screens: 0 })
        await transcribed(meetingId)
        await keepNothing(meetingId)
        console.log(`[leave] ${meetingId} — nothing kept`)
        return
      }

      if (rec && rec.segments === 0) {
        // Left before it was let in: nothing to transcribe or summarise.
        await store.update(meetingId, rec.stopRequested
          ? { status: 'cancelled', endedAt }
          : { status: 'failed', endedAt, error: 'Buddy left before it recorded anything.' })
        return
      }

      if (rec) await store.update(meetingId, { status: 'summarising', endedAt })
      await finish(meetingId)
      return
    }

    // POST …/chat — messages written in the meeting's chat, as the bot sees
    // them. Kept beside the transcript; the notes use both.
    if (action === 'chat') {
      let messages = []
      try { messages = JSON.parse((await readBody(req, 512 * 1024)).toString('utf8')).messages || [] } catch { return send(res, 400, { error: 'bad messages' }) }
      const at = new Date().toISOString()
      // "Buddy, please leave the meeting": it goes, and what is kept is settled first.
      const botName = rec?.botName || 'Buddy', itself = m => typeof m.from === 'string' && m.from.toLowerCase().startsWith(botName.toLowerCase())
      if (messages.slice(0, 200).some(m => typeof m?.text === 'string' && !m.old && !itself(m) && typedToGo(m.text, botName))) {
        const { declined } = await toldToGo(meetingId, { quiet: true })
        if (declined) return send(res, 200, { ok: true, leave: true })
        res.leave = true
      }
      const lines = isPaused(meetingId) ? [] : messages.slice(0, 200).filter(m => typeof m?.text === 'string' && m.text.trim()).map(m => JSON.stringify({
        at, from: typeof m.from === 'string' && m.from ? m.from.slice(0, 120) : 'Someone',
        ...(typeof m.time === 'string' ? { time: m.time.slice(0, 40) } : {}), text: m.text.slice(0, 4000),
      }))
      if (lines.length) {
        await mkdir(dir, { recursive: true })
        await appendFile(path.join(dir, 'meeting-chat.jsonl'), lines.join('\n') + '\n')
        console.log(`[chat]  ${meetingId} — ${lines.length} message(s) from the meeting chat`)
      }
      send(res, 200, { ok: true, ...(res.leave ? { leave: true } : {}) })
      // "@Buddy draft the rollout plan": work to do, posted here when done.
      tasksFromChat(meetingId, messages.slice(0, 200).filter(m => !m?.old)).catch(e => console.error(`[task]  ${meetingId} — ${e.message}`))
      return
    }

    // GET …/outbox — the bot waits here (up to 20 s) for something to post in
    // the meeting chat: work someone asked it to do (tasks.js). 204 when
    // nothing came. POST …/outbox — { id, ok }: whether it managed to.
    if (action === 'outbox') {
      if (req.method === 'POST') {
        let body = {}
        try { body = JSON.parse((await readBody(req, 4096)).toString('utf8')) } catch { /* ignore */ }
        return send(res, 200, { ok: ackOutbox(meetingId, String(body.id || ''), body.ok === true) })
      }
      const next = await waitForOutbox(meetingId, 20000)
      // The bot gave up waiting: it never got this, so it can have it next time.
      if (res.destroyed) { if (next) putBack(meetingId, next.id); return }
      if (!next) { res.writeHead(204); return res.end() }
      return send(res, 200, next)
    }

    // POST …/screen — a picture of what is being shown. Read it now: a camera
    // is thrown away unread and the bot told never to send that video again;
    // a shared screen is kept with what it showed.
    if (action === 'screen') {
      const jpeg = await readBody(req, 8 * 1024 * 1024)
      if (settings.get().readScreens === false) return send(res, 200, { keep: false })
      if (isPaused(meetingId)) return send(res, 200, { kind: 'unread' })
      const seen = await describeScreen(jpeg).catch(e => { console.error(`[screen] ${meetingId} could not read: ${e.message}`); return undefined })
      if (seen === null) {
        console.log(`[screen] ${meetingId} — nothing set up can read pictures; not keeping them`)
        return send(res, 200, { keep: false })
      }
      if (!seen) return send(res, 200, { kind: 'unread' })
      if (seen.kind === 'camera') return send(res, 200, { kind: 'camera' })
      await mkdir(dir, { recursive: true })
      const n = ((await store.get(meetingId))?.screens ?? 0) + 1
      const file = `screen-${String(n).padStart(4, '0')}.jpg`
      await writeFile(path.join(dir, file), jpeg)
      const entry = { at: new Date().toISOString(), file, text: seen.text }
      await appendFile(path.join(dir, 'screens.jsonl'), JSON.stringify(entry) + '\n')
      await store.update(meetingId, { screens: n })
      screenSeen(meetingId, seen.text)
      console.log(`[screen] ${meetingId} #${n} read (${seen.text.length} characters)`)
      return send(res, 200, { kind: 'screen' })
    }

    // POST …/recap — someone asked for a recap during the meeting.
    if (action === 'recap') {
      const text = await writeRecap(meetingId).catch(e => { console.error(`[sum]   ${meetingId} recap failed: ${e.message}`); return null })
      return send(res, 200, { text: text ? notesForChat(text, rec?.botName, { soFar: true }) : null })
    }

    // POST …/thread — the meeting chat's id, seen by the bot in the page.
    if (action === 'thread') {
      let id = null
      try { id = JSON.parse((await readBody(req, 4096)).toString('utf8')).threadId } catch { /* ignore */ }
      if (typeof id === 'string' && /^19:[\w.-]+@thread\.(v2|tacv2|skype)$/.test(id) && rec?.chatThreadId !== id) {
        await store.update(meetingId, { chatThreadId: id })
        console.log(`[chat]  ${meetingId} — meeting chat found`)
      }
      return send(res, 200, { ok: true })
    }

    // POST …/posted — whether what it had to post reached the meeting chat.
    if (action === 'posted') {
      let ok = false
      try { ok = JSON.parse((await readBody(req, 4096)).toString('utf8')).ok === true } catch { /* ignore */ }
      if (ok && !rec?.declined) await store.update(meetingId, { notesPosted: ok })
      return send(res, 200, { ok: true })
    }

    // POST …/wrapup — the bot is about to leave and will post the notes in the
    // meeting's chat on its way out: write them now rather than after it goes.
    if (action === 'wrapup') {
      if (rec && !rec.declined && ['starting', 'joining', 'recording'].includes(rec.status) && rec.segments > 0) {
        await store.update(meetingId, { status: 'summarising', endedAt: new Date().toISOString() })
        finish(meetingId).catch(e => console.error(`[sum]   ${meetingId} failed: ${e.message}`))
        console.log(`[stop]  ${meetingId} — wrapping up; notes for the meeting chat`)
      }
      return send(res, 202, { ok: true })
    }

    // GET …/notes — what the bot should post in the chat as it goes. Not the
    // notes: those are the owner's to look over and share (share.js). Only, if
    // it was told no at the start, a goodbye.
    if (action === 'notes') return send(res, 200, rec?.declined ? { post: true, text: farewell } : { post: false, text: null })

    if (action === 'fail') {
      const body = (await readBody(req)).toString('utf8')
      let reason = body, notLetIn = false
      try { const told = JSON.parse(body); reason = told.reason ?? body; notLetIn = told.notLetIn === true } catch { /* not JSON */ }
      console.error(`[fail]  ${meetingId} — ${reason}`)
      if (rec && store.ACTIVE.has(rec.status)) {
        await store.update(meetingId, {
          status: 'failed',
          error: String(reason).slice(0, 500),
          ...(notLetIn ? { notLetIn } : {}),
          endedAt: new Date().toISOString(),
        })
      }
      return send(res, 200, { ok: true })
    }
  } catch (err) {
    console.error(`[error] ${meetingId} ${action}:`, err)
    // 5xx so the bot retries — a dropped segment is a hole in the transcript.
    if (!res.headersSent) return send(res, 500, { error: 'server_error' })
  }
}


/**
 * The notes as a chat message: plain text (a chat box does not render
 * markdown typed into it), kept short enough to read in a chat.
 */
export function notesForChat(summary, botName = 'Buddy', { soFar = false } = {}) {
  const text = chatText(summary, { more: '(The full notes and the transcript are in Buddy.)' })
  return `${soFar ? 'Meeting recap so far' : 'Meeting notes'} from ${botName}\n\n${text}`
}
