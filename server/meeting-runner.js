// One meeting, hosted: the bot, and everything that happens to its audio.
//
// Container Apps starts one of these per message on the meetings queue (see
// queue.js). It takes the message, claims the meeting in the database, and
// then runs, inside this one container:
//
//   - the bot (bot/src/index.js) as a child process, as an unprivileged user,
//     with only what it needs to join: the link, passcode, name and a token
//     that works for this meeting alone;
//   - the bot's endpoints and live-voice relay (bot-api.js, realtime.js) on
//     127.0.0.1, so the bot's audio never crosses the network; and
//   - the pipeline: transcripts as the meeting goes, replies when spoken to,
//     notes at the end.
//
// Every 10 seconds it copies new files to Blob Storage, checks the record for
// a request to leave, and says it is alive; if it stops saying so, the web
// app finishes the meeting from what reached Blob Storage. It exits when the
// bot has left and the notes are written.
//
// Work people asked for during the meeting (tasks.js) may still be running
// when the bot leaves: the runner waits for it, up to TASK_DRAIN_MS (10
// minutes), and it is posted in the meeting chat through Microsoft Graph.
//
// Keeping a meeting's live state (who spoke, what was asked, what to say next)
// in one process is what lets everything else be stateless and scale out.
//
// Environment: what server.js takes for the hosted service, plus
//   MEETING_ID   run this meeting instead of taking one from the queue
//   BOT_DIR      where the bot lives (default /app, as in bot/Dockerfile)
//   BOT_USER     who the bot runs as (default pwuser, Playwright's own)

import './env.js'
import http from 'node:http'
import { spawn, execFileSync } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import * as store from './store.js'
import * as files from './files.js'
import { leaving as toldToLeave } from './consent.js'
import * as queue from './queue.js'
import * as settings from './settings.js'
import { handleBotRequest } from './bot-api.js'
import { attachRealtime, useRealtime } from './realtime.js'
import { botEnv } from './launcher.js'
import { botGone, prepareGreeting } from './pipeline.js'
import { drainTasks } from './tasks.js'
import { send } from './respond.js'
import { ROLE } from './config.js'

const env = process.env
const PORT = Number(env.RUNNER_PORT || 8080)
const BOT_DIR = env.BOT_DIR || '/app'
const BOT_USER = env.BOT_USER || 'pwuser'
const TICK_MS = 10_000
const LOG_LIMIT = 5 * 1024 * 1024

// What the bot's process may see of this one's environment: nothing secret.
const PASS_THROUGH = ['PATH', 'LANG', 'TZ', 'PLAYWRIGHT_BROWSERS_PATH', 'SEGMENT_SECONDS', 'MAX_MINUTES',
  'ADMIT_TIMEOUT_S', 'BROWSER_CHANNEL', 'NODE_OPTIONS']

const log = (...a) => console.log('[runner]', ...a)
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function exit(code) {
  try { const { close } = await import('./db.js'); await close() } catch { /* going anyway */ }
  process.exit(code)
}

process.on('unhandledRejection', err => console.error('[runner] unhandled:', err?.stack || err))

if (ROLE !== 'meeting') {
  console.error('[runner] ROLE=meeting must be set for the meeting runner.')
  process.exit(2)
}

await store.init()
await settings.init()

// Which meeting: named outright, or the next one on the queue.
let id = env.MEETING_ID || null
let message = null
if (!id) {
  message = await queue.take()
  if (!message) { log('nothing on the queue'); await exit(0) }
  id = message.meetingId
}

const rec = id && store.ID_PATTERN.test(id) ? await store.claimForRunner(id) : null
// Claimed or not, this message has been dealt with: a meeting that was called
// off, or taken by another runner, needs no second attempt.
await message?.done().catch(e => console.error(`[runner] could not remove the message: ${e.message}`))
if (!rec) { log(`meeting ${id} is not waiting for a bot (called off, or already taken)`); await exit(0) }

log(`${rec.id}: joining ${rec.platform} as ${rec.botName}${rec.talk ? ', talking' : ', notes only'}`)
const dir = store.meetingDir(rec.id)
await mkdir(dir, { recursive: true })

// The bot's endpoints, for this container only.
const server = http.createServer(async (req, res) => {
  try {
    if (await handleBotRequest(req, res)) return
    send(res, 404, { error: 'not_found' })
  } catch (e) {
    console.error('[runner] request failed:', e)
    if (!res.headersSent) send(res, 500, { error: 'server_error' })
  }
})
attachRealtime(server)
await new Promise(r => server.listen(PORT, '127.0.0.1', r))

if (rec.talk && !useRealtime()) prepareGreeting(rec.id).catch(() => {})

// The bot, as its own unprivileged user when this runs as root, so a browser
// that is broken into cannot read this process's keys.
const childEnv = Object.fromEntries(PASS_THROUGH.filter(k => env[k] != null).map(k => [k, env[k]]))
Object.assign(childEnv, botEnv(rec, `http://127.0.0.1:${PORT}`))
const spawnOptions = { cwd: BOT_DIR, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] }
if (process.getuid?.() === 0) {
  try {
    spawnOptions.uid = Number(execFileSync('id', ['-u', BOT_USER]).toString().trim())
    spawnOptions.gid = Number(execFileSync('id', ['-g', BOT_USER]).toString().trim())
    Object.assign(childEnv, { HOME: `/home/${BOT_USER}`, USER: BOT_USER })
  } catch (e) {
    console.error(`[runner] no user ${BOT_USER}; the bot runs as root: ${e.message}`)
  }
}

// The bot's output goes to this container's log (Azure Monitor) and to
// bot.log with the meeting's files, for the meeting page's troubleshooting view.
const botLog = createWriteStream(path.join(dir, 'bot.log'))
let logged = 0
const tee = chunk => {
  process.stdout.write(chunk)
  if (logged < LOG_LIMIT) { botLog.write(chunk); logged += chunk.length }
}

const bot = spawn('node', ['src/index.js'], spawnOptions)
bot.stdout.on('data', tee)
bot.stderr.on('data', tee)
let botExit = null
const exited = new Promise(resolve => bot.on('exit', (code, signal) => { botExit = code ?? signal; resolve() }))
bot.on('error', e => console.error(`[runner] could not start the bot: ${e.message}`))

// Asked to stop (the platform stopping this job, or a deploy): the bot leaves
// cleanly, reports its stop, and the notes get written.
let leaving = false
// Someone in the meeting said "Buddy, please leave": asked for as Stop is, below.
toldToLeave.on('go', id => { store.update(id, { stopRequested: true }).catch(e => console.error(`[leave] ${id}: ${e.message}`)) })
const leave = why => {
  if (leaving || botExit !== null) return
  leaving = true
  log(`${rec.id}: asking the bot to leave (${why})`)
  bot.kill('SIGTERM')
}
process.on('SIGTERM', () => leave('the container is being stopped'))
process.on('SIGINT', () => leave('interrupted'))

// Every 10 seconds: alive, anything to copy up, anyone asked us to leave?
const tick = setInterval(async () => {
  try {
    await store.heartbeat(rec.id)
    const now = await store.get(rec.id)
    if (!now) leave('the meeting was deleted')
    else if (now.stopRequested) leave('someone pressed Stop')
    else if (['failed', 'cancelled', 'done'].includes(now.status)) leave(`the meeting is ${now.status}`)
    await files.sync(rec.id)
  } catch (e) {
    console.error(`[runner] ${rec.id}: check failed: ${e.message}`)
  }
}, TICK_MS)

await exited
log(`${rec.id}: the bot exited (${botExit})`)
// The bot reports stop/fail before it exits; give a request still in flight a
// moment to land, then finish: write the notes if it recorded anything (once,
// however many things ask), or say what went wrong.
await sleep(3000)
try {
  await botGone(rec.id, botExit ? ` (exit code ${botExit})` : '')
} catch (e) {
  console.error(`[runner] ${rec.id}: could not finish: ${e.message}`)
}
// Work still running would be lost with this container: let it finish (the
// heartbeat and copies to Blob Storage carry on meanwhile).
const unfinished = await drainTasks(Number(env.TASK_DRAIN_MS) || 10 * 60_000)
if (unfinished) log(`${rec.id}: ${unfinished} task(s) still running; leaving without them`)
clearInterval(tick)
await new Promise(r => botLog.end(r))
try {
  const n = await files.sync(rec.id)
  log(`${rec.id}: done, ${n} file(s) copied in the final sync`)
} catch (e) {
  // What did not reach Blob Storage is lost with this container; the web app
  // finishes the meeting from what did.
  console.error(`[runner] ${rec.id}: final copy failed: ${e.message}`)
}
server.close()
await exit(0)
