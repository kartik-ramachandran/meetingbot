// The meeting bot.
//
// A headless Chromium that joins a meeting as a guest, records what it hears,
// and posts it to an ingest API in segments while the meeting is still going.
//
// This is ours: no meeting-bot provider, no per-minute fee. The cost is a
// container for the length of the call, and the maintenance that comes with
// depending on three web clients that change whenever their owners feel like it.
//
// Environment:
//   MEETING_URL      the link to join            (required)
//   MEETING_ID       the MeetingSession to feed  (required)
//   API_BASE         e.g. https://notes.example.com (required)
//   BOT_TOKEN        scoped token for this meeting (required)
//   BOT_NAME         what attendees see          (default "Notetaker")
//   MAX_MINUTES      hard stop                   (default 240)
//   ADMIT_TIMEOUT_S  how long to wait in a lobby (default 300)
//   BOT_AUDIO        'pulse' (Linux container) or 'page' (Windows: the
//                    desktop app); see page-audio.js

import { chromium } from 'playwright-core'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { AudioRecorder, setUpAudio } from './audio.js'
import { virtualMediaScript } from './avatar/virtual-camera.js'
import { join, isInCall, turnedAway, meetingOver, peopleCount, showsVideo, platformOf, configureMedia, ensureCamera, ensureMic, audioReport, WATCH_CONNECTIONS } from './join/index.js'
import { readRoom, SpeakerTracker, pageClues } from './participants.js'
import { uploadSegment, reportStopped, reportFailed, fetchSpeech, postUtterance, fetchNotes, postChatMessages, postScreen, fetchRecap, reportThread, reportPosted, fetchOutbox, ackOutbox, reportTold, reportAsked, postHush } from './upload.js'
import { postToChat, ChatReader, toldToLeave } from './chat.js'
import { ScreenWatcher } from './screen.js'
import { LiveListener } from './live.js'
import { RealtimeLink } from './realtime.js'
import { PageAudio, PageRecorder } from './page-audio.js'

const {
  MEETING_URL,
  // The meeting's passcode, when it has one and it is not already in the link.
  MEETING_PASSCODE = '',
  MEETING_ID,
  API_BASE,
  BOT_TOKEN,
  BOT_NAME = 'Buddy',
  BOT_AVATAR = 'true',
  BOT_AVATAR_STYLE = 'robot',
  MAX_MINUTES = '240',
  ADMIT_TIMEOUT_S = '300',
  // Troubleshooting: save what the bot's browser sees at each step, and every
  // 30 seconds in the call, to this folder (mount one into the container).
  SCREENSHOT_DIR,
  // Windows: Microsoft Edge, on every Windows PC; Teams works well in it.
  BROWSER_CHANNEL = process.platform === 'win32' ? 'msedge' : 'chrome',
  // Where the meeting's audio is heard: PulseAudio in the container, the page
  // itself on Windows.
  BOT_AUDIO = process.platform === 'win32' ? 'page' : 'pulse',
  // Answer out loud when spoken to by name. The server decides what to say.
  BOT_TALK = 'false',
  // 'realtime': stream to the server's realtime voice model. Otherwise each
  // sentence is sent to be transcribed and answered.
  BOT_TALK_MODE = '',
} = process.env

function requireEnv() {
  const missing = ['MEETING_URL', 'MEETING_ID', 'API_BASE', 'BOT_TOKEN']
    .filter(k => !process.env[k])
  if (missing.length) {
    console.error(`[bot] missing required environment: ${missing.join(', ')}`)
    process.exit(2)
  }
}

// Set once the bot starts leaving. Closing the browser makes whatever the main
// loop was waiting on throw; that is the bot leaving, not the bot failing.
let leaving = false

/** How long the bot has been going, for the log: where the time to join goes. */
const seconds = () => process.uptime().toFixed(1)

async function main() {
  requireEnv()
  // Never log a passcode, whether it came separately or inside the link.
  const shownUrl = MEETING_URL.replace(/([?&](?:p|pwd)=)[^&#]*/g, '$1••••')
  console.log(`[bot] joining ${shownUrl} for meeting ${MEETING_ID}${MEETING_PASSCODE ? ' (with a passcode)' : ''}`)

  const fromPage = BOT_AUDIO === 'page'
  const pageAudio = fromPage ? new PageAudio() : null
  const monitor = fromPage ? pageAudio : await setUpAudio()
  const workDir = await mkdtemp(path.join(tmpdir(), 'meetbot-'))

  // The avatar is drawn live in the meeting page and handed to every camera
  // request (see avatar/virtual-camera.js), so it is on whenever the camera is.
  const avatar = BOT_AVATAR !== 'false'
  const talk = BOT_TALK === 'true'

  const browser = await chromium.launch({
    headless: true,
    // Google Chrome for its H.264: without it Teams video fails both ways.
    // BROWSER_CHANNEL=chromium falls back to the bundled build.
    ...(BROWSER_CHANNEL !== 'chromium' ? { channel: BROWSER_CHANNEL } : {}),
    // Playwright mutes headless browsers by default, which silences the very
    // audio we are here to record: every segment comes out at -91 dB. Heard
    // from the page instead (Windows), it stays muted: the meeting must not
    // play out of the speakers of the computer the bot runs on.
    ...(fromPage ? {} : { ignoreDefaultArgs: ['--mute-audio'] }),
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      // Fake devices so the client sees a camera and microphone to offer. The
      // camera's picture is replaced by the avatar; the mic stays muted.
      ...(avatar || talk ? ['--use-fake-device-for-media-stream'] : []),
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      '--disable-blink-features=AutomationControlled',
    ],
  })

  const context = await browser.newContext({
    permissions: ['microphone', 'camera'],
    // A default headless UA gets turned away by some meeting clients.
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    viewport: { width: 1280, height: 800 },
  })

  if (pageAudio) await pageAudio.attach(context)
  if (avatar || talk) await context.addInitScript(await virtualMediaScript(BOT_NAME, { voice: talk, avatarStyle: BOT_AVATAR_STYLE }))
  // Lets the bot see whether its video is really going out, rather than
  // trusting button labels that every client words differently.
  await context.addInitScript(WATCH_CONNECTIONS)

  const page = await context.newPage()
  // The meeting chat's id, from the page's own requests to Teams, so the app
  // can post the notes there even if the bot is removed before it can.
  let threadId = null
  page.on('request', req => {
    if (threadId) return
    let url = req.url()
    try { url = decodeURIComponent(url) } catch { /* as it is */ }
    const m = /(19:meeting_[A-Za-z0-9_-]+@thread\.v2)/.exec(url)
    if (!m) return
    threadId = m[1]
    reportThread({ apiBase: API_BASE, meetingId: MEETING_ID, token: BOT_TOKEN, threadId })
      .then(() => console.log('[chat] found the meeting chat'), () => { threadId = null })
  })
  // Pass camera diagnostics and page errors through to the bot's log.
  page.on('console', msg => {
    const text = msg.text()
    if (text.startsWith('[bot-media]')) console.log(text)
  })
  page.on('pageerror', e => console.log(`[page] ${e.message.slice(0, 200)}`))
  let shots = 0
  const snap = async (step) => {
    if (!SCREENSHOT_DIR) return
    const file = path.join(SCREENSHOT_DIR, `${String(++shots).padStart(3, '0')}-${step}.png`)
    await page.screenshot({ path: file }).then(() => console.log(`[shot] ${file}`), () => {})
  }
  let recorder = null
  let speakerTracker = null
  let listener = null
  let link = null
  let chatReader = null
  let screens = null
  let uploaded = 0

  // Leaving. With `notes`, it is still in the meeting: the notes are written
  // now and posted in the meeting's chat before it goes (when Settings say to).
  // `inCall: false`: the bot has already been removed (the meeting was ended
  // for everyone), so it cannot post; the app posts the notes afterwards.
  // `asked`: someone told it to go, so it does not wait around long for them.
  const shutdown = async (why, { notes = false, inCall = true, asked = false } = {}) => {
    if (leaving) return
    leaving = true
    console.log(`[bot] leaving: ${why}`)
    // What the call looked like at the end, for when it ended unexpectedly.
    console.log(`[audio] call: ${await audioReport(page)}`)
    await snap('leaving')
    listener?.stop()
    link?.stop()
    screens?.stop()
    // One last look at the chat, so a message written as people left counts.
    if (chatReader && !page.isClosed()) await chatReader.read().catch(() => {})
    chatReader?.stop()
    try { if (recorder) await recorder.stop() } catch (e) { console.error(e.message) }
    speakerTracker?.stop()
    if (notes && uploaded > 0) {
      let posted = false, wanted = true
      if (inCall && !page.isClosed()) {
        try {
          const written = await fetchNotes({ apiBase: API_BASE, meetingId: MEETING_ID, token: BOT_TOKEN, ms: asked ? 60_000 : 180_000 })
          if (!written) console.log('[chat] the notes were not ready in time')
          else if (!written.post) { wanted = false; console.log('[chat] the notes wait for whoever sent me to look them over') }
          else if (!written.text) { wanted = false; console.log('[chat] no notes to post') }
          else posted = await postToChat(page, platformOf(MEETING_URL), written.text)
        } catch (e) {
          console.error('[chat] could not post the notes:', e.message)
        }
      }
      if (wanted) {
        if (!posted) console.log('[chat] could not post in the meeting chat; the app will post the notes afterwards if it can')
        await reportPosted({ apiBase: API_BASE, meetingId: MEETING_ID, token: BOT_TOKEN, ok: posted }).catch(() => {})
      }
    }
    try { await reportStopped({ apiBase: API_BASE, meetingId: MEETING_ID, token: BOT_TOKEN }) }
    catch (e) { console.error('[bot] could not report stop:', e.message) }
    try { await browser.close() } catch { /* going away anyway */ }
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
    console.log(`[bot] done, ${uploaded} segments uploaded`)
    process.exit(0)
  }

  process.on('SIGTERM', () => shutdown('SIGTERM', { notes: true }))
  process.on('SIGINT', () => shutdown('SIGINT'))
  // Windows has no SIGTERM to send a child process: the desktop app asks over
  // the IPC channel instead.
  process.on('message', m => { if (m?.type === 'leave') shutdown('asked to leave', { notes: m.notes !== false, asked: true }) })

  try {
    await join(page, MEETING_URL, BOT_NAME, { avatar, mic: talk, passcode: MEETING_PASSCODE })
    console.log(`[bot] asked to join, ${seconds()} s after starting`)
    await snap('asked-to-join')
  } catch (e) {
    await snap('join-failed')
    console.error('[bot] could not join:', e.message)
    await reportFailed({
      apiBase: API_BASE, meetingId: MEETING_ID, token: BOT_TOKEN,
      reason: `The bot could not join this meeting: ${e.message}`,
    }).catch(() => {})
    await browser.close().catch(() => {})
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
    process.exit(1)
  }

  // Talking, streamed: the realtime voice model hears the meeting directly and
  // answers in well under a second; transcription carries on separately.
  // Connected now, while still in the lobby, so its hello is ready and waiting
  // (link.release(), below) the moment someone lets the bot in.
  if (talk && BOT_TALK_MODE === 'realtime') {
    let micCheckedAt = 0
    link = new RealtimeLink({
      url: `${API_BASE.replace(/^http/, 'ws')}/api/meetings/bot/${MEETING_ID}/live?token=${encodeURIComponent(BOT_TOKEN)}`,
      monitor,
      play: async (pcm) => {
        // Someone may have muted the bot; check at the start of each reply.
        if (Date.now() - micCheckedAt > 10000) { micCheckedAt = Date.now(); await ensureMic(page, true) }
        await page.evaluate(b64 => window.__botStream(b64), pcm.toString('base64'))
      },
      hush: () => page.evaluate(() => window.__botHush()),
      // The voice model was asked for a recap: the server sends it to post.
      onPost: text => postRecap(text),
      onLeave: () => shutdown('told to leave, in the meeting', { notes: true, asked: true }),
    })
    link.start()
  }

  // Waiting rooms: the host may take a while to let us in, and until they do
  // there is nothing to record. Checked twice a second, so the hello is not
  // late because nobody looked.
  const admitBy = Date.now() + Number(ADMIT_TIMEOUT_S) * 1000
  let admitted = false
  let refused = null
  while (Date.now() < admitBy) {
    if (await isInCall(page)) { admitted = true; break }
    refused = await turnedAway(page, BOT_NAME)
    if (refused) break
    await page.waitForTimeout(250)
  }

  if (!admitted) {
    // Told to leave while the page was going away: that is not a refusal.
    if (leaving) return
    leaving = true
    await snap('never-admitted')
    console.error(`[bot] not let in: ${refused || 'nobody answered'}`)
    link?.stop()
    await reportFailed({
      apiBase: API_BASE, meetingId: MEETING_ID, token: BOT_TOKEN, notLetIn: true,
      reason: refused || `${BOT_NAME} waited to be let in, but nobody did.`,
    }).catch(() => {})
    await browser.close().catch(() => {})
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
    process.exit(1)
  }

  // Hello and recording first; the camera and the rest take some seconds, and
  // what is said meanwhile must not be lost.
  link?.release()
  console.log(`[bot] admitted, recording, ${seconds()} s after starting`)
  // Once per call: the markers the meeting page uses for names and speaking,
  // so a release that changes them can be matched from this log alone.
  const logClues = async () => {
    for (const frame of page.frames().slice(0, 10)) {
      const clues = await frame.evaluate(pageClues).catch(() => null)
      if (clues && clues !== 'data-tid: (none) | classes: (none)') console.log(`[speakers] page clues: ${clues.slice(0, 1500)}`)
    }
  }
  setTimeout(logClues, 15_000).unref?.()
  let unseen = 0

  speakerTracker = new SpeakerTracker(page, { botName: BOT_NAME, onLook: look => link?.room(look) })
  const Recorder = fromPage ? PageRecorder : AudioRecorder
  recorder = new Recorder(workDir, monitor, async (file, timing) => {
    // Who was there while that audio was recorded, from the looks taken
    // throughout it; failing that, who is there now.
    const there = speakerTracker.attendance(timing)
    const participants = there.length ? there : await readRoom(page, { botName: BOT_NAME })
    const speechContext = speakerTracker.context(timing)
    // Why a transcript line has a name or not: who the bot could see, and how
    // often the meeting showed someone talking while this audio was recorded.
    const looks = speechContext?.timeline || []
    console.log(`[speakers] ${path.basename(file)}: in the meeting: ${participants.map(p => p.name).join(', ') || 'nobody found on the page'}; `
      + `someone shown talking in ${looks.filter(s => s.speakers.length).length} of ${looks.length} looks`
      + `${looks.some(s => !s.available) ? ` (${looks.filter(s => !s.available).length} too slow to trust)` : ''}`)
    // People were heard but never shown talking: the page has probably changed.
    const heard = pageAudio && Date.now() - pageAudio.lastLoudAt < (timing?.endMs ?? 0) - (timing?.startMs ?? 0)
    if (heard && looks.length > 10 && !looks.some(s => s.speakers.length) && unseen++ < 3) await logClues()
    await uploadSegment({
      apiBase: API_BASE, meetingId: MEETING_ID, token: BOT_TOKEN, file, participants, speechContext,
    })
    uploaded++
  })
  await recorder.start()
  speakerTracker.start(recorder.origin)

  await snap('admitted')
  await configureMedia(page, { avatar, mic: talk })
  // Teams switches guests' cameras off on the way in from the lobby.
  if (avatar) await ensureCamera(page)
  await snap('media-set')
  console.log(`[audio] call: ${await audioReport(page)}`)

  // What is written in the meeting's chat, and what is shown on screen, both
  // go into the notes.
  const meeting = { apiBase: API_BASE, meetingId: MEETING_ID, token: BOT_TOKEN }
  // "Notetaker, recap" (said, or written in the chat): post the notes so far
  // straight away, and stay. One at a time, at most one a minute.
  let recapAt = 0
  const postRecap = async (text) => {
    if (leaving || Date.now() - recapAt < 60_000) return
    recapAt = Date.now()
    try {
      text ??= await fetchRecap(meeting)
      if (!text) { console.log('[chat] nothing to recap yet'); return }
      chatReader.posted(text)
      await postToChat(page, platformOf(MEETING_URL), text, 'a recap')
    } catch (e) { console.error('[chat] could not post a recap:', e.message) }
  }
  const escaped = BOT_NAME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const nameRe = new RegExp(`\\b(${escaped}|notetaker)\\b`, 'i')
  const askedForRecap = t => nameRe.test(t) && /\b(recap|summar(y|ise|ize)|notes so far|catch (me|us) up|wrap(-| )?up)\b/i.test(t)
  chatReader = new ChatReader(page, platformOf(MEETING_URL), messages => {
    const now = messages.filter(m => !m.old)
    const go = () => shutdown('told to leave, in the chat', { notes: true, asked: true })
    if (now.some(m => toldToLeave(m.text, BOT_NAME))) {
      // The server first: told no at the start, it keeps nothing.
      return reportTold(meeting).catch(e => console.error('[chat] could not report being told to leave:', e.message)).then(go)
    }
    if (now.some(m => askedForRecap(m.text))) postRecap()
    // The server reads them too, and knows more ways of being told to go.
    return postChatMessages({ ...meeting, messages }).then(answer => { if (answer?.leave) go() })
      .catch(e => console.error('[chat] could not send messages:', e.message))
  }, { botName: BOT_NAME })
  chatReader.start()
  // Work people asked for ("Buddy, draft the rollout plan") is done on the
  // server; post each piece in the chat when it is ready, and say whether it
  // got there, so the server can post it another way if not.
  ;(async () => {
    while (!leaving) {
      try {
        const item = await fetchOutbox(meeting)
        if (!item?.text) continue
        if (leaving) { await ackOutbox({ ...meeting, id: item.id, ok: false }).catch(() => {}); break }
        chatReader.posted(item.text)
        const ok = await postToChat(page, platformOf(MEETING_URL), item.text, 'a piece of work')
          .catch(e => { console.error('[chat] could not post a piece of work:', e.message); return false })
        await ackOutbox({ ...meeting, id: item.id, ok }).catch(e => console.error('[chat] could not report a post:', e.message))
      } catch (e) {
        if (leaving) break
        if (e.status === 404) { console.log('[chat] this server has no outbox; not waiting for work to post'); break }
        await new Promise(r => setTimeout(r, e.status >= 400 && e.status < 500 ? 30_000 : 2000))
      }
    }
  })()
  // Asking everyone, in the chat: now, and each person who joins later.
  const announce = async (text, what, { keepTrying = 0 } = {}) => {
    chatReader.posted(text)
    for (const until = Date.now() + keepTrying; !leaving;) {
      const ok = await postToChat(page, platformOf(MEETING_URL), text, what).catch(e => { console.error(`[chat] could not post ${what}:`, e.message); return false })
      if (ok || Date.now() > until) return ok
      // The meeting is often still drawing itself, its chat button last of all.
      await new Promise(r => setTimeout(r, 6000))
    }
    return false
  }
  // Nobody can say no to a question they were not asked: it keeps trying, and
  // says on the meeting's page if it could not.
  const sayAsked = ok => reportAsked({ ...meeting, ok }).catch(e => console.error('[chat] could not report asking:', e.message))
  const notYet = setTimeout(() => sayAsked(false), 45_000)
  announce(`Hi, I'm ${BOT_NAME}, an AI notetaker. Is everyone OK with me recording this meeting and taking notes? If not, say or type “${BOT_NAME}, please leave the meeting” and I'll go. Tell me in the first 5 minutes and I won't keep anything.`, 'the question about recording', { keepTrying: 10 * 60_000 }).then(ok => { clearTimeout(notYet); if (!leaving) return sayAsked(ok) })
  const welcomed = new Set((await readRoom(page, { botName: BOT_NAME }).catch(() => [])).map(p => p.name))
  const arriving = new Map()   // name -> times seen, before welcoming
  let welcomedAt = 0
  const welcomeNewcomers = async people => {
    for (const name of people) if (!welcomed.has(name)) arriving.set(name, (arriving.get(name) || 0) + 1)
    // Seen twice running: really here, not a name that flickered past.
    const ready = [...arriving].filter(([name, n]) => n >= 2 && people.includes(name)).map(([name]) => name)
    for (const name of arriving.keys()) if (!people.includes(name)) arriving.delete(name)
    if (!ready.length || Date.now() - welcomedAt < 60_000) return
    welcomedAt = Date.now()
    ready.forEach(name => { welcomed.add(name); arriving.delete(name) })
    await announce(`Welcome, ${ready.join(', ')}. ${BOT_NAME} is recording this meeting to take notes. If you'd rather it didn't, say or type “${BOT_NAME}, please leave the meeting”.`, 'a welcome')
  }
  screens = new ScreenWatcher(page, shot =>
    postScreen({ ...meeting, ...shot }).catch(e => { console.error('[screen] could not send:', e.message); return {} }))
  screens.start()

  // Audio activity also drives the camera in notes-only and realtime modes.
  // Update every frame because some meeting clients keep their camera in an iframe.
  const onActivity = activity => {
    if (!avatar || leaving) return
    Promise.allSettled(page.frames().map(frame => frame.evaluate(
      value => window.__botListening?.(value), activity,
    ))).catch(() => {})
  }
  // Notes only, it answers nobody; but for the first while it listens out for
  // being told to leave, which the recording would not show it for half a minute.
  const askedAt = Date.now()
  const listenForNo = wav => {
    if (talk || leaving || Date.now() - askedAt > 10 * 60_000) return
    postUtterance({ apiBase: API_BASE, meetingId: MEETING_ID, token: BOT_TOKEN, wav }).catch(e => console.error('[live] could not send:', e.message))
  }
  if (!talk || (avatar && BOT_TALK_MODE === 'realtime')) {
    listener = new LiveListener(monitor, listenForNo, onActivity)
    listener.start()
  }

  if (talk && BOT_TALK_MODE === 'realtime') {
    // Connected in the lobby (above); listening and talking from here.
  } else if (talk) {
  // Talking: listen live, and say whatever the server replies, as it arrives.
    // Someone talking over it stops it mid-word, and drops the rest.
    let speakingNow = false
    listener = new LiveListener(monitor, (wav, ms) => {
      console.log(`[live] heard ${(ms / 1000).toFixed(1)}s of speech`)
      postUtterance({ apiBase: API_BASE, meetingId: MEETING_ID, token: BOT_TOKEN, wav })
        .catch(e => console.error('[live] could not send:', e.message))
    }, onActivity, () => {
      if (!speakingNow) return
      console.log('[say] talked over: stopping')
      page.evaluate(() => window.__botHush()).catch(() => {})
      postHush({ apiBase: API_BASE, meetingId: MEETING_ID, token: BOT_TOKEN }).catch(() => {})
    })
    listener.start()

    ;(async () => {
      while (!leaving) {
        try {
          const wav = await fetchSpeech({ apiBase: API_BASE, meetingId: MEETING_ID, token: BOT_TOKEN })
          if (!wav || leaving) continue
          // Someone may have muted the bot; a reply nobody hears is no reply.
          await ensureMic(page, true)
          speakingNow = true
          let seconds = 0
          try { seconds = await page.evaluate(b64 => window.__botSay(b64), wav.toString('base64')) } finally { speakingNow = false }
          if (seconds) console.log(`[say] spoke ${seconds.toFixed(1)}s`)
        } catch (e) {
          if (leaving) break
          console.error('[say] could not speak:', e.message)
          await new Promise(r => setTimeout(r, 1000))
        }
      }
    })()
  }

  // Leave when the call ends, when we are removed, when everyone else has
  // gone, or at the hard limit.
  const hardStop = Date.now() + Number(MAX_MINUTES) * 60_000
  let missedChecks = 0
  // Only after seeing someone else here: an empty meeting at the start is
  // people not having arrived yet, not people having left.
  let seenOthers = false
  let aloneSince = null

  let ticks = 0
  while (Date.now() < hardStop) {
    await page.waitForTimeout(5000)
    if (++ticks % 6 === 0) {
      await snap('in-call')
      console.log(`[audio] call: ${await audioReport(page)}`)
      // Keep the avatar on: if the meeting turned the camera off, turn it back on.
      if (avatar) await ensureCamera(page, { quiet: true }).catch(() => {})
    }

    if (page.isClosed()) return shutdown('the page closed')

    const stillIn = await isInCall(page).catch(() => false)
    if (stillIn) {
      missedChecks = 0
      const others = (await readRoom(page, { botName: BOT_NAME }).catch(() => [])).filter(p => p.name.toLowerCase() !== BOT_NAME.toLowerCase())
      await welcomeNewcomers(others.map(p => p.name)).catch(() => {})
      // Names can drop off the page while people are still there (a screen share
      // shrinks the tiles), so the People button and their video count too.
      const someone = others.length || (await peopleCount(page) ?? 0) >= 2 || await showsVideo(page)
      if (others.length) seenOthers = true
      if (someone) aloneSince = null
      else if (seenOthers) {
        aloneSince ??= Date.now()
        // And wait for quiet, in case someone is only reconnecting: 15 s where
        // the bot can hear it (Windows), a full minute where it cannot.
        const alone = Date.now() - aloneSince
        if (pageAudio ? alone >= 14_000 && Date.now() - pageAudio.lastLoudAt > 15_000 : alone >= 59_000) {
          return shutdown('everyone else has left', { notes: true })
        }
      }
      continue
    }

    // Ended for everyone: the page says so, and there is nothing to wait for.
    if (await meetingOver(page)) return shutdown('the meeting has ended', { notes: true, inCall: false })
    // Otherwise one failed check is usually a re-render, not the end of it.
    missedChecks++
    if (missedChecks >= 6) return shutdown('no longer in the call', { notes: true, inCall: false })
  }

  return shutdown('reached the maximum meeting length', { notes: true })
}

main().catch(async (e) => {
  if (leaving) return
  console.error('[bot] fatal:', e)
  if (MEETING_ID && API_BASE && BOT_TOKEN) {
    await reportFailed({
      apiBase: API_BASE, meetingId: MEETING_ID, token: BOT_TOKEN,
      reason: `The bot stopped unexpectedly: ${e.message}`,
    }).catch(() => {})
  }
  process.exit(1)
})
