// Starting and stopping bots, one per meeting.
//
//   docker  on one computer: a Docker container per meeting, watched until it
//           is gone. Everything goes through `docker` with an argument array
//           and no shell, so a meeting link typed into the browser is only
//           ever a value, never a command.
//   process on Windows, in the desktop app: the bot as a process on this
//           computer, driving Edge (see launcher-process.js).
//   queue   hosted: the meeting's id goes on a queue and Container Apps starts
//           a meeting runner for it (see queue.js and meeting-runner.js). The
//           runner watches the record for a request to leave, and keeps the
//           bot's log with the meeting's files.
//
// The rest of the server only needs readiness, launch, stop and logs.

import { spawn } from 'node:child_process'
import { writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import * as store from './store.js'
import * as files from './files.js'
import * as queue from './queue.js'
import * as local from './launcher-process.js'
import { useRealtime } from './realtime.js'
import * as settings from './settings.js'
import { LAUNCHER } from './config.js'

export const MODE = LAUNCHER

export const IMAGE = process.env.BOT_IMAGE || 'notetaker:dev'

/**
 * Where the bot, from inside its container, can reach this server. `localhost`
 * in there is the container itself, not this machine.
 */
export function botApiBase(port) {
  return process.env.BOT_API_BASE || `http://host.docker.internal:${port}`
}

function docker(args, { timeout = 60_000 } = {}) {
  return new Promise(resolve => {
    let child
    try {
      child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    } catch (e) {
      // spawn can throw outright (EPERM when Docker Desktop is shutting down)
      // rather than emit 'error'; either way it means Docker is unavailable.
      return resolve({ code: -1, stdout: '', stderr: e.message })
    }
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => child.kill(), timeout)
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    child.on('error', e => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: e.message }) })
    child.on('close', code => { clearTimeout(timer); resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() }) })
  })
}

/** Most bots at once on this machine (BOT_MAX_CONCURRENT); Infinity when unset. */
export const MAX_CONCURRENT = Number(process.env.BOT_MAX_CONCURRENT) || Infinity

export function containerName(meetingId) {
  return `notetaker-${meetingId}`
}

let ready = null
let readyAt = 0

/**
 * Can a bot be started right now? Cached briefly: the web app asks on every
 * page load and `docker version` is not instant.
 */
export async function readiness() {
  if (ready && Date.now() - readyAt < 15_000) return ready
  if (MODE === 'process') return local.readiness()
  if (MODE === 'queue') {
    // Hosted: a bot can be sent when the queue and the file store answer.
    const ok = (await queue.ready()) && (await files.blobReady())
    ready = { launcher: 'queue', dockerRunning: ok, imagePresent: ok, image: process.env.MEETING_IMAGE || null }
    readyAt = Date.now()
    return ready
  }
  const engine = await docker(['version', '--format', '{{.Server.Version}}'], { timeout: 10_000 })
  const dockerRunning = engine.code === 0
  const image = dockerRunning
    ? (await docker(['image', 'inspect', IMAGE, '--format', '{{.Id}}'], { timeout: 10_000 })).code === 0
    : false
  ready = { launcher: 'docker', dockerRunning, imagePresent: image, image: IMAGE }
  readyAt = Date.now()
  return ready
}

/** What the bot is told about its meeting, as environment variables. */
export function botEnv(rec, apiBase) {
  const env = {
    MEETING_URL: rec.url,
    ...(rec.passcode ? { MEETING_PASSCODE: rec.passcode } : {}),
    MEETING_ID: rec.id,
    API_BASE: apiBase,
    BOT_TOKEN: rec.token,
    BOT_NAME: rec.botName,
    BOT_AVATAR: rec.avatar ? 'true' : 'false',
    BOT_AVATAR_STYLE: rec.avatarStyle || 'robot',
  }
  // Talking bots listen live for conversation; their segments stay long.
  if (rec.talk) {
    env.BOT_TALK = 'true'
    // Stream to the realtime voice model when it is set up; otherwise the
    // bot sends each sentence to be transcribed and answered.
    if (useRealtime()) env.BOT_TALK_MODE = 'realtime'
  }
  // Posting the recording notice in the meeting's chat (Settings).
  if (settings.get().announce === false) env.BOT_ANNOUNCE = 'false'
  for (const key of ['MAX_MINUTES', 'ADMIT_TIMEOUT_S', 'SEGMENT_SECONDS']) {
    if (process.env[`BOT_${key}`]) env[key] = process.env[`BOT_${key}`]
  }
  return env
}

/**
 * Start a bot for this meeting. Resolves once Docker has accepted it (and
 * returns the container's name), or once the meeting is on the queue.
 */
export async function launch(rec, { port }) {
  if (MODE === 'queue') {
    await queue.enqueue(rec.id)
    return null
  }
  if (MODE === 'process') return local.launch(rec, botEnv(rec, `http://127.0.0.1:${port}`))
  const name = containerName(rec.id)
  const env = botEnv(rec, botApiBase(port))

  // Troubleshooting only: the bot saves what its browser sees into the
  // meeting's folder. Off by default — those pictures show the meeting,
  // including other people's video.
  const screenshots = /^(1|true|yes)$/i.test(process.env.BOT_SCREENSHOTS || '')
  const shotDir = path.resolve(store.meetingDir(rec.id), 'screenshots')
  if (screenshots) {
    await mkdir(shotDir, { recursive: true })
    env.SCREENSHOT_DIR = '/screenshots'
  }

  const args = [
    'run', '--detach',
    '--name', name,
    ...(screenshots ? ['--volume', `${shotDir}:/screenshots`] : []),
    '--label', `notetaker.meeting=${rec.id}`,
    // On a server, bots share a private network with the web app and reach it
    // by name (BOT_API_BASE=http://web:8080); nothing else is on that network.
    ...(process.env.BOT_NETWORK ? ['--network', process.env.BOT_NETWORK] : []),
    // Docker Desktop provides host.docker.internal already; plain Docker on
    // Linux needs it spelled out. Harmless where it is not needed.
    '--add-host', 'host.docker.internal:host-gateway',
    // A bot that runs away cannot take the whole machine with it.
    ...(process.env.BOT_CPUS ? ['--cpus', process.env.BOT_CPUS] : []),
    ...(process.env.BOT_MEMORY ? ['--memory', process.env.BOT_MEMORY] : []),
    '--shm-size', '512m',
    ...Object.entries(env).flatMap(([k, v]) => ['--env', `${k}=${v}`]),
    IMAGE,
  ]

  const result = await docker(args)
  if (result.code !== 0) throw new Error(result.stderr || `docker run exited ${result.code}`)
  readyAt = 0
  return name
}

/**
 * Ask the bot to leave. SIGTERM, so it reports `stop` on its way out. Hosted,
 * the record's stopRequested (set by the caller) is the request: the runner
 * checks for it every few seconds.
 */
export async function stop(rec) {
  if (MODE === 'queue') return
  if (MODE === 'process') return local.stop(rec.container)
  const name = rec.container
  if (!name) return
  // Time to post the notes in the meeting's chat before it goes.
  const result = await docker(['stop', '--time', '240', name], { timeout: 270_000 })
  if (result.code !== 0 && !/No such container/i.test(result.stderr)) {
    throw new Error(result.stderr || `docker stop exited ${result.code}`)
  }
}

/** The bot's recent console output, for when it did not work and someone asks why. */
export async function logs(rec, tail = 300) {
  if (MODE === 'queue' || MODE === 'process') return files.readText(rec.id, 'bot.log')
  const name = rec.container
  if (!name) return null
  const result = await docker(['logs', '--tail', String(tail), name], { timeout: 15_000 })
  if (result.code !== 0) return null
  // The bot writes to both streams; interleaving is lost but both are useful.
  return [result.stdout, result.stderr].filter(Boolean).join('\n')
}

/**
 * Poll a container until it has exited, keep its log beside the recording,
 * remove it, and report the exit code.
 *
 * Polling rather than `docker wait` so a Docker restart or a server restart
 * does not leave a watcher hanging on a process that no longer exists.
 */
export function watch(name, dir, onExit) {
  if (MODE === 'process') return local.watch(name, onExit)
  let stopped = false
  let unreachable = 0
  const tick = async () => {
    if (stopped) return
    const r = await docker(['inspect', '--format', '{{.State.Status}} {{.State.ExitCode}}', name], { timeout: 15_000 })
    if (r.code !== 0 && /No such (object|container)/i.test(r.stderr)) {
      stopped = true
      return onExit(null)
    }
    // Docker itself gone (Desktop quit, the PC slept): the container went with
    // it. Give it a minute to come back before calling the bot gone.
    if (r.code !== 0) {
      if (++unreachable >= 12) {
        stopped = true
        console.error(`[launcher] ${name}: Docker unreachable for a minute; treating the bot as gone`)
        return onExit(null)
      }
      return setTimeout(safeTick, 5_000)
    }
    unreachable = 0
    const [state, exitCode] = r.stdout.split(' ')
    if (state === 'exited' || state === 'dead') {
      stopped = true
      const log = await logs({ container: name }, 2000)
      if (log) await writeFile(path.join(dir, 'bot.log'), log + '\n').catch(() => {})
      await docker(['rm', '--force', name])
      return onExit(Number(exitCode))
    }
    setTimeout(safeTick, 5_000)
  }
  // A failed check must never stop the watching, or take the server down.
  const safeTick = () => tick().catch(e => {
    console.error(`[launcher] ${name}: check failed: ${e.message}`)
    if (!stopped) setTimeout(safeTick, 5_000)
  })
  setTimeout(safeTick, 5_000)
  return () => { stopped = true }
}
