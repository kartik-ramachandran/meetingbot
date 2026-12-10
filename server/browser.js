// Buddy's own browser: for a calendar someone would rather sign in to than
// link to. Only in the desktop app on Windows.
//
// It is a Chrome (or Edge) with a profile of its own, so it starts signed in
// to nothing and cannot see the person's everyday browser. They sign in once,
// in an ordinary window that Buddy does not control or watch; from then on
// Buddy opens the calendar in the background and reads it (bot/src/browse.js).

import { spawn, fork } from 'node:child_process'
import { existsSync } from 'node:fs'
import { rm, mkdir } from 'node:fs/promises'
import path from 'node:path'
import * as store from './store.js'
import { LAUNCHER, HOSTED } from './config.js'
import { BOT_DIR } from './launcher-process.js'

const PROFILE = process.env.BROWSER_PROFILE || path.join(path.dirname(path.resolve(store.OUT)), 'browser')
const READER = path.join(BOT_DIR, 'src', 'browse.js')
const READ_TIMEOUT_MS = 120_000
const SECRET = /KEY|SECRET|PASSWORD|TOKEN|DATABASE_URL|CONNECTION_STRING|CLIENT_ID/i

const ymd = d => `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`
const week = base => (from) => [`${base}/view/week`, `${base}/view/week/${ymd(new Date(from.getFullYear(), from.getMonth(), from.getDate() + 7))}`]
/** The calendars it can read: where to sign in, what to open, and which addresses mean it worked. */
export const SITES = {
  google: { name: 'Google Calendar', start: 'https://calendar.google.com/calendar/r/agenda', home: ['calendar.google.com'], pages: () => ['https://calendar.google.com/calendar/r/agenda'] },
  outlook: { name: 'Outlook.com', start: 'https://outlook.live.com/calendar/0/view/week', home: ['outlook.live.com'], pages: week('https://outlook.live.com/calendar/0') },
  office: { name: 'Outlook (work or school)', start: 'https://outlook.office.com/calendar/view/week', home: ['outlook.office.com', 'outlook.office365.com', 'outlook.cloud.microsoft'], pages: week('https://outlook.office.com/calendar') },
}

/** Chrome if there is one, else Edge: Edge signs in to Windows' own account by itself, which may not be the one wanted. */
function find() {
  const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean)
  for (const [channel, ...parts] of [['chrome', 'Google', 'Chrome', 'Application', 'chrome.exe'], ['msedge', 'Microsoft', 'Edge', 'Application', 'msedge.exe']]) {
    const exe = roots.map(r => path.join(r, ...parts)).find(existsSync)
    if (exe) return { channel, exe, name: channel === 'chrome' ? 'Chrome' : 'Edge' }
  }
  return null
}

export const browserName = () => (process.platform === 'win32' && LAUNCHER === 'process' && !HOSTED && existsSync(READER) ? find()?.name ?? null : null)

let window = null               // the sign-in window, while it is open

/** Open a window to sign in to a calendar. Resolves when the person closes it. */
export async function signIn(site) {
  if (!browserName()) throw new Error('Buddy has no browser to use on this computer.')
  if (window) throw Object.assign(new Error('Buddy’s browser window is already open. Finish there and close it first.'), { status: 409 })
  await mkdir(PROFILE, { recursive: true })
  const { exe } = find()
  const child = spawn(exe, [`--user-data-dir=${PROFILE}`, '--no-first-run', '--no-default-browser-check', '--disable-background-mode', '--new-window', SITES[site].start], { stdio: 'ignore' })
  window = child
  try { await new Promise((resolve, reject) => { child.on('exit', resolve); child.on('error', reject) }) }
  finally { window = null }
  // It finishes writing the sign-in down just after the window goes.
  await new Promise(r => setTimeout(r, 1500))
}

let queue = Promise.resolve()    // one profile, so one thing at a time

/** The words on a calendar's pages. Throws with code 'signed-out' when they need to sign in. */
export function readSite(site, from) {
  const next = queue.then(() => readNow(site, from))
  queue = next.catch(() => {})
  return next
}

async function readNow(site, from) {
  const browser = find()
  if (!browser) throw new Error('Buddy has no browser to use on this computer')
  if (window) throw new Error('Buddy’s browser window is open. Close it and I’ll carry on')
  const { name, pages, home } = SITES[site]
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !SECRET.test(k)))
  const child = fork(READER, [], { cwd: BOT_DIR, execPath: process.execPath, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
    env: { ...env, ELECTRON_RUN_AS_NODE: '1', BROWSE: JSON.stringify({ profile: PROFILE, channel: browser.channel, pages: pages(from), home }) } })
  const answer = await new Promise(resolve => {
    const timer = setTimeout(() => resolve({ error: 'it took too long' }), READ_TIMEOUT_MS)
    child.on('message', m => { clearTimeout(timer); resolve(m) })
    child.on('exit', () => { clearTimeout(timer); resolve({ error: 'the browser stopped' }) })
    child.on('error', e => { clearTimeout(timer); resolve({ error: e.message }) })
  })
  if (child.exitCode === null) setTimeout(() => child.kill(), 3000).unref()
  if (answer.signedOut) throw Object.assign(new Error(`You’re not signed in to ${name} in Buddy’s browser`), { code: 'signed-out' })
  if (answer.error === 'in-use') throw new Error('Buddy’s browser window is open. Close it and I’ll carry on')
  if (answer.error) throw new Error(`I couldn’t open ${name}: ${answer.error}`)
  return answer.pages
}

/** Sign out of everything and forget it: the whole profile goes. */
export async function forget() {
  await queue
  if (window) { window.kill(); await new Promise(r => setTimeout(r, 1000)) }
  await rm(PROFILE, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
}
