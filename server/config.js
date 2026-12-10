// How this server is running: on one computer, or as part of the hosted service.
//
// On one computer (the default) everything lives on disk beside the server and
// each bot is a local Docker container: nothing to set up beyond .env.
//
// Hosted, the same code splits into two roles:
//   web      the web app and its API: sign-in, sending bots, reading notes.
//            Stateless, so as many copies as the load needs.
//   meeting  one per meeting: the bot and the work that follows its audio
//            (transcripts, live replies, the notes), started from a queue.
// with meetings in PostgreSQL and their files in Azure Blob Storage.

const env = process.env
const flag = v => /^(1|true|yes|on)$/i.test(String(v || ''))

/** 'file' (meeting.json on disk) or 'postgres'. */
export const STORE = env.DATABASE_URL || env.PGHOST ? 'postgres' : 'file'

/** Meeting files in Azure Blob Storage as well as (or instead of) on disk. */
export const BLOB = Boolean(env.AZURE_STORAGE_ACCOUNT || env.AZURE_STORAGE_CONNECTION_STRING)

/**
 * 'docker' (a container on this machine), 'process' (a bot process on this
 * machine: the Windows desktop app) or 'queue' (a Container Apps job per meeting).
 */
export const LAUNCHER = (env.BOT_LAUNCHER || (env.MEETING_QUEUE ? 'queue' : 'docker')).toLowerCase()

/** 'web' or 'meeting' (see meeting-runner.js). */
export const ROLE = (env.ROLE || 'web').toLowerCase()

/** The meeting's work happens in this process: always, except the hosted web role. */
export const LIVE_WORK_HERE = ROLE === 'meeting' || LAUNCHER !== 'queue'

/** Microsoft sign-in configured: everyone signs in with their work account. */
export const AUTH = Boolean(env.MS_CLIENT_ID)

/** The address people use to reach the app, e.g. https://notetaker.example.com. */
export const PUBLIC_URL = (env.PUBLIC_URL || '').replace(/\/+$/, '')

export const HOSTED = STORE === 'postgres' || LAUNCHER === 'queue'

/**
 * Refuse to start hosted without what keeps one person's meetings from
 * another's. A shared server with no sign-in would show every transcript to
 * anyone who found the address.
 */
export function checkHosted() {
  if (!HOSTED || ROLE === 'meeting') return
  const missing = []
  if (!AUTH) missing.push('MS_CLIENT_ID (Microsoft sign-in)')
  if (!env.DATA_KEY) missing.push('DATA_KEY (encrypts sign-in tokens and passcodes)')
  if (!PUBLIC_URL) missing.push('PUBLIC_URL (the address people sign in at)')
  if (STORE !== 'postgres') missing.push('DATABASE_URL (PostgreSQL)')
  if (LAUNCHER === 'queue' && !BLOB) missing.push('AZURE_STORAGE_ACCOUNT (Blob Storage for recordings)')
  if (missing.length) {
    console.error(`[config] hosted mode needs: ${missing.join(', ')}`)
    process.exit(1)
  }
}

export const isOn = flag
