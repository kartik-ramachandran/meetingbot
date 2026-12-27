// What happens to a meeting's audio after it lands: transcribe each segment as
// it arrives, notice when someone speaks to the bot, and summarise the whole
// thing when the meeting ends.
//
// Everything is read back from the meeting's files rather than held in
// memory, so a summary written after a server restart still covers the whole
// meeting and not only the part since the restart. The live part (segments,
// mentions, replies) runs where the meeting's audio lands; writing the notes
// can run anywhere, reading the files from Blob Storage when hosted.

import { readImportedChat } from './teamschat.js'
import { writeFile, readFile, appendFile, rm, mkdir, readdir } from 'node:fs/promises'
import path from 'node:path'
import { transcribeSegment } from './transcribe.js'
import { summarise, warmCli } from './summarise.js'
import { mentions, nearlyNamed, namePattern, extractRequests, converse } from './requests.js'
import { summaryProvider } from './providers.js'
import { synthesize } from './tts.js'
import * as store from './store.js'
import * as files from './files.js'
import * as settings from './settings.js'
import { HOSTED } from './config.js'
import { participantNames, attributeTranscript, nameTheOnlyPerson, transcriptLine } from './speakers.js'
import { startTasks } from './tasks.js'
import { EventEmitter } from 'node:events'
import { askedToGo, toldToGo, keepNothing, question } from './consent.js'

// What a newly read screen showed, for the live conversation: the voice model
// cannot see, so it is told (see realtime.js) and can answer about it.
export const screens = new EventEmitter()
export function screenSeen(meetingId, text) {
  screens.emit('seen', meetingId, text)
}

const readLines = async (meetingId, name) => ((await readText(meetingId, name)) || '').split('\n')
  .flatMap(line => { try { return line.trim() ? [JSON.parse(line)] : [] } catch { return [] } })

/** What was shown on screen: [{ at, file, text }], oldest first. */
export const readScreens = meetingId => readLines(meetingId, 'screens.jsonl')

/** Messages the bot saw in the meeting's own chat: [{ at, from, text }]. */
export const readMeetingChat = meetingId => readLines(meetingId, 'meeting-chat.jsonl')

// Per meeting, a promise chain: segments are transcribed one at a time, in
// order, because a transcript stitched out of order is worse than one that
// lands a few seconds late.
const chains = new Map()

// Per meeting, what is needed to answer "did someone just ask me something?":
// the recent segments' text, the segments where the bot's name came up and
// have not been looked at yet, and a chain for those model calls — kept apart
// from transcription so a slow model never holds up the transcript.
const live = new Map()

function liveState(meetingId) {
  let state = live.get(meetingId)
  if (!state) {
    state = { texts: new Map(), pending: [], asks: Promise.resolve() }
    live.set(meetingId, state)
  }
  return state
}

const botNameOf = meetingId => store.cached(meetingId)?.botName || 'Buddy'

// "Buddy, give us five minutes": it stops talking and stops taking notes. No
// timer brings it back; it carries on when someone says its name to it, or
// when Resume is pressed in the app. The pause is kept on the meeting, so the
// app shows it and a restart does not quietly end it.
//
// The pause runs from when the request was said to when Buddy was called
// back. A piece of the recording that straddles either end keeps what was
// said outside the pause and loses only what was said in it (keptOutside).
// Without timing for a piece, it is all kept or all dropped: dropped if it
// arrived in a pause or just after one (a piece covers the 25 s before it).
const RESUME_GRACE_MS = 30_000
export const isPaused = meetingId => Boolean(store.cached(meetingId)?.pausedAt)
export function notesPaused(meetingId, now = Date.now()) {
  const rec = store.cached(meetingId)
  return Boolean(rec?.pausedAt) || now - Date.parse(rec?.resumedAt || 0) < RESUME_GRACE_MS
}

/** The parts of [start, end) (epoch ms) that fall in a pause, still open or over. */
export function pausedSpans(meetingId, start, end) {
  const rec = store.cached(meetingId)
  const all = [...(rec?.pauses || []), ...(rec?.pausedAt ? [{ from: rec.pausedAt, to: null }] : [])]
  return all.map(p => [Date.parse(p.from), p.to ? Date.parse(p.to) : Infinity])
    .filter(([a, b]) => a < end && b > start)
    .map(([a, b]) => [Math.max(a, start), Math.min(b, end)])
}

/** Pauses and carrying on, for the realtime voice (realtime.js). */
export const pausing = new EventEmitter()

export async function pauseNotes(meetingId, at = Date.now()) {
  if (isPaused(meetingId)) return
  await store.update(meetingId, { pausedAt: new Date(at).toISOString() })
  pausing.emit('change', meetingId, true)
  console.log(`[live]  ${meetingId} paused: not talking, not taking notes`)
}

export async function resumeNotes(meetingId, at = Date.now()) {
  const rec = await store.get(meetingId)
  if (!rec?.pausedAt) return false
  const from = rec.pausedAt, to = new Date(Math.max(at, Date.parse(from))).toISOString()
  await store.update(meetingId, { pausedAt: null, resumedAt: to, pauses: [...(rec.pauses || []), { from, to }] })
  pausing.emit('change', meetingId, false)
  const mins = Math.max(1, Math.round((Date.parse(to) - Date.parse(from)) / 60_000))
  await appendFile(path.join(store.meetingDir(meetingId), 'transcript.txt'),
    `[Notes paused for ${mins} minute${mins === 1 ? '' : 's'}: nothing said then was kept]\n`).catch(() => {})
  console.log(`[live]  ${meetingId} carried on after ${mins} min`)
  return true
}

export function queueTranscription(meetingId, file, segment, speechContext = null) {
  const previous = chains.get(meetingId) || Promise.resolve()
  const next = previous.then(async () => {
    try {
      // Spelling hints for the transcriber can be everyone ever seen; deciding
      // who "the only other person" is uses only the people steadily there.
      const people = await steadyAttendees(meetingId)
      const names = [botNameOf(meetingId), 'Buddy', 'Notetaker', ...new Set([...people, ...(speechContext?.participantNames || [])])]
      const heard = await transcribeSegment(file, { names, detailed: true })
      // A reply being worked out may be "Sure, I'll pause the notes": wait
      // for it, so the pause it starts is known before anything is kept.
      await (utterChains.get(meetingId) || Promise.resolve())
      const result = heard && await keptOutside(meetingId, file, heard, speechContext)
      const text = result?.text
      if (!text) return
      // Told no while this was being worked out: it is not written down.
      if (store.cached(meetingId)?.declined) return
      if (await noticeNo(meetingId, text) === 'declined') return
      const turns = nameTheOnlyPerson(attributeTranscript(result, speechContext, segment), people, [botNameOf(meetingId), 'Buddy', 'Notetaker'])
      await appendFile(path.join(store.meetingDir(meetingId), 'transcript-turns.jsonl'), turns.map(t => JSON.stringify(t)).join('\n') + '\n')
      await appendFile(path.join(store.meetingDir(meetingId), 'transcript.txt'), turns.map(transcriptLine).join('\n') + '\n')
      console.log(`[stt]   ${meetingId} #${segment} ${text.length} chars`)
      noticeRequests(meetingId, segment, turns.map(transcriptLine).join('\n'))
    } catch (e) {
      // A hole in the transcript is survivable; failing the upload is not.
      console.error(`[stt]   ${meetingId} #${segment} failed: ${e.message}`)
    }
  })
  chains.set(meetingId, next)
  return next
}

/**
 * What a piece of the recording heard outside any pause. The phrases said in
 * one are dropped, and in a WAV that stretch is made silent; a recording it
 * cannot cut is deleted. null when none of it is kept.
 */
async function keptOutside(meetingId, file, result, context) {
  const begun = Date.parse(context?.recordingStartedAt || '')
  if (!Number.isFinite(begun) || !context) {
    // No timing: as it was when it arrived (see bot-api.js).
    return result
  }
  const start = begun + context.startMs, end = begun + context.endMs
  const spans = pausedSpans(meetingId, start, end)
  if (!spans.length) return result
  const inPause = p => spans.some(([a, b]) => {
    const mid = start + (p.startMs + p.endMs) / 2
    return mid >= a && mid < b
  })
  const timed = (result.phrases || []).filter(p => Number.isFinite(p.startMs) && Number.isFinite(p.endMs))
  const phrases = timed.length === (result.phrases || []).length ? timed.filter(p => !inPause(p)) : []
  await silence(file, spans.map(([a, b]) => [a - start, b - start])).catch(() => rm(file, { force: true }))
  if (!phrases.length) return null
  return { ...result, text: phrases.map(p => p.text.trim()).join(' '), phrases }
}

/** Make [from, to) ms of a 16-bit PCM WAV silent; anything else is deleted. */
export async function silence(file, spans) {
  if (!file.toLowerCase().endsWith('.wav')) return rm(file, { force: true })
  const wav = await readFile(file)
  if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') return rm(file, { force: true })
  let at = 12, fmt = null
  while (at + 8 <= wav.length) {
    const id = wav.toString('ascii', at, at + 4), size = wav.readUInt32LE(at + 4)
    if (id === 'fmt ') fmt = { channels: wav.readUInt16LE(at + 10), rate: wav.readUInt32LE(at + 12), bits: wav.readUInt16LE(at + 22) }
    if (id === 'data' && fmt) {
      const frame = fmt.channels * fmt.bits / 8, data = at + 8, frames = Math.floor(Math.min(size, wav.length - data) / frame)
      for (const [a, b] of spans) {
        const from = Math.max(0, Math.floor(a / 1000 * fmt.rate)), to = Math.min(frames, Math.ceil(b / 1000 * fmt.rate))
        if (to > from) wav.fill(fmt.bits === 8 ? 128 : 0, data + from * frame, data + to * frame)
      }
      return writeFile(file, wav)
    }
    at += 8 + size + (size % 2)
  }
  return rm(file, { force: true })
}

/** When everything heard so far has been transcribed. */
export const transcribed = meetingId => chains.get(meetingId) || Promise.resolve()

const lastWords = new Map()      // meetingId -> the end of the last thing heard
/** Was that someone telling Buddy to leave? It can start in one piece of the recording and end in the next. */
async function noticeNo(meetingId, text) {
  const before = lastWords.get(meetingId) || ''
  lastWords.set(meetingId, text.slice(-60))
  if (!askedToGo(`${before} ${text}`, botNameOf(meetingId))) return null
  lastWords.delete(meetingId)
  return (await toldToGo(meetingId)).declined ? 'declined' : 'leaving'
}

/** Notes-only meetings: something just said, in case it was "Buddy, please leave the meeting". */
export function listenForNo(meetingId, audio) {
  const heardAt = Date.now()
  queueUtteranceWork(meetingId, async () => {
    // Said a while ago by now? The recording's own transcript will have it.
    if (Date.now() - heardAt > 20_000) return
    const dir = path.join(store.meetingDir(meetingId), 'live')
    await mkdir(dir, { recursive: true })
    const file = path.join(dir, `${heardAt}.wav`)
    await writeFile(file, audio)
    try {
      const text = await transcribeSegment(file, { names: [botNameOf(meetingId), 'Buddy'] })
      if (text && askedToGo(text, botNameOf(meetingId))) await toldToGo(meetingId)
    } finally { await rm(file, { force: true }) }
  })
}

/**
 * Called with each new piece of transcript. A mention is not looked at the
 * moment it lands: "Notetaker, action item —" often finishes in the next
 * segment, so it waits for one more segment (or the end of the meeting) to
 * have the rest of the sentence. Back-to-back mentions wait together and are
 * looked at in one go, so a request spanning two segments is found once.
 */
function noticeRequests(meetingId, segment, text) {
  const state = liveState(meetingId)
  state.texts.set(segment, text)
  const botName = botNameOf(meetingId)
  // In a talking meeting the live listener answers people (see
  // queueUtterance); segments are only for the transcript.
  if (talks(meetingId)) return
  const mentioned = mentions(text, botName)

  if (mentioned) state.pending.push(segment)
  if (!state.pending.length) return

  // In a conversation, answer as soon as the question looks finished rather
  // than waiting a whole segment: if the name is followed by a few words, the
  // question is probably all here. "TestBot, …" at the very end waits.
  const talking = talks(meetingId)
  const tail = mentioned ? text.split(namePattern(botName)).pop().trim().split(/\s+/).filter(Boolean).length : 0
  const finished = talking && mentioned && tail >= 4

  // Otherwise flush when the run of mentions ends, or has grown long enough
  // that the page should not wait any longer to show what was asked.
  if (finished || !mentioned || state.pending.length >= 4) {
    const run = state.pending
    state.pending = []
    queueRequestCheck(meetingId, run, segment)
  }
}

/** Whether this meeting's bot answers out loud. */
const talks = meetingId => Boolean(store.cached(meetingId)?.talk)

// Replies waiting for the bot to fetch and speak, per meeting. Small and
// short-lived: a reply nobody collects within a minute is no longer a reply.
const speech = new Map()

const fresh = i => i.keep || Date.now() - i.at < 60000
// Bots waiting for something to say: resolved the moment a reply is ready.
const listeners = new Map()

function queueSpeech(meetingId, item) {
  const list = (speech.get(meetingId) || []).filter(fresh)
  list.push({ ...item, at: Date.now() })
  speech.set(meetingId, list.slice(-5))
  const wake = listeners.get(meetingId)
  if (wake) { listeners.delete(meetingId); wake() }
}

// Someone talked over Buddy: what it was going to say next is dropped, and so
// is the rest of the answer it is still writing.
const hushes = new Map()     // meetingId -> how many times it has been hushed
export function hush(meetingId) {
  hushes.set(meetingId, (hushes.get(meetingId) || 0) + 1)
  speech.set(meetingId, (speech.get(meetingId) || []).filter(i => i.keep))
}

/**
 * Say an answer as it is written: each sentence goes to the voice, and on to
 * the bot, the moment it is whole, so the first is heard while the rest is
 * still being thought of. hear(textSoFar, done); then said() when it is all in.
 */
function sayAsItComes(meetingId) {
  const asOf = hushes.get(meetingId) || 0
  let spoken = 0, queue = Promise.resolve(), voice = null, firstAt = null
  const say = sentence => {
    queue = queue.then(async () => {
      if ((hushes.get(meetingId) || 0) !== asOf || !sentence.trim()) return
      const { provider, voice: v, audio } = await synthesize(sentence.trim())
      if ((hushes.get(meetingId) || 0) !== asOf) return
      voice ??= `${provider}:${v}`
      firstAt ??= Date.now()
      queueSpeech(meetingId, { audio, text: sentence.trim() })
    }).catch(e => console.error(`[say]   ${meetingId} failed: ${e.message}`))
  }
  return {
    hear(text, done) {
      const rest = text.slice(spoken)
      // Whole sentences only: one that ends the text so far may not have ended.
      const whole = /^[\s\S]*?[.!?…]["')\]]*(?=\s)/.exec(rest)
      if (whole && whole[0].trim().split(/\s+/).length >= 3) { spoken += whole[0].length; say(whole[0]); return this.hear(text, done) }
      if (done && rest.trim()) { spoken = text.length; say(rest) }
    },
    async said(reply) {
      this.hear(reply, true)
      await queue
      return { voice, firstAt, cut: (hushes.get(meetingId) || 0) !== asOf }
    },
  }
}

/** The next reply for the bot to say, or null. */
export function takeSpeech(meetingId) {
  const list = (speech.get(meetingId) || []).filter(fresh)
  const next = list.shift() || null
  speech.set(meetingId, list)
  return next
}

/**
 * Wait up to `ms` for a reply, so the bot hears about it the instant it is
 * ready instead of on its next poll.
 */
export function waitForSpeech(meetingId, ms) {
  const now = takeSpeech(meetingId)
  if (now) return Promise.resolve(now)
  return new Promise(resolve => {
    const timer = setTimeout(() => { listeners.delete(meetingId); resolve(null) }, ms)
    listeners.get(meetingId)?.()
    listeners.set(meetingId, () => { clearTimeout(timer); resolve(takeSpeech(meetingId)) })
  })
}

/**
 * Make the hello while the bot is still joining, so it plays the moment the
 * bot is let in rather than several seconds later.
 */
export async function prepareGreeting(meetingId) {
  if (!talks(meetingId)) return
  const text = question(botNameOf(meetingId))
  try {
    const { provider, voice, audio } = await synthesize(text)
    queueSpeech(meetingId, { audio, text, keep: true })
    await appendFile(path.join(store.meetingDir(meetingId), 'conversation.jsonl'),
      JSON.stringify({ at: new Date().toISOString(), heard: '(joined the meeting)', reply: text, voice: `${provider}:${voice}` }) + '\n')
  } catch (e) {
    console.error(`[say]   ${meetingId} hello failed: ${e.message}`)
  }
}

// ---------------------------------------------------------------------------
// Live conversation. The bot posts each utterance the moment the speaker
// pauses; this transcribes it, and if the bot was addressed, answers at once.

const utterChains = new Map()
const recentSpeech = new Map()   // meetingId -> [{ at, text }], the last few
const waitingForRest = new Map() // meetingId -> { text, timer }: "Notetaker…" then a pause

export function queueUtterance(meetingId, audio) {
  const heardAt = Date.now()
  const previous = utterChains.get(meetingId) || Promise.resolve()
  const next = previous.then(() => handleUtterance(meetingId, audio, heardAt)).catch(e =>
    console.error(`[live]  ${meetingId} failed: ${e.message}`))
  utterChains.set(meetingId, next)
  return next
}

async function handleUtterance(meetingId, audio, heardAt) {
  // While Whisper writes down what was said, Claude Code gets started.
  warmCli().catch(() => {})
  const dir = path.join(store.meetingDir(meetingId), 'live')
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, `${heardAt}.wav`)
  await writeFile(file, audio)
  const botName = botNameOf(meetingId)
  let text
  try {
    text = await transcribeSegment(file, { names: [botName, 'Buddy', 'Notetaker', ...(await readAttendees(meetingId))] })
  } finally {
    if (isPaused(meetingId)) await rm(file, { force: true })
    // Keep the last few for troubleshooting; they go when the meeting does.
    const kept = (await readdir(dir)).filter(f => f.endsWith('.wav')).sort()
    for (const old of kept.slice(0, -10)) await rm(path.join(dir, old), { force: true })
  }
  const sttMs = Date.now() - heardAt
  if (!text) { console.log(`[live]  ${meetingId} heard nothing it could transcribe (${path.basename(file)})`); return }
  console.log(`[live]  ${meetingId} heard ${text.split(/\s+/).length} words (${sttMs}ms)`)

  if (askedToGo(text, botName)) { await toldToGo(meetingId); return }

  const recent = recentSpeech.get(meetingId) || []
  if (!isPaused(meetingId)) recent.push({ at: heardAt, text })
  recentSpeech.set(meetingId, recent.slice(-20))

  // "Notetaker," … pause … "what did we decide?" arrives as two utterances.
  const held = waitingForRest.get(meetingId)
  if (held) {
    clearTimeout(held.timer)
    waitingForRest.delete(meetingId)
    return respond(meetingId, `${held.text} ${text}`, heardAt, sttMs)
  }
  // The name usually arrives garbled (the audio clips the start of a
  // sentence), so an exact match cannot be the gate. Anything of a few words
  // goes to the model, which decides whether it was said to the bot.
  if (!mentions(text, botName)) {
    if (text.split(/\s+/).filter(Boolean).length < 3) return
    if (await onlyWhenNamed(meetingId, text, botName, heardAt)) return
    return respond(meetingId, text, heardAt, sttMs)
  }

  const after = text.split(namePattern(botName)).pop().trim().split(/\s+/).filter(Boolean).length
  if (after < 2) {
    // Only the name so far: give the rest of the sentence up to 2 seconds.
    const timer = setTimeout(() => {
      waitingForRest.delete(meetingId)
      queueUtteranceWork(meetingId, () => respond(meetingId, text, heardAt, sttMs))
    }, 2000)
    waitingForRest.set(meetingId, { text, timer })
    return
  }
  return respond(meetingId, text, heardAt, sttMs)
}

const answeredAt = new Map()     // meetingId -> when it last answered someone

/**
 * Claude on the person's own account takes a few seconds each time, and they
 * share its limits: asked about every sentence, it would fall behind the
 * meeting. So it is asked when the name came up, or something like it, or
 * when this may be a reply to what Buddy just said.
 */
async function onlyWhenNamed(meetingId, text, botName, heardAt) {
  if (isPaused(meetingId)) return true
  if (await summaryProvider() !== 'claude-cli' || nearlyNamed(text, botName)) return false
  const keepingUp = Date.now() - heardAt < 8000
  return !(keepingUp && heardAt - (answeredAt.get(meetingId) ?? -Infinity) < 45_000)
}

function queueUtteranceWork(meetingId, work) {
  const previous = utterChains.get(meetingId) || Promise.resolve()
  utterChains.set(meetingId, previous.then(work).catch(e => console.error(`[live]  ${meetingId} failed: ${e.message}`)))
}

async function respond(meetingId, text, heardAt, sttMs) {
  const botName = botNameOf(meetingId)
  const transcriptSoFar = (await readTranscript(meetingId)) || ''
  const recent = (recentSpeech.get(meetingId) || []).filter(r => r.at < heardAt).map(r => r.text).join(' ')
  const llmStart = Date.now()
  const voice = sayAsItComes(meetingId)
  const wasQuiet = isPaused(meetingId)
  const { provider, reply, quiet, requests } = await converse({
    botName,
    attendees: await readAttendees(meetingId),
    earlier: `${transcriptSoFar.slice(-3000)}\n${recent}`,
    text,
    quiet: wasQuiet,
    onReply: (so, done) => voice.hear(so, done),
  })
  const llmMs = Date.now() - llmStart
  await saveRequests(meetingId, requests, 0)
  if (quiet) { await pauseNotes(meetingId, heardAt); answeredAt.delete(meetingId) }
  else if (reply && wasQuiet) await resumeNotes(meetingId, heardAt)
  if (!reply) return
  const { voice: spokeWith, firstAt, cut } = await voice.said(reply)
  // No follow-up window after "Sure, I'll keep quiet": what comes next is
  // people talking to each other.
  if (!quiet) answeredAt.set(meetingId, Date.now())
  const firstMs = firstAt ? firstAt - heardAt : null
  const entry = { at: new Date().toISOString(), heard: text.slice(0, 600), reply, voice: spokeWith, ...(cut ? { cut: true } : {}),
    timing: { sttMs, llmMs, firstVoiceMs: firstMs, provider } }
  await appendFile(path.join(store.meetingDir(meetingId), 'conversation.jsonl'), JSON.stringify(entry) + '\n')
  await appendFile(path.join(store.meetingDir(meetingId), 'transcript.txt'), `[${botName} replied: ${reply}]\n`)
  console.log(`[live]  ${meetingId} started answering ${firstMs}ms after the pause (transcribe ${sttMs}, think ${llmMs}${cut ? ', talked over' : ''})`)
}

/** What was said to the bot and what it said back. */
export async function readConversation(meetingId) {
  const log = await readText(meetingId, 'conversation.jsonl')
  if (!log) return []
  return log.split('\n').filter(l => l.trim()).flatMap(line => {
    try { return [JSON.parse(line)] } catch { return [] }
  })
}

/**
 * One model call for a run of mentions, with a segment of context either side.
 * Consecutive mentions share a call so the same request is not found twice.
 */
function queueRequestCheck(meetingId, segments, through) {
  const state = liveState(meetingId)
  state.asks = state.asks.then(async () => {
    const first = Math.min(...segments)
    const last = Math.max(...segments)
    const text = (n) => state.texts.get(n) || ''
    const window = []
    for (let n = first; n <= last; n++) window.push(text(n))

    try {
      const botName = botNameOf(meetingId)
      const attendees = await readAttendees(meetingId)
      const after = through > last ? text(last + 1) : ''
      let provider, requests, reply = null
      if (talks(meetingId)) {
        const earlier = [...state.texts.entries()].filter(([n]) => n < first).map(([, t]) => t).join(' ')
        ;({ provider, requests, reply } = await converse({ botName, attendees, earlier, text: window.join(' '), after }))
        if (reply) await speak(meetingId, window.join(' '), reply)
      } else {
        ;({ provider, requests } = await extractRequests({
          botName, attendees, before: text(first - 1), text: window.join(' '), after,
        }))
      }
      const fresh = await saveRequests(meetingId, requests, first)
      console.log(`[ask]   ${meetingId} #${first}-${last} — ${fresh.length} request(s)${reply ? ', replied' : ''}${provider ? ` via ${provider}` : ''}`)
    } catch (e) {
      // The mention stays in the transcript; the summary can still pick it up.
      console.error(`[ask]   ${meetingId} #${first}-${last} failed: ${e.message}`)
    }
  })
  return state.asks
}

/** Keep what was asked for, once: the same words can reach two checks. */
export async function saveRequests(meetingId, requests, segment) {
  // Work to do, rather than something to note down: it runs in the background
  // and its result is posted in the meeting chat (see tasks.js).
  const work = requests.filter(r => r.kind === 'task')
  if (work.length) startTasks(meetingId, work, { from: 'speech' }).catch(e => console.error(`[task]  ${meetingId} could not start: ${e.message}`))
  requests = requests.filter(r => r.kind !== 'task')
  const seen = await readRequested(meetingId)
  const key = r => r.text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  const known = new Set(seen.map(key))
  const quotes = new Set(seen.map(r => r.quote).filter(Boolean))
  const fresh = []
  for (const r of requests) {
    if (known.has(key(r)) || (r.quote && quotes.has(r.quote))) continue
    known.add(key(r)); if (r.quote) quotes.add(r.quote)
    fresh.push(r)
  }
  for (const r of fresh) {
    await appendFile(
      path.join(store.meetingDir(meetingId), 'requested.jsonl'),
      JSON.stringify({ at: new Date().toISOString(), segment, ...r }) + '\n',
    )
  }
  return fresh
}

/**
 * Turn a reply into speech, hand it to the bot, and keep a record: in the
 * conversation log for the page, and in the transcript so the final notes
 * know what the bot said. The recording never hears the bot itself.
 */
async function speak(meetingId, heard, reply, { transcript = true, timing } = {}) {
  const dir = store.meetingDir(meetingId)
  const entry = { at: new Date().toISOString(), heard: heard.slice(0, 600), reply, ...(timing ? { timing } : {}) }
  try {
    const { provider, voice, audio } = await synthesize(reply)
    queueSpeech(meetingId, { audio, text: reply })
    Object.assign(entry, { voice: `${provider}:${voice}` })
    console.log(`[say]   ${meetingId} — ${reply.length} characters (${provider}, ${audio.length} bytes)`)
  } catch (e) {
    entry.error = `Could not speak the reply: ${e.message}`
    console.error(`[say]   ${meetingId} failed: ${e.message}`)
  }
  await appendFile(path.join(dir, 'conversation.jsonl'), JSON.stringify(entry) + '\n')
  if (transcript) await appendFile(path.join(dir, 'transcript.txt'), `[${botNameOf(meetingId)} replied: ${reply}]\n`)
}

const readText = (meetingId, name) => files.readText(meetingId, name)

export const readTranscript = id => readText(id, 'transcript.txt')
export async function readTranscriptTurns(id) {
  const text = await readText(id, 'transcript-turns.jsonl')
  return (text || '').split('\n').flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } })
}
export const readSummary = id => readText(id, 'summary.md')

/** What people asked the notetaker to record, in the order they asked. */
export async function readRequested(meetingId) {
  const log = await readText(meetingId, 'requested.jsonl')
  if (!log) return []
  return log.split('\n').filter(l => l.trim()).flatMap(line => {
    try { return [JSON.parse(line)] } catch { return [] }
  })
}

/** Everyone the bot saw at any point, in the order they first appeared. */
export async function readAttendees(meetingId) {
  const log = await readText(meetingId, 'participants.jsonl')
  if (!log) return []
  const seen = new Set()
  for (const line of log.split('\n')) {
    if (!line.trim()) continue
    try { for (const name of participantNames(JSON.parse(line).participants)) seen.add(name) }
    catch { /* a torn line from a crash; skip it */ }
  }
  return [...seen]
}

/**
 * The people who were really there: names seen in at least a third of the
 * bot's looks at the meeting. Text that flashed past (a pop-up, a link that
 * happened to sit where a name would) does not count as a person.
 */
export async function steadyAttendees(meetingId) {
  const log = await readText(meetingId, 'participants.jsonl')
  if (!log) return []
  const counts = new Map()
  let looks = 0
  for (const line of log.split('\n')) {
    if (!line.trim()) continue
    try {
      const names = new Set(participantNames(JSON.parse(line).participants))
      // Nobody at all, not even the bot: the page could not be read, which
      // says nothing about who was there.
      if (!names.size) continue
      looks++
      for (const name of names) counts.set(name, (counts.get(name) || 0) + 1)
    } catch { /* a torn line from a crash; skip it */ }
  }
  return [...counts].filter(([, n]) => looks < 3 || n / looks >= 1 / 3).map(([name]) => name)
}

/**
 * At the end: if one person besides the notetaker was steadily there, the
 * lines nobody could be sure of are theirs. Rewrites the transcript to say so.
 */
async function nameLeftoverLines(meetingId) {
  const bots = [botNameOf(meetingId), 'Buddy', 'Notetaker'].map(n => n.toLowerCase())
  const others = (await steadyAttendees(meetingId)).filter(n => !bots.includes(n.toLowerCase()))
  if (others.length !== 1) return
  const turns = await readTranscriptTurns(meetingId)
  if (!turns.some(t => !t.speaker && t.attribution !== 'overlap')) return
  const named = nameTheOnlyPerson(turns, others, [])
  await files.writeText(meetingId, 'transcript-turns.jsonl', named.map(t => JSON.stringify(t)).join('\n') + '\n')
  // transcript.txt also holds the notetaker's own replies, so only the
  // unnamed lines change.
  const text = (await readTranscript(meetingId)) || ''
  await files.writeText(meetingId, 'transcript.txt', text.replace(/^(\[[^\]]*\]) Unknown speaker: /gm, `$1 ${others[0]}: `))
  console.log(`[stt]   ${meetingId} — unnamed lines given to ${others[0]}, the only other person there`)
}

// Notes being written, per meeting, so asking twice (the bot's stop and its
// container exiting, say) writes them once.
const finishing = new Map()

/**
 * Finish the transcript and summarise it. Best-effort: if summarisation fails
 * the transcript is still kept and the meeting still shows as done.
 */
export function finish(meetingId) {
  if (finishing.has(meetingId)) return finishing.get(meetingId)
  // Hosted, say "still working on it" while the notes are written, so another
  // copy of the server picks the meeting up if this one dies halfway.
  const beat = HOSTED ? setInterval(() => store.heartbeat(meetingId).catch(() => {}), 20_000) : null
  if (HOSTED) store.heartbeat(meetingId).catch(() => {})
  const run = writeNotes(meetingId).finally(() => { clearInterval(beat); finishing.delete(meetingId) })
  finishing.set(meetingId, run)
  return run
}

/** Everything the notes are written from, as it stands now. */
async function gatherForNotes(meetingId) {
  const transcript = (await readTranscript(meetingId)) || ''
  const bots = [botNameOf(meetingId), 'Buddy', 'Notetaker'].map(n => n.toLowerCase())
  const attendees = (await steadyAttendees(meetingId)).filter(n => !bots.includes(n.toLowerCase()))
  const rec = await store.get(meetingId)
  const requested = await readRequested(meetingId)
  // The chat the bot read during the meeting, and any imported afterwards
  // (the same messages can be in both: imported ones win).
  const imported = await readImportedChat(meetingId)
  const fromMeeting = await readMeetingChat(meetingId)
  const known = new Set((imported?.messages || []).map(m => m.text))
  const messages = [...(imported?.messages || []), ...fromMeeting.filter(m => !known.has(m.text))]
    .sort((a, b) => String(a.at).localeCompare(String(b.at)))
  const chat = messages.length ? { ...(imported || {}), messages } : null
  const shown = await readScreens(meetingId)
  return { transcript, attendees, requested, chat, shown, rec }
}

/**
 * Notes for the meeting so far, without ending it: for someone who asks the
 * notetaker for a recap while the meeting goes on. Returns the text, or null.
 */
export async function writeRecap(meetingId) {
  await (chains.get(meetingId) || Promise.resolve())
  const { transcript, attendees, requested, chat, shown, rec } = await gatherForNotes(meetingId)
  const result = await summarise(transcript, attendees, requested, chat, shown, rec?.recordingSince || rec?.createdAt)
  if (!result?.text) return null
  await files.writeText(meetingId, 'recap.md', result.text + '\n')
  console.log(`[sum]   ${meetingId} — recap so far, by ${result.provider}`)
  return result.text
}

async function writeNotes(meetingId) {
  await (chains.get(meetingId) || Promise.resolve())
  chains.delete(meetingId)
  answeredAt.delete(meetingId)
  // Ended while paused: the pause ends with it, and the notes say so.
  await resumeNotes(meetingId).catch(() => {})

  // A mention in the very last segment has no next segment to wait for.
  const state = live.get(meetingId)
  if (state) {
    if (state.pending.length) {
      queueRequestCheck(meetingId, state.pending, Math.max(...state.pending))
      state.pending = []
    }
    await state.asks
    live.delete(meetingId)
  }

  await nameLeftoverLines(meetingId).catch(e => console.error(`[stt]   ${meetingId} — could not name leftover lines: ${e.message}`))
  const { transcript, attendees, requested, chat, shown, rec } = await gatherForNotes(meetingId)

  try {
    const result = await summarise(transcript, attendees, requested, chat, shown, rec?.recordingSince || rec?.createdAt)
    if (!result) {
      console.log(`[sum]   ${meetingId} — summarisation is off, transcript kept`)
      await store.update(meetingId, { status: 'done', summaryProvider: null })
      return
    }
    await files.writeText(meetingId, 'summary.md', result.text + '\n')
    console.log(`[sum]   ${meetingId} — summarised by ${result.provider} (${result.text.length} characters)`)
    // For their owner to look over, change and share: nobody else is sent them (share.js).
    await files.writeText(meetingId, 'share.txt', '').catch(() => {})
    await store.update(meetingId, { status: 'done', summaryProvider: result.provider, notesTries: 0, ...(settings.get().postNotes !== false && rec?.share !== 'shared' ? { share: 'waiting' } : {}) })
  } catch (e) {
    const tries = (rec?.notesTries || 0) + 1
    console.error(`[sum]   ${meetingId} failed (try ${tries}): ${e.message}`)
    await store.update(meetingId, { status: 'done', summaryError: e.message, notesTries: tries })
    retryNotesLater(meetingId, tries)
  }
}

// A failed write-up is tried again by itself: the AI service may be down for a
// while, or a login may need renewing. After that, Try again on the meeting's page.
export const NOTES_RETRY_MS = [60_000, 5 * 60_000, 30 * 60_000]
const retrying = new Map()

/** Try the notes again in a while, unless that has been tried enough already. */
export function retryNotesLater(meetingId, tries) {
  const wait = NOTES_RETRY_MS[tries - 1]
  if (wait === undefined || retrying.has(meetingId)) return
  const timer = setTimeout(async () => {
    retrying.delete(meetingId)
    const moved = await store.transition(meetingId, 'done', { status: 'summarising', summaryError: null }).catch(() => null)
    if (moved) finish(meetingId)
  }, wait)
  timer.unref?.()
  retrying.set(meetingId, timer)
}

/**
 * The bot (or, hosted, its whole runner) is gone while the meeting still looks
 * active. Keep what it recorded and write the notes; or say it failed.
 */
export async function botGone(id, detail = '') {
  const now = await store.get(id)
  if (!now) return
  if (now.declined) {
    // Again, now that nothing is being written any more.
    if (store.ACTIVE.has(now.status)) await store.update(id, { status: 'cancelled', endedAt: new Date().toISOString(), segments: 0, screens: 0 })
    return keepNothing(id)
  }
  if (now.status === 'summarising') return finish(id)
  if (!['starting', 'joining', 'recording'].includes(now.status)) return
  if (now.segments > 0) {
    // It recorded something, then vanished.
    const moved = await store.transition(id, ['starting', 'joining', 'recording'], {
      status: 'summarising', endedAt: new Date().toISOString(),
      note: 'Buddy stopped unexpectedly; these notes cover what it recorded.' })
    if (moved) return finish(id)
    return
  }
  await store.transition(id, ['starting', 'joining', 'recording'], {
    status: 'failed',
    endedAt: new Date().toISOString(),
    error: `Buddy stopped unexpectedly${detail}.`,
  })
}

/**
 * The transcript by speaker, with the notetaker's own replies put in where
 * they were said. People's lines carry times from the start of the recording;
 * replies carry the clock time they were said, placed with the recording's
 * start (from the speaker timeline, else when the first audio arrived).
 */
export async function readTranscriptWithReplies(meetingId, rec) {
  const turns = await readTranscriptTurns(meetingId)
  const replies = (await readConversation(meetingId)).filter(c => c.reply && !c.error)
  if (!replies.length) return turns
  const first = ((await readText(meetingId, 'speaker-timeline.jsonl')) || '').split('\n')[0]
  let origin = null
  try { origin = Date.parse(JSON.parse(first).recordingStartedAt) } catch { /* no timeline */ }
  if (!Number.isFinite(origin)) origin = Date.parse(rec?.recordingSince || '')
  if (!Number.isFinite(origin)) return turns
  const botName = rec?.botName || 'Buddy'
  const out = [...turns]
  for (const c of replies) {
    const startMs = Math.max(0, Date.parse(c.at) - origin)
    const reply = { text: c.reply, startMs, endMs: startMs, speaker: botName, attribution: 'notetaker' }
    const at = out.findIndex(t => Number.isFinite(t.startMs) && t.startMs > startMs)
    out.splice(at === -1 ? out.length : at, 0, reply)
  }
  return out
}
