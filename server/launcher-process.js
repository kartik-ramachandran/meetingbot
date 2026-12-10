// Bots as processes on this computer: the Windows desktop app.
//
// No Docker. Each meeting's bot is bot/src/index.js run as a child process
// (with Electron's own Node when inside the desktop app), driving Microsoft
// Edge, hearing the meeting from inside the page (bot/src/page-audio.js) so
// nothing plays out of this computer's speakers. It reports to this server on
// 127.0.0.1 exactly as a container does.
//
// Windows cannot send a child SIGTERM, so leaving is asked for over the IPC
// channel; the bot then reports its stop and closes the browser itself.

import { fork } from 'node:child_process'
import { createWriteStream, existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as store from './store.js'

const here = path.dirname(fileURLToPath(import.meta.url))
export const BOT_DIR = process.env.BOT_DIR || path.join(here, '..', 'bot')
const ENTRY = path.join(BOT_DIR, 'src', 'index.js')

// Whatever looks like a key stays with the server; the bot has its token.
const SECRET = /KEY|SECRET|PASSWORD|TOKEN|DATABASE_URL|CONNECTION_STRING|CLIENT_ID/i

const running = new Map()   // name -> { child, exited: Promise<code> }

/** Edge (or Chrome) where Windows installs it. */
function browserFound() {
  if (process.platform !== 'win32') return true
  const roots = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean)
  return roots.some(r => existsSync(path.join(r, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
    || existsSync(path.join(r, 'Google', 'Chrome', 'Application', 'chrome.exe')))
}

export function readiness() {
  return { launcher: 'process', dockerRunning: browserFound(), imagePresent: existsSync(ENTRY), image: null }
}

/** Bots running now, for the desktop app (it keeps the computer awake for them). */
export function count() {
  return running.size
}

export async function launch(rec, env) {
  const name = `bot-${rec.id}`
  const dir = store.meetingDir(rec.id)
  await mkdir(dir, { recursive: true })
  const childEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !SECRET.test(k)))
  Object.assign(childEnv, env, {
    BOT_AUDIO: 'page',
    // Inside the desktop app, process.execPath is Electron: run it as Node.
    ELECTRON_RUN_AS_NODE: '1',
  })
  if (/^(1|true|yes)$/i.test(process.env.BOT_SCREENSHOTS || '')) {
    childEnv.SCREENSHOT_DIR = path.join(dir, 'screenshots')
    await mkdir(childEnv.SCREENSHOT_DIR, { recursive: true })
  }
  const child = fork(ENTRY, [], {
    cwd: BOT_DIR,
    env: childEnv,
    execPath: process.execPath,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  })
  // The bot's own log, beside the meeting's recording.
  const log = createWriteStream(path.join(dir, 'bot.log'), { flags: 'a' })
  child.stdout.pipe(log, { end: false })
  child.stderr.pipe(log, { end: false })
  const exited = new Promise(resolve => {
    child.on('exit', code => { running.delete(name); log.end(); process.emit('notetaker:bots', running.size); resolve(code) })
    child.on('error', e => { log.write(`[launcher] ${e.message}\n`) })
  })
  running.set(name, { child, exited })
  process.emit('notetaker:bots', running.size)
  return name
}

/**
 * Ask the bot to leave. It may stay a couple of minutes to post the notes in
 * the meeting's chat; if it has not gone in four, end it.
 */
export async function stop(name, { notes = true } = {}) {
  const bot = running.get(name)
  if (!bot) return
  try { bot.child.send({ type: 'leave', notes }) } catch { bot.child.kill() }
  const timer = setTimeout(() => bot.child.kill(), 240_000)
  await bot.exited
  clearTimeout(timer)
}

/** Call onExit(code) when the bot has gone; at once if it is not running (a restart). */
export function watch(name, onExit) {
  const bot = running.get(name)
  if (!bot) { setTimeout(() => onExit(null), 0); return }
  bot.exited.then(code => onExit(code))
}

/** End every bot, for when the app quits: each leaves its meeting properly, straight away. */
export async function stopAll() {
  await Promise.all([...running.keys()].map(name => stop(name, { notes: false })))
}
