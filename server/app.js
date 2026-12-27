// The web app: a page for people who will never open a terminal, and the small
// JSON API behind it.
//
//   GET    /api/app/status              is everything ready to send a bot?
//   GET    /api/app/meetings            every meeting, newest first
//   POST   /api/app/meetings            { url, botName, avatar } — send a bot
//   GET    /api/app/meetings/:id        status, transcript, summary, attendees
//   GET    /api/app/meetings/:id/log    the bot's own output, for troubleshooting
//   POST   /api/app/meetings/:id/stop   ask the bot to leave (or cancel a scheduled one)
//   POST   /api/app/meetings/:id/retry  send a new bot to the same meeting, now
//   DELETE /api/app/meetings/:id        delete the recording and everything with it
//   GET    /api/auth/status             who is signed in
//   GET    /api/auth/login              send the browser to Microsoft to sign in
//                                       (?scope=chat also asks to read Teams chats)
//   GET    /api/auth/callback           Microsoft sends it back here
//   POST   /api/auth/logout             sign out
//   POST   /api/app/meetings/:id/chat   { link, range } — import a Teams chat
//   DELETE /api/app/meetings/:id/chat   remove the imported chat
//   POST   /api/app/meetings/:id/notes  write the notes again (with the chat)
//   GET    /api/app/settings            which services do what, and what else could
//   PUT    /api/app/settings            choose among the services already set up
//   GET    /api/app/voices?provider=…   the voices a voice service offers
//   POST   /api/app/voice-sample        { provider, voice, text } — hear a voice
//
// With Microsoft sign-in set up (MS_CLIENT_ID), everything under /api/app/
// needs a signed-in person, and each person sees only the meetings they sent.
// Settings, which apply to everyone, can be changed only by admins. Without
// it, anyone who can reach this server can send bots and read every
// transcript: fine on your own computer, and refused when hosted.

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as store from './store.js'
import * as files from './files.js'
import * as launcher from './launcher.js'
import { setup, catalog, summaryProvider } from './providers.js'
import { visionProvider } from './vision.js'
import * as storage from './storage.js'
import * as settings from './settings.js'
import { finish, botGone, readScreens, readMeetingChat, readTranscriptWithReplies, readTranscript, readTranscriptTurns, readSummary, readAttendees, readRequested, readConversation, prepareGreeting, retryNotesLater, pauseNotes, resumeNotes } from './pipeline.js'
import { VOICES, voiceProviders, voiceFor, listVoices, synthesize } from './tts.js'
import { realtimeConfigured, useRealtime, pickedVoice, REALTIME_VOICE } from './realtime.js'
import { estimate, hint, TALK_PER_HOUR, CLAUDE_MODELS, FREE } from './costs.js'
import { readBody, send } from './respond.js'
import * as auth from './auth.js'
import { handleAssistant, handleLook, handleRead } from './assistant.js'
import * as heartbeat from './heartbeat.js'
import * as pa from './pa.js'
import * as inbox from './inbox.js'
import { importChat, readImportedChat, removeChat } from './teamschat.js'
import { LIVE_WORK_HERE, BLOB, HOSTED, LAUNCHER } from './config.js'
import { leaving } from './consent.js'
import * as connections from './connections.js'
import * as share from './share.js'
import { readTasks } from './tasks.js'

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public')

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/look.css': ['look.css', 'text/css; charset=utf-8'],
  '/stage.js': ['stage.js', 'text/javascript; charset=utf-8'],
  '/fonts/bricolage.woff2': ['fonts/bricolage.woff2', 'font/woff2'],
  '/fonts/figtree.woff2': ['fonts/figtree.woff2', 'font/woff2'],
  '/fonts/figtree-ext.woff2': ['fonts/figtree-ext.woff2', 'font/woff2'],
  '/icons.js': ['icons.js', 'text/javascript; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
  '/buddy-logo.svg': ['buddy-logo.svg', 'image/svg+xml'],
  '/buddy-logo-light.svg': ['buddy-logo-light.svg', 'image/svg+xml'],
  '/avatar/renderer.js': ['../../bot/src/avatar/renderer.js', 'text/javascript; charset=utf-8'],
  '/avatar/expression.js': ['../../bot/src/avatar/expression.js', 'text/javascript; charset=utf-8'],
}

// Mirrors bot/src/join/index.js: the platforms the bot has a join flow for.
function platformOf(url) {
  const host = url.hostname.toLowerCase()
  if (host === 'meet.google.com') return 'google'
  if (/(^|\.)teams\.microsoft\.com$/.test(host) || /(^|\.)teams\.live\.com$/.test(host)) return 'microsoft'
  if (/(^|\.)zoom\.(us|com)$/.test(host)) return 'zoom'
  return null
}

/**
 * A meeting link, or just a meeting ID from an invite: 12-15 digits is a Teams
 * ID, 9-11 a Zoom one. Teams takes its passcode in the link (?p=), so it goes
 * there; Zoom asks for it on its join page, where the bot types it in.
 */
function meetingUrl(input, passcode) {
  const digits = input.replace(/[\s-]/g, '')
  if (/^\d{12,15}$/.test(digits)) input = `https://teams.microsoft.com/meet/${digits}`
  else if (/^\d{9,11}$/.test(digits)) input = `https://zoom.us/j/${digits}`
  let url
  try { url = new URL(input) } catch { url = null }
  if (!url || url.protocol !== 'https:') {
    throw fail(400, 'Paste the meeting link (starting with https://), or the meeting ID from the invite.')
  }
  if (passcode && /(^|\.)teams\.(microsoft|live)\.com$/.test(url.hostname) && url.pathname.startsWith('/meet/') && !url.searchParams.get('p')) {
    url.searchParams.set('p', passcode)
  }
  return url
}

function fail(status, message) {
  return Object.assign(new Error(message), { status })
}

async function readJson(req) {
  const raw = (await readBody(req, 16 * 1024)).toString('utf8')
  try { return JSON.parse(raw || '{}') } catch { throw fail(400, 'That request was not valid JSON.') }
}

/**
 * On one computer: keep an eye on a meeting's container. If it disappears
 * while the meeting still looks active, the bot died without saying so —
 * surface that instead of leaving "Recording" on screen forever.
 */
function watchMeeting(rec) {
  launcher.watch(rec.container, store.meetingDir(rec.id), async exitCode => {
    // The bot reports stop/fail before it exits; give a request that is still
    // in flight a moment to land before deciding it never will.
    await new Promise(r => setTimeout(r, 3000))
    await botGone(rec.id, exitCode != null ? ` (exit code ${exitCode})` : '')
  })
}

/**
 * On start: send scheduled bots when their time comes, and pick up what a
 * restart interrupted. On one computer, that is re-attaching to bots still
 * running and finishing notes that were cut off. Hosted, see reconcile().
 */
export async function resume({ port } = {}) {
  // Meetings kept while a chosen folder was away go back to it (storage.js).
  storage.keepGathering()
  startScheduler(port)
  if (launcher.MODE === 'queue') {
    setInterval(() => reconcile().catch(e => console.error(`[app]   reconcile: ${e.message}`)), 30_000).unref()
    return
  }
  for (const rec of await store.active()) {
    if (rec.container && ['joining', 'recording'].includes(rec.status)) watchMeeting(rec)
    if (rec.status === 'summarising') finish(rec.id)
    // A call it was hearing when the app closed: write up what there is.
    if (rec.platform === 'here' && ['starting', 'recording'].includes(rec.status)) botGone(rec.id).catch(() => {})
  }
  // Notes that failed before a restart get their next try.
  for (const rec of await store.list({ ownerId: null })) {
    if (rec.status === 'done' && rec.summaryError) retryNotesLater(rec.id, rec.notesTries || 1)
  }
  if (BLOB) startBlobCopies()
}

/**
 * On a server with Blob Storage set up: copy each meeting's files up as the
 * meeting goes, and once more after it ends, so recordings are kept off the
 * machine too. (Hosted, the meeting runner does this itself.)
 */
function startBlobCopies() {
  const copying = new Set()
  const tick = async () => {
    const live = new Set((await store.active()).filter(r => r.status !== 'scheduled').map(r => r.id))
    for (const id of new Set([...copying, ...live])) {
      try {
        await files.sync(id)
        if (live.has(id)) copying.add(id); else copying.delete(id)   // the last copy after it ended
      } catch (e) { console.error(`[files] ${id}: copy to Blob Storage failed: ${e.message}`) }
    }
  }
  setInterval(() => tick().catch(e => console.error(`[files] ${e.message}`)), 15_000).unref()
}

/** Bots in meetings, or on their way in, on this machine. */
async function busyBots() {
  return (await store.active()).filter(r => r.platform !== 'here' && ['starting', 'joining', 'recording'].includes(r.status)).length
}

// Hosted: a meeting runner says it is alive every 15 seconds.
const STALE_SECONDS = Number(process.env.RUNNER_STALE_SECONDS || 90)
// How long a meeting may wait on the queue for a runner before it is called off.
const START_MINUTES = Number(process.env.RUNNER_START_MINUTES || 15)

/**
 * Hosted, on every copy of the web app: meetings whose runner went quiet
 * (the container died, or ran out of time) are finished from what reached
 * Blob Storage; meetings no runner ever picked up are failed. Each meeting is
 * claimed by one copy only (see store.claimStale).
 */
async function reconcile() {
  for (const rec of await store.claimStale(STALE_SECONDS)) {
    console.log(`[app]   ${rec.id} — its runner went quiet; recovering (${rec.status})`)
    botGone(rec.id).catch(e => console.error(`[app]   ${rec.id} — recovery failed: ${e.message}`))
  }
  const cutoff = Date.now() - START_MINUTES * 60_000
  for (const rec of await store.active()) {
    if (rec.status !== 'starting' || new Date(rec.launchedAt || rec.createdAt).getTime() > cutoff) continue
    const failed = await store.transition(rec.id, 'starting', { status: 'failed', endedAt: new Date().toISOString(),
      error: `Buddy couldn’t join within ${START_MINUTES} minutes; every place was busy. Try again.` })
    if (failed) console.error(`[app]   ${rec.id} — never picked up from the queue`)
  }
}

/** Someone may see (and act on) a meeting only if they sent it. */
function mine(user, rec) {
  return Boolean(rec) && (user.local || rec.ownerId === user.id)
}

async function sendMeeting(req, res, port, user) {
  const { status, record } = await sendBuddy(await readJson(req), port, user)
  return send(res, status, record)
}

/** Send Buddy to a meeting in someone's calendar (pa.js), by its key. */
async function joinFromCalendar(user, port, key, { talk } = {}) {
  const { url, joinAt, title } = await pa.toJoin(user, key)
  const { record } = await sendBuddy({ url, joinAt, ...(typeof talk === 'boolean' ? { talk } : {}) }, port, user)
  // So that the meeting goes by its name, rather than "Microsoft Teams".
  if (title && !record.title) await store.update(record.id, { title: String(title).slice(0, 140) })
  return { ...record, title, startsAt: joinAt }
}

/** Send Buddy to a meeting: { status, record }. */
async function sendBuddy(body, port, user) {

  // A passcode, when the meeting has one. Kept on the server with the meeting
  // (a scheduled bot needs it later); never sent back to the browser or logged.
  const passcode = String(body.passcode || '').trim()
  if (passcode.length > 64 || /[\s<>"'`]/.test(passcode)) throw fail(400, 'That passcode doesn’t look right.')

  const url = meetingUrl(String(body.url || '').trim(), passcode)
  const platform = platformOf(url)
  if (!platform) {
    throw fail(400, 'That doesn’t look like a Google Meet, Microsoft Teams or Zoom link.')
  }

  const botName = String(body.botName || '').trim().slice(0, 60) || 'Buddy'
  // Buddy's own robot is the only character now; an older page may still ask for another.
  const avatarStyle = 'robot'

  // Now, or later: a join time more than a minute away schedules it.
  let joinAt = null
  if (body.joinAt) {
    const at = new Date(body.joinAt)
    if (Number.isNaN(at.getTime())) throw fail(400, 'That join time isn’t a date and time.')
    if (at.getTime() > Date.now() + 60_000) {
      if (at.getTime() > Date.now() + 60 * 86_400_000) throw fail(400, 'Join times can be up to 60 days ahead.')
      joinAt = at.toISOString()
    }
  }

  // Only a bot that joins now needs the bot service now; a scheduled one is
  // checked when its time comes.
  if (!joinAt) await requireBots()

  // Talks back when asked for this meeting (or by default when Settings says
  // so) and there is a voice to talk with. "Notes only" meetings say false.
  const wanted = typeof body.talk === 'boolean' ? body.talk : (settings.get().talk ?? true)
  const talk = wanted && (realtimeConfigured() || voiceProviders().length > 0)
  // One notetaker per meeting: if this person already has a bot in (or
  // joining) this meeting, hand back that one rather than paying for a second.
  if (settings.get().shareBots !== false) {
    const same = await store.findShared({ url: url.href, joinAt, ownerId: user.local ? null : user.id })
    if (same) {
      console.log(`[app]   ${same.id} — already has a notetaker; shared instead of sending another`)
      return { status: 200, record: { ...store.publicView(same), shared: true } }
    }
  }

  const rec = await store.create({ url: url.href, platform, botName, avatar: body.avatar !== false, avatarStyle, talk, joinAt, passcode,
    owner: user.local ? null : user })
  if (joinAt) console.log(`[app]   ${rec.id} — scheduled ${botName} for ${joinAt}`)
  else await launchRecord(rec, port)
  return { status: 201, record: store.publicView(await store.get(rec.id)) }
}

async function requireBots() {
  if (storage.busy()) throw fail(503, 'Buddy is moving its meetings to another folder. Try again in a moment.')
  const ready = await launcher.readiness()
  if (ready.launcher === 'queue') {
    if (!ready.dockerRunning) throw fail(503, 'Buddy service can’t be reached right now. Try again in a minute.')
    return
  }
  if (ready.launcher === 'process') {
    if (!ready.dockerRunning) throw fail(503, 'Buddy joins meetings through Microsoft Edge, which isn’t installed on this computer.')
    if (!ready.imagePresent) throw fail(503, 'Part of Buddy is missing. Reinstall it.')
  }
  if (!ready.dockerRunning) {
    throw fail(503, 'Buddy service isn’t running right now (Docker is not started). Ask whoever set this up to start it.')
  }
  if (!ready.imagePresent) {
    throw fail(503, 'Buddy hasn’t been installed on this computer yet. Ask whoever set this up to run the one-time setup.')
  }
  if (await busyBots() >= launcher.MAX_CONCURRENT) {
    throw fail(503, `Buddy is already in ${launcher.MAX_CONCURRENT} meetings, the most this computer runs at once. Try again when one finishes, or schedule it.`)
  }
}

/** Start the bot for a meeting record: now, or when its scheduled time comes. */
async function launchRecord(rec, port) {
  try {
    await store.update(rec.id, { status: 'starting', launchedAt: new Date().toISOString() })
    const container = await launcher.launch(await store.get(rec.id), { port })
    if (container) {
      await store.update(rec.id, { status: 'joining', container })
      watchMeeting(await store.get(rec.id))
    }
    // Make the hello now, while the bot is still in the lobby. (Hosted, its
    // runner does this; the realtime voice model says its own hello.)
    if (rec.talk && LIVE_WORK_HERE && !useRealtime()) prepareGreeting(rec.id).catch(() => {})
    console.log(`[app]   ${rec.id} — sent ${rec.botName} to ${rec.platform}${rec.talk ? '' : ' (notes only)'}${container ? '' : ' (queued)'}`)
  } catch (e) {
    console.error(`[app]   ${rec.id} — could not start the bot: ${e.message}`)
    await store.update(rec.id, { status: 'failed', error: `Buddy couldn’t be started: ${e.message}` })
  }
}

const JOIN_LEAD_MS = 10_000

/**
 * Send scheduled notetakers when their time comes, or just before, as joining
 * takes a few seconds. Checked every 15 seconds (every 5 on one computer);
 * the schedule lives in each meeting's record, so it survives a restart, and
 * a meeting whose time passed while the server was down is joined at once.
 * Every copy of the server checks; each due meeting goes to one of them.
 */
function startScheduler(port) {
  const tick = async () => {
    // On one machine, only as many as there are free bots; the rest wait (and
    // join late) for one to come free, for up to half an hour.
    const free = launcher.MODE !== 'queue' ? launcher.MAX_CONCURRENT - await busyBots() : Infinity
    if (free <= 0) {
      const late = Date.now() - 30 * 60_000
      for (const rec of await store.active()) {
        if (rec.status === 'scheduled' && new Date(rec.joinAt).getTime() < late) {
          await store.transition(rec.id, 'scheduled', { status: 'failed', endedAt: new Date().toISOString(),
            error: 'Buddy was busy in other meetings when this one started.' })
        }
      }
      return
    }
    const due = await store.claimDue(Math.min(20, free), JOIN_LEAD_MS)
    if (!due.length) return
    const ready = await launcher.readiness()
    for (const rec of due) {
      if (!ready.dockerRunning || !ready.imagePresent) {
        await store.update(rec.id, { status: 'failed', error: ready.launcher === 'queue'
          ? 'It was time to join, but Buddy couldn’t be reached.'
          : 'It was time to join, but Buddy wasn’t running (Docker not started or the bot not built).' })
        continue
      }
      await launchRecord(rec, port)
    }
  }
  setInterval(() => tick().catch(e => console.error('[app]   scheduler:', e.message)), launcher.MODE === 'queue' ? 15_000 : 5000).unref()
  tick().catch(e => console.error('[app]   scheduler:', e.message))
}

async function meetingDetail(res, rec) {
  const [transcript, summary, attendees, requested] = await Promise.all([
    readTranscript(rec.id), readSummary(rec.id), readAttendees(rec.id), readRequested(rec.id),
  ])
  // The hello is made ready in the lobby: until it has been let in, nobody has
  // heard it and nothing has been joined.
  const conversation = (await readConversation(rec.id)).filter(c => rec.recordingSince || c.heard !== '(joined the meeting)')
  const chat = await readImportedChat(rec.id)
  const transcriptTurns = await readTranscriptWithReplies(rec.id, rec)
  const [meetingChat, screens] = await Promise.all([readMeetingChat(rec.id), readScreens(rec.id)])
  // Work it was asked for that nobody but their owner has (tasks.js).
  const work = await Promise.all((await readTasks(rec.id).catch(() => [])).filter(t => t.status === 'kept' && t.file).map(async t => ({ asked: t.request, text: await files.readText(rec.id, t.file).catch(() => null) })))
  return send(res, 200, { ...store.publicView(rec), transcript, transcriptTurns, summary, attendees, requested, conversation, chat, meetingChat, screens, work: work.filter(w => w.text) })
}

async function meetingLog(res, rec) {
  let log = store.ACTIVE.has(rec.status) ? await launcher.logs(rec).catch(() => null) : null
  if (!log) log = await files.readText(rec.id, 'bot.log').catch(() => null)
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
  res.end(log || 'No log from Buddy yet.')
}

/**
 * Notes on a call from this computer (desktop/listen.js), where Buddy cannot
 * join: the desktop app hears it, and sends the sound as a bot would. Its
 * token goes back with it, as there is no bot to hand it to.
 */
async function startHere(req, res, user) {
  if (LAUNCHER !== 'process' || HOSTED) throw fail(404, 'Buddy can only do that in the Windows app.')
  if ((await store.active()).some(r => r.platform === 'here' && ['starting', 'recording'].includes(r.status))) throw fail(409, 'Buddy is already taking notes on a call.')
  const title = String((await readJson(req)).title || '').replace(/\s+/g, ' ').trim().slice(0, 120) || 'Call on this computer'
  const rec = await store.create({ url: '', platform: 'here', botName: 'Buddy', avatar: false, talk: false, owner: user.local ? null : user })
  await store.update(rec.id, { title, status: 'recording', recordingSince: new Date().toISOString() })
  console.log(`[app]   ${rec.id} — taking notes from this computer`)
  return send(res, 201, { id: rec.id, token: rec.token, title })
}

const gists = new Map()
/** The first sentence or two of a meeting's notes, for the list. Not where that means fetching every one. */
async function gistOf(rec) {
  if (HOSTED || rec.status !== 'done') return null
  if (!gists.has(rec.id)) {
    const notes = await readSummary(rec.id).catch(() => null)
    const said = /^#+\s*Summary\s*\n+([\s\S]*?)(?=\n#|$)/im.exec(notes || '')?.[1] || ''
    gists.set(rec.id, said.replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 220) || null)
  }
  return gists.get(rec.id)
}

// Someone in the meeting told Buddy to leave (consent.js): the same as pressing Stop.
leaving.on('go', async id => {
  try {
    await store.update(id, { stopRequested: true })
    const rec = await store.get(id)
    if (rec.platform === 'here') process.emit('notetaker:here-stop', id)
    else await launcher.stop(rec)
  } catch (e) { console.error(`[leave] ${id} — could not make it leave: ${e.message}`) }
})

async function stopMeeting(res, rec) {
  // A meeting still waiting for its time is simply called off.
  // A meeting still waiting for its time, or (hosted) for a runner to pick it
  // up, is simply called off.
  const waiting = rec.status === 'scheduled' || (rec.status === 'starting' && !rec.container)
  if (waiting && await store.transition(rec.id, ['scheduled', 'starting'], { status: 'cancelled', endedAt: new Date().toISOString() })) {
    console.log(`[app]   ${rec.id} — notetaker called off before it joined`)
    return send(res, 202, store.publicView(await store.get(rec.id)))
  }
  const now = await store.get(rec.id)
  if (!['starting', 'joining', 'recording'].includes(now.status)) {
    throw fail(409, 'Buddy has already left this meeting.')
  }
  await store.update(rec.id, { stopRequested: true })
  if (rec.platform === 'here') {
    process.emit('notetaker:here-stop', rec.id)
    return send(res, 202, store.publicView(await store.get(rec.id)))
  }
  // Not awaited: the bot leaves cleanly, which can take a while, and the page
  // polls for the result anyway.
  launcher.stop(now).catch(e => console.error(`[app]   ${rec.id} — stop failed: ${e.message}`))
  return send(res, 202, store.publicView(await store.get(rec.id)))
}

/**
 * Try a meeting again with a fresh bot. Done here, not by the page re-sending
 * the link, because the page only ever sees the link with its passcode masked.
 */
async function retryMeeting(res, rec, port, user) {
  if (rec.platform === 'here') throw fail(409, 'That was a call on this computer. Start again from the call.')
  if (rec.declined) throw fail(409, 'Someone there asked Buddy to leave. Check with them, then send it again from Meetings.')
  await requireBots()
  const again = await store.create({
    url: rec.url, platform: rec.platform, botName: rec.botName, avatar: rec.avatar,
    talk: rec.talk, passcode: rec.passcode || '', avatarStyle: rec.avatarStyle || 'robot',
    owner: user.local ? null : user,
  })
  await launchRecord(again, port)
  return send(res, 201, store.publicView(await store.get(again.id)))
}

async function deleteMeeting(res, rec) {
  if (store.ACTIVE.has(rec.status)) {
    throw fail(409, 'Stop the notetaker before deleting this meeting.')
  }
  await files.removeAll(rec.id)
  await store.remove(rec.id)
  console.log(`[app]   ${rec.id} — deleted`)
  res.writeHead(204)
  res.end()
}

/**
 * Choose among services that are already set up. Anything else is refused
 * with what it would need, rather than saved and quietly ignored.
 */
/** The Voice section of Settings: talk on or off, and who speaks in which voice. */
async function voiceCatalog() {
  const order = voiceProviders()
  const s = settings.get()
  return {
    talk: s.talk ?? true,
    realtime: realtimeConfigured() ? {
      deployment: process.env.AZURE_REALTIME_DEPLOYMENT,
      voice: REALTIME_VOICE,
      // Speaking with the voice picked below, rather than its own.
      picked: Boolean(pickedVoice()),
      on: s.realtime !== false,
      memory: s.realtimeMemory || 'all',
      cost: { all: hint(TALK_PER_HOUR.realtimeAll), '5m': hint(TALK_PER_HOUR.realtime5m) },
    } : null,
    standardCost: hint(FREE.has(await summaryProvider()) ? 0 : TALK_PER_HOUR.standard),
    chosen: s.voice || null,
    using: order[0] || null,
    backups: order.slice(1),
    options: Object.entries(VOICES).map(([id, v]) => ({
      id, label: v.label, detail: v.detail, needs: v.needs, available: v.available(), voice: voiceFor(id),
    })),
  }
}

async function fullCatalog() {
  const services = await catalog()
  const s = settings.get()
  return {
    ...services,
    voice: await voiceCatalog(),
    shareBots: s.shareBots !== false,
    postNotes: s.postNotes !== false,
    readScreens: s.readScreens !== false,
    // Which service looks at pictures (Help says where they go).
    vision: await visionProvider(),
    // Where meetings are kept, when this computer's own disk holds them.
    storage: await storage.info(),
    cost: estimate({
      transcription: services.transcription.using,
      summary: services.summary.using,
      anthropicModel: services.summary.anthropicModel,
      talk: s.talk ?? true,
      realtime: useRealtime(),
      realtimeMemory: s.realtimeMemory,
      hosted: launcher.MODE === 'queue',
    }),
  }
}

async function saveSettings(req, res) {
  const body = await readJson(req)
  const now = await catalog()
  const changes = {}

  if ('talk' in body) changes.talk = body.talk === null ? null : Boolean(body.talk)
  if ('realtime' in body) changes.realtime = body.realtime === null ? null : Boolean(body.realtime)
  if ('shareBots' in body) changes.shareBots = body.shareBots === null ? null : Boolean(body.shareBots)
  if ('postNotes' in body) changes.postNotes = body.postNotes === null ? null : Boolean(body.postNotes)
  if ('readScreens' in body) changes.readScreens = body.readScreens === null ? null : Boolean(body.readScreens)
  if ('realtimeMemory' in body) {
    if (body.realtimeMemory !== null && !['all', '5m'].includes(body.realtimeMemory)) throw fail(400, 'Memory is “all” or “5m”.')
    changes.realtimeMemory = body.realtimeMemory
  }
  if ('anthropicModel' in body) {
    if (body.anthropicModel !== null && !CLAUDE_MODELS.some(m => m.id === body.anthropicModel)) throw fail(400, 'That isn’t one of the Claude models.')
    changes.anthropicModel = body.anthropicModel
  }
  if ('voice' in body) {
    if (body.voice !== null) {
      const v = VOICES[body.voice]
      if (!v) throw fail(400, 'That isn’t one of the voice services.')
      if (!v.available()) throw fail(400, `${v.label} isn’t set up yet. ${v.needs}`)
    }
    changes.voice = body.voice
  }
  if (body.voices && typeof body.voices === 'object') {
    // One voice per service; merge so choosing a Kokoro voice keeps the Azure one.
    const merged = { ...(settings.get().voices || {}) }
    for (const [provider, voice] of Object.entries(body.voices)) {
      if (!VOICES[provider]) continue
      if (voice === null) delete merged[provider]
      else merged[provider] = String(voice).slice(0, 120)
    }
    changes.voices = merged
  }

  const pick = (key, group) => {
    if (!(key in body)) return
    if (body[key] === null) { changes[key] = null; return }
    const option = group.options.find(o => o.id === body[key])
    if (!option) throw fail(400, 'That isn’t one of the choices.')
    if (!option.available) throw fail(400, `${option.label} isn’t set up yet. ${option.needs}`)
    changes[key] = option.id
  }
  pick('transcription', now.transcription)
  pick('summary', now.summary)

  if ('fallback' in body) changes.fallback = body.fallback === null ? null : Boolean(body.fallback)

  if ('whisperModel' in body) {
    if (body.whisperModel !== null && !now.transcription.whisperModels.some(m => m.id === body.whisperModel)) {
      throw fail(400, 'That isn’t one of the Whisper models.')
    }
    changes.whisperModel = body.whisperModel
  }
  if ('ollamaModel' in body) {
    if (body.ollamaModel !== null && !now.summary.ollamaModels.some(m => m.id === body.ollamaModel)) {
      throw fail(400, 'That model isn’t installed in Ollama.')
    }
    changes.ollamaModel = body.ollamaModel
  }
  // Ollama chosen with no model yet: take the first installed one rather
  // than saving a choice that cannot work.
  const summary = 'summary' in changes ? changes.summary : settings.get().summary
  const model = 'ollamaModel' in changes ? changes.ollamaModel : settings.get().ollamaModel
  if (summary === 'ollama' && !model && !process.env.OLLAMA_MODEL) {
    changes.ollamaModel = now.summary.ollamaModels[0]?.id ?? null
  }

  await settings.save(changes)
  console.log(`[app]   settings changed: ${JSON.stringify(changes)}`)
  return send(res, 200, await fullCatalog())
}

async function serveStatic(req, res) {
  const entry = STATIC[new URL(req.url, 'http://x').pathname]
  if (!entry || (req.method !== 'GET' && req.method !== 'HEAD')) return false
  const [file, type] = entry
  const body = await readFile(path.join(PUBLIC, file))
  res.writeHead(200, {
    'Content-Type': type,
    'Cache-Control': 'no-cache',
    // Everything the page needs comes from this server; nothing else may load.
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  })
  res.end(req.method === 'HEAD' ? undefined : body)
  return true
}

async function handleAuth(req, res, pathname, port) {
  if (pathname === '/api/auth/status' && req.method === 'GET') return send(res, 200, await auth.status(req))
  if (pathname === '/api/auth/login' && req.method === 'GET') return auth.login(req, res, port)
  if (pathname === '/api/auth/callback' && req.method === 'GET') return auth.callback(req, res, port)
  if (pathname === '/api/auth/logout' && req.method === 'POST') {
    auth.checkOrigin(req, port)
    return auth.logout(req, res)
  }
  return send(res, 404, { error: 'not_found' })
}

async function chatAction(req, res, rec, user) {
  if (req.method === 'POST') {
    if (user.local) throw fail(400, 'Importing a Teams chat needs Microsoft sign-in, which isn’t set up here. See GUIDE.md in Buddy’s repository, “Signing in with Microsoft”.')
    const body = await readJson(req)
    const chat = await importChat(rec, user, {
      link: body.link,
      range: body.range === 'all' ? 'all' : 'meeting',
    })
    return send(res, 201, chat)
  }
  if (req.method === 'DELETE') {
    await removeChat(rec.id)
    res.writeHead(204)
    return res.end()
  }
  return send(res, 404, { error: 'not_found' })
}

/** Write the notes again, for example after importing the meeting's chat. */
async function rewriteNotes(res, rec) {
  const moved = await store.transition(rec.id, ['done', 'failed', 'cancelled'], { status: 'summarising', summaryError: null })
  if (!moved) throw fail(409, 'The notes are written when the meeting ends; this meeting is still going.')
  finish(rec.id).catch(e => console.error(`[sum]   ${rec.id} rewrite failed: ${e.message}`))
  return send(res, 202, store.publicView(moved))
}

export async function handleApp(req, res, { port }) {
  const { pathname } = new URL(req.url, 'http://x')

  if (pathname.startsWith('/api/auth/')) return handleAuth(req, res, pathname, port)

  if (!pathname.startsWith('/api/app/')) {
    if (await serveStatic(req, res)) return
    return send(res, 404, { error: 'not_found' })
  }

  // Everything below acts for the signed-in person.
  auth.checkOrigin(req, port)
  const user = await auth.requireUser(req)

  if (pathname === '/api/app/status' && req.method === 'GET') {
    const [ready, providers] = await Promise.all([launcher.readiness(), setup()])
    return send(res, 200, { ...ready, ...providers })
  }

  if (pathname === '/api/app/settings') {
    if (req.method === 'GET') return send(res, 200, { ...(await fullCatalog()), canChange: user.admin })
    if (req.method === 'PUT') {
      if (!user.admin) throw fail(403, 'Only an admin can change these settings.')
      return saveSettings(req, res)
    }
  }

  if (pathname === '/api/app/storage' && req.method === 'PUT') {
    if (!user.admin) throw fail(403, 'Only an admin can change where meetings are kept.')
    const { folder } = await readJson(req)
    const running = (await store.list({ ownerId: null })).filter(r => ['starting', 'joining', 'recording', 'summarising'].includes(r.status))
    try { return send(res, 200, await storage.moveTo(folder, { running })) }
    catch (e) { throw fail(e.status || 500, e.message) }
  }

  if (pathname === '/api/app/voices' && req.method === 'GET') {
    const provider = new URL(req.url, 'http://x').searchParams.get('provider')
    if (!VOICES[provider]?.available()) return send(res, 200, [])
    return send(res, 200, await listVoices(provider))
  }

  // The desktop robot's voice: the same natural voice the notetaker speaks
  // with in meetings (Settings → Voice). 204 when no voice service is set up.
  // Talking to Buddy on the desktop (see assistant.js).
  if (pathname === '/api/app/assistant' && req.method === 'POST') return handleAssistant(req, res, user, { join: (key, options) => joinFromCalendar(user, port, key, options) })
  if (pathname === '/api/app/assistant/look' && req.method === 'POST') return handleLook(req, res)
  if (pathname === '/api/app/assistant/read' && req.method === 'POST') return handleRead(req, res)

  // Heartbeat: what needs you, checked in the background (heartbeat.js).
  if (pathname === '/api/app/heartbeat' && req.method === 'GET') return send(res, 200, await heartbeat.view(user))
  if (pathname === '/api/app/heartbeat' && req.method === 'POST') {
    const body = await readJson(req)
    if (typeof body.enabled === 'boolean') heartbeat.setEnabled(user, body.enabled)
    return send(res, 200, await heartbeat.view(user))
  }
  if (pathname === '/api/app/heartbeat/run' && req.method === 'POST') {
    heartbeat.setEnabled(user, true)
    heartbeat.run(user, { reason: 'asked' }).catch(e => console.error('[heartbeat]', e.message))
    return send(res, 202, { running: true })
  }
  const heartbeatItem = /^\/api\/app\/heartbeat\/items\/([a-f0-9]{8})$/.exec(pathname)
  if (heartbeatItem && req.method === 'POST') {
    const body = await readJson(req)
    return send(res, 200, heartbeat.updateItem(user, heartbeatItem[1], { status: body.status, announced: body.announced }))
  }

  // Email: what needs an answer, and a reply to look over (inbox.js). It never sends.
  if (pathname === '/api/app/mail' && req.method === 'GET') return send(res, 200, await inbox.view(user))
  if (pathname === '/api/app/mail' && req.method === 'POST') {
    await inbox.turn(user, (await readJson(req)).on === true)
    return send(res, 200, await inbox.view(user))
  }
  if (pathname === '/api/app/mail/look' && req.method === 'POST') {
    inbox.look(user)
    return send(res, 202, await inbox.view(user))
  }
  const mailItem = /^\/api\/app\/mail\/([\w-]{6,60})\/(draft|close)$/.exec(pathname)
  if (mailItem && req.method === 'POST') {
    if (mailItem[2] === 'close') { inbox.close(user, mailItem[1]); return send(res, 200, await inbox.view(user)) }
    return send(res, 201, await inbox.draft(user, mailItem[1], (await readJson(req)).body))
  }
  // The day in a few words, for the top of My day and for the robot to say.
  if (pathname === '/api/app/brief' && req.method === 'GET') return send(res, 200, await pa.morning(user, inbox.tally(user)))

  // What Buddy speaks up about by itself (desktop/alerts.js).
  if (pathname === '/api/app/alerts' && req.method === 'GET') return send(res, 200, { ...pa.alerts(user), emails: inbox.alerts(user), share: share.waiting(await store.list({ ownerId: user.local ? null : user.id })) })

  // Places Buddy can look things up (connections.js). Each person's are their own.
  if (pathname === '/api/app/connections' && req.method === 'GET') return send(res, 200, connections.list(user))
  if (pathname === '/api/app/connections' && req.method === 'POST') return send(res, 201, await connections.add(user, await readJson(req)))
  if (pathname === '/api/app/connections/try' && req.method === 'POST') {
    const question = String((await readJson(req)).question || '').trim().slice(0, 600)
    if (!question) throw fail(400, 'Ask it something first.')
    return send(res, 200, await connections.lookUp(user, question))
  }
  const connection = /^\/api\/app\/connections\/([a-f0-9]{8})(\/check)?$/.exec(pathname)
  if (connection && req.method === 'POST') return send(res, 200, connection[2] ? await connections.check(user, connection[1]) : connections.change(user, connection[1], await readJson(req)))
  if (connection && !connection[2] && req.method === 'DELETE') { await connections.remove(user, connection[1]); return send(res, 200, { ok: true }) }

  // My day: the calendar, and what could move (pa.js). Nothing here changes a calendar.
  if (pathname === '/api/app/day' && req.method === 'GET') return send(res, 200, await pa.view(user))
  if (pathname === '/api/app/day/month' && req.method === 'GET') return send(res, 200, pa.month(user, new URL(req.url, 'http://x').searchParams.get('month')))
  if (pathname === '/api/app/day/calendars' && req.method === 'POST') {
    await pa.addCalendar(user, await readJson(req))
    return send(res, 201, await pa.view(user))
  }
  if (pathname === '/api/app/day/refresh' && req.method === 'POST') {
    pa.refresh(user, { all: true }).catch(e => console.error('[day]', e.message))
    return send(res, 202, { reading: true })
  }
  if (pathname === '/api/app/day/hours' && req.method === 'POST') {
    pa.setHours(user, await readJson(req))
    return send(res, 200, await pa.view(user))
  }
  if (pathname === '/api/app/day/join' && req.method === 'POST') {
    const { key, talk } = await readJson(req)
    return send(res, 201, await joinFromCalendar(user, port, String(key || ''), { talk }))
  }
  const dayItem = /^\/api\/app\/day\/(calendars|suggestions)\/([a-f0-9]{8})$/.exec(pathname)
  if (dayItem?.[1] === 'calendars' && req.method === 'DELETE') {
    await pa.removeCalendar(user, dayItem[2])
    return send(res, 200, await pa.view(user))
  }
  if (dayItem?.[1] === 'suggestions' && req.method === 'POST') {
    pa.closeSuggestion(user, dayItem[2], (await readJson(req)).status)
    return send(res, 200, await pa.view(user))
  }

  if (pathname === '/api/app/say' && req.method === 'POST') {
    const body = await readJson(req)
    const text = String(body.text || '').trim().slice(0, 300)
    if (!text || !voiceProviders().length) { res.writeHead(204); return res.end() }
    const { audio } = await synthesize(text)
    res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': audio.length, 'Cache-Control': 'no-store' })
    return res.end(audio)
  }

  if (pathname === '/api/app/voice-sample' && req.method === 'POST') {
    const body = await readJson(req)
    if (!VOICES[body.provider]?.available()) throw fail(400, 'That voice service isn’t set up.')
    const text = String(body.text || 'Hello, I’m Buddy, your meeting notetaker. Say my name and I’ll take a note or answer a question.').slice(0, 300)
    const { audio } = await synthesize(text, { provider: body.provider, voice: body.voice || voiceFor(body.provider) })
    res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': audio.length })
    return res.end(audio)
  }

  if (pathname === '/api/app/meetings/here' && req.method === 'POST') return startHere(req, res, user)
  if (pathname === '/api/app/meetings') {
    if (req.method === 'GET') return send(res, 200, await Promise.all((await store.list({ ownerId: user.local ? null : user.id })).map(async rec => ({ ...store.publicView(rec), gist: await gistOf(rec) }))))
    if (req.method === 'POST') return sendMeeting(req, res, port, user)
  }

  // A picture of what was shown, for the meeting's Screen tab.
  const shot = /^\/api\/app\/meetings\/([^/]+)\/screens\/(screen-\d{4}\.jpg)$/.exec(pathname)
  if (shot && req.method === 'GET') {
    const rec = store.ID_PATTERN.test(shot[1]) ? await store.get(shot[1]) : null
    if (!mine(user, rec)) return send(res, 404, { error: 'not_found' })
    const jpeg = await files.readBuffer(rec.id, shot[2])
    if (!jpeg) return send(res, 404, { error: 'not_found' })
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': jpeg.length, 'Cache-Control': 'private, max-age=86400' })
    return res.end(jpeg)
  }

  const m = /^\/api\/app\/meetings\/([^/]+)(?:\/(log|stop|retry|chat|notes|share|pause|resume))?$/.exec(pathname)
  if (m) {
    const rec = store.ID_PATTERN.test(m[1]) ? await store.get(m[1]) : null
    // Someone else's meeting looks exactly like one that does not exist.
    if (!mine(user, rec)) return send(res, 404, { error: 'That meeting doesn’t exist, or has been deleted.' })
    const action = m[2]
    if (!action && req.method === 'GET') return meetingDetail(res, rec)
    if (!action && req.method === 'DELETE') return deleteMeeting(res, rec)
    if (action === 'log' && req.method === 'GET') return meetingLog(res, rec)
    if (action === 'stop' && req.method === 'POST') return stopMeeting(res, rec)
    // Pause the notes, or carry on: the same as "Buddy, give us five minutes"
    // and saying its name again.
    if ((action === 'pause' || action === 'resume') && req.method === 'POST') {
      if (rec.status !== 'recording' || rec.platform === 'here') throw fail(409, 'Buddy isn’t taking notes in this meeting right now.')
      await (action === 'pause' ? pauseNotes(rec.id) : resumeNotes(rec.id))
      return send(res, 200, store.publicView(await store.get(rec.id)))
    }
    if (action === 'retry' && req.method === 'POST') return retryMeeting(res, rec, port, user)
    if (action === 'chat') return chatAction(req, res, rec, user)
    // What would be shared, changes to it, and the yes or no (share.js).
    if (action === 'share' && req.method === 'GET') return send(res, 200, await share.preview(rec))
    if (action === 'share' && (req.method === 'PUT' || req.method === 'POST')) {
      let body
      try { body = JSON.parse((await readBody(req, 256 * 1024)).toString('utf8') || '{}') } catch { throw fail(400, 'That request was not valid JSON.') }
      if (req.method === 'POST') return send(res, 200, await share.answer(rec, body))
      await share.keepDraft(rec, body.text)
      return send(res, 200, { ok: true })
    }
    if (action === 'notes' && req.method === 'POST') return rewriteNotes(res, rec)
  }

  return send(res, 404, { error: 'not_found' })
}
