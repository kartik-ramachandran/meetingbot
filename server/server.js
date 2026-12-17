// The meeting notetaker's server.
//
// Two jobs. It serves the web app, where people sign in, paste a meeting link,
// send a bot, and read the notes afterwards. And it takes what the bots send
// while they are in meetings (see bot-api.js) and turns it into transcripts,
// live replies and notes.
//
// On one computer, both happen here, and each bot is a Docker container. When
// hosted, this is only the web app (as many copies as needed), and each
// meeting's bot and its work run together in a container of their own; see
// config.js and meeting-runner.js.

import './env.js'
import http from 'node:http'
import path from 'node:path'
import { describeSetup } from './providers.js'
import * as store from './store.js'
import * as settings from './settings.js'
import { handleApp, resume } from './app.js'
import { attachRealtime, realtimeConfigured } from './realtime.js'
import { handleBotRequest, HAND_RUN_TOKEN } from './bot-api.js'
import { send } from './respond.js'
import { startTeamsBot } from './teams-bot.js'
import { startHeartbeat } from './heartbeat.js'
import { startDay } from './pa.js'
import { startInbox } from './inbox.js'
import { checkHosted, LIVE_WORK_HERE, STORE, LAUNCHER, BLOB, AUTH, PUBLIC_URL } from './config.js'

const PORT = Number(process.env.PORT || 8080)
const HOST = process.env.HOST || undefined

checkHosted()

// This runs unattended for hours with bots coming and going. One failed
// background check must not take down every meeting's page and upload
// endpoint with it: log it and carry on.
process.on('unhandledRejection', err => console.error('[server] unhandled:', err?.stack || err))

// Another website can point a name of its own at this computer (DNS
// rebinding) and so read the page as if it were its own. Asked for by any name
// but this server's, the web app does not answer. Only where that is knowable:
// on this computer alone, or at a public address.
const LOOPBACK = ['127.0.0.1', 'localhost', '::1'].includes(HOST)
const NAMES = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`, `[::1]:${PORT}`,
  ...(PUBLIC_URL ? [new URL(PUBLIC_URL).host] : []),
  ...(process.env.ALLOWED_HOSTS || '').split(',').map(h => h.trim()).filter(Boolean)].map(h => h.toLowerCase()))
export function rightHost(host) {
  if (!LOOPBACK && !PUBLIC_URL) return true
  return NAMES.has(String(host || '').toLowerCase())
}

const server = http.createServer(async (req, res) => {
  try {
    // The bots' endpoints, where the meeting's work happens in this process.
    if (LIVE_WORK_HERE && await handleBotRequest(req, res)) return

    // A health check for the load balancer: up, and able to reach the records.
    if (req.url === '/healthz') return send(res, 200, { ok: true })

    // Everything else is the web app and its API, for this server's own name only.
    if (!rightHost(req.headers.host)) return send(res, 421, { error: 'This isn’t Buddy’s address.' })
    await handleApp(req, res, { port: PORT })
  } catch (err) {
    // A status means a message meant for the user, like a bad link; not a bug.
    if (!err.status) console.error('[app]', err)
    if (!res.headersSent) send(res, err.status || 500, { error: err.status ? err.message : 'Something went wrong on the server.', ...(err.consent ? { consent: true } : {}) })
  }
})

// Talking bots stream live audio over a WebSocket to the realtime voice model.
if (LIVE_WORK_HERE) attachRealtime(server)

await store.init()
await settings.init()
await resume({ port: PORT })

server.listen(PORT, HOST, async () => {
  console.log(`Buddy running — open ${PUBLIC_URL || `http://localhost:${PORT}`} in a browser`)
  console.log(`  records:       ${STORE === 'postgres' ? 'PostgreSQL' : path.resolve(store.OUT)}`)
  if (BLOB) console.log(`  files:         Azure Blob Storage (${process.env.AZURE_STORAGE_ACCOUNT || 'connection string'})`)
  console.log(`  bots:          ${LAUNCHER === 'queue' ? `a meeting runner per meeting, from queue "${process.env.MEETING_QUEUE}"` : LAUNCHER === 'process' ? 'Microsoft Edge on this computer' : 'Docker on this computer'}`)
  console.log(`  sign-in:       ${AUTH ? `Microsoft work accounts (${process.env.MS_TENANT_ID || 'organizations'})` : HOST === '127.0.0.1' ? 'none (this computer only)' : 'none (anyone who can reach this server)'}`)
  if (LAUNCHER === 'docker' && STORE === 'file') console.log(`  hand-run bots use: Authorization: Bearer ${HAND_RUN_TOKEN}`)
  // Probing for the Claude CLI means this is async; it is worth the wait to
  // have the banner tell the truth about what will happen at the end of a call.
  console.log(await describeSetup())
  if (realtimeConfigured()) console.log(`  conversation:  Azure OpenAI Realtime (${process.env.AZURE_REALTIME_DEPLOYMENT})`)
})

// Buddy as a Teams app, when one is registered (teams-app/README.md).
startTeamsBot()
// Heartbeat checks your work a few times a day, for whoever switched it on.
startHeartbeat()

// My day: connected calendars are kept read, ready for a question.
startDay()
startInbox()
