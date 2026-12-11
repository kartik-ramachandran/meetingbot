// Buddy's own browser: for a calendar someone would rather sign in to than
// link to. Only in the desktop app on Windows.
//
// It is the person's own default browser (Edge, Chrome…) with a profile of
// its own, so it cannot see their everyday one. They sign in once,
// in an ordinary window that Buddy does not control or watch; from then on
// Buddy opens the calendar in the background and reads it (bot/src/browse.js).

import { spawn, fork, execFile } from 'node:child_process'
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

// The week has every detail; the month has the weeks after it, and `months`
// more follow. (An address for another week is ignored: Outlook always opens on this one.)
const views = base => () => [`${base}/view/week`, `${base}/view/month`]
const OUTLOOK = ['outlook.live.com', 'outlook.office.com', 'outlook.office365.com', 'outlook.cloud.microsoft']
const personal = { home: OUTLOOK, outlook: true, months: 2, item: 'https://outlook.live.com/calendar/0/item/', pages: views('https://outlook.live.com/calendar/0') }
const work = { home: OUTLOOK, outlook: true, months: 2, item: 'https://outlook.office.com/calendar/item/', pages: views('https://outlook.office.com/calendar') }
/**
 * The calendars it can read: where to sign in, then what to open and which
 * addresses mean it worked. Outlook has two homes, and people sign in to either
 * kind of account from either, so whichever was chosen, both are tried.
 */
export const SITES = {
  google: { name: 'Google Calendar', start: 'https://calendar.google.com/calendar/r/agenda', tries: [{ home: ['calendar.google.com'], pages: () => ['https://calendar.google.com/calendar/r/agenda'] }] },
  outlook: { name: 'Outlook.com', outlook: true, start: 'https://outlook.live.com/calendar/0/view/week', tries: [personal, work] },
  office: { name: 'Outlook (work or school)', outlook: true, start: 'https://outlook.office.com/calendar/view/week', tries: [work, personal] },
}

// Browsers Buddy can read with: Chrome, Edge, and others built on the same engine.
const KNOWN = [[/chrome\.exe$/i, 'chrome', 'Chrome'], [/msedge\.exe$/i, 'msedge', 'Edge'], [/brave\.exe$/i, null, 'Brave'], [/vivaldi\.exe$/i, null, 'Vivaldi'], [/opera\.exe$/i, null, 'Opera']]

const registry = (key, value) => new Promise(resolve => {
  execFile('reg', ['query', key, ...(value ? ['/v', value] : ['/ve'])], { windowsHide: true, timeout: 5000 }, (error, out) => resolve(error ? null : /REG_\w+\s+(.+?)\s*$/m.exec(out)?.[1] ?? null))
})

/** The program in a Windows open command: "C:\\...\\msedge.exe" --single-argument %1 */
export const programIn = command => /^\s*"([^"]+\.exe)"|^\s*(.+?\.exe)\b/i.exec(command || '')?.slice(1).find(Boolean) ?? null

/** What an .exe is to Buddy, or null for one it cannot read with (Firefox). */
export function known(exe) {
  const match = KNOWN.find(([pattern]) => pattern.test(exe || ''))
  return match ? { exe, channel: match[1], name: match[2], id: match[2].toLowerCase() } : null
}

/**
 * The person's own default browser, as Windows has it now: asked each time, so
 * changing it in Windows changes it here. If that is one Buddy cannot read
 * with, or none is set, whichever of Edge and Chrome is installed.
 */
async function find({ read = registry, there = existsSync } = {}) {
  const chosen = await read('HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice', 'ProgId')
  const command = chosen && /^[\w.-]+$/.test(chosen) ? await read(`HKCR\\${chosen}\\shell\\open\\command`) : null
  const exe = programIn(command)
  if (exe && there(exe) && known(exe)) return known(exe)
  const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean)
  for (const parts of [['Microsoft', 'Edge', 'Application', 'msedge.exe'], ['Google', 'Chrome', 'Application', 'chrome.exe']]) {
    const found = roots.map(r => path.join(r, ...parts)).find(there)
    if (found) return known(found)
  }
  return null
}
export { find as defaultBrowser }

// Each browser keeps its own: one cannot read another's sign-ins.
const profileFor = browser => path.join(PROFILE, browser.id)

export const browserName = async () => (process.platform === 'win32' && LAUNCHER === 'process' && !HOSTED && existsSync(READER) ? (await find())?.name ?? null : null)

// Left alone, Edge signs a new profile in to Windows' own account and syncs
// that person's work browsing into it. Buddy gets the account they choose to
// sign in to, and nothing else. (bot/src/browse.js has the same.)
export const KEEP_TO_ITSELF = ['--disable-sync', '--disable-features=msImplicitSignin,msEdgeSyncConsent,msEdgeFirstRunExperience']

const sleep = ms => new Promise(r => setTimeout(r, ms))
// The program started hands over to another and goes, so it cannot be waited
// for. This file is there for exactly as long as the browser is.
const running = browser => existsSync(path.join(profileFor(browser), 'lockfile'))

let open = null                  // the sign-in window, from being asked for until it is closed
let reading = false              // Buddy has it open in the background

/** Whether Buddy's browser window is open in front of the person. */
export async function windowOpen() {
  if (open) return true
  const browser = reading ? null : await find()
  return Boolean(browser && running(browser))
}

async function start(browser, site, args) {
  const child = spawn(browser.exe, [`--user-data-dir=${profileFor(browser)}`, '--no-first-run', '--no-default-browser-check', '--disable-background-mode', '--hide-crash-restore-bubble', ...KEEP_TO_ITSELF, ...args, SITES[site].start], { stdio: 'ignore' })
  await new Promise((resolve, reject) => { child.on('spawn', resolve); child.on('error', reject) })
}

/**
 * Open a window to sign in to a calendar, or a tab in the one already open, so
 * several can be signed in to at once. Resolves when the person closes it.
 */
export async function signIn(site, { args = [] } = {}) {
  if (!await browserName()) throw new Error('Buddy has no browser to use on this computer.')
  if (open) {
    const { browser, closed } = open
    await start(await browser, site, args)
    return closed
  }
  const browser = find()
  const closed = (async () => {
    const b = await browser
    await queue                  // a background read in progress finishes first
    await mkdir(profileFor(b), { recursive: true })
    await start(b, site, args)
    for (let i = 0; i < 100 && !running(b); i++) await sleep(200)
    if (!running(b)) throw new Error(`${b.name} didn’t open`)
    while (running(b)) await sleep(500)
    // It finishes writing the sign-in down just after the window goes.
    await sleep(1500)
  })().finally(() => { open = null })
  open = { browser, closed }
  return closed
}

let queue = Promise.resolve()    // one profile, so one thing at a time

/** A calendar's pages, { pages, items }. Throws with code 'signed-out' when they need to sign in. */
export function readSite(site, from) {
  return inTurn(() => readNow(site, from))
}

/** The meeting link on one event's own page in Outlook, or null if it has none. */
export function findLink(site, page, title) {
  return inTurn(async () => {
    const answer = await once(site, SITES[site].tries.slice(0, 1).map(t => ({ ...t, pages: () => [page], find: title })))
    return answer.link || null
  })
}

function inTurn(work) {
  const next = queue.then(work)
  queue = next.catch(() => {})
  return next
}

async function readNow(site, from) {
  const answer = await once(site, SITES[site].tries, from)
  // Each event's own page, for its link when it is wanted.
  return { pages: answer.pages, ahead: answer.ahead || 0, items: (answer.items || []).map(({ id, ...i }) => ({ ...i, page: answer.via.item ? answer.via.item + encodeURIComponent(id) : null })) }
}

async function once(site, tries, from) {
  const browser = await find()
  if (!browser) throw new Error('Buddy has no browser to use on this computer')
  if (open || running(browser)) throw new Error('Buddy’s browser window is open. Close it and I’ll carry on')
  const { name } = SITES[site]
  reading = true
  let answer
  try {
    for (const via of tries) {
      answer = { ...await ask(browser, { pages: via.pages(from), home: via.home, outlook: via.outlook, months: via.months, find: via.find }), via }
      if (!answer.signedOut) break
    }
  } finally { reading = false }
  if (answer.signedOut) throw Object.assign(new Error(`You’re not signed in to ${name} in Buddy’s browser`), { code: 'signed-out' })
  if (answer.error === 'in-use') throw new Error('Buddy’s browser window is open. Close it and I’ll carry on')
  if (answer.error) throw new Error(`I couldn’t open ${name}: ${answer.error}`)
  return answer
}

/** Have a process of its own read these pages (bot/src/browse.js). */
async function ask(browser, what) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !SECRET.test(k)))
  const child = fork(READER, [], { cwd: BOT_DIR, execPath: process.execPath, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
    env: { ...env, ELECTRON_RUN_AS_NODE: '1', BROWSE: JSON.stringify({ profile: profileFor(browser), channel: browser.channel, exe: browser.channel ? undefined : browser.exe, ...what }) } })
  const answer = await new Promise(resolve => {
    const timer = setTimeout(() => resolve({ error: 'it took too long' }), READ_TIMEOUT_MS)
    child.on('message', m => { clearTimeout(timer); resolve(m) })
    child.on('exit', () => { clearTimeout(timer); resolve({ error: 'the browser stopped' }) })
    child.on('error', e => { clearTimeout(timer); resolve({ error: e.message }) })
  })
  // Let it close the browser behind it, so the profile is free for the next.
  if (child.exitCode === null) await Promise.race([new Promise(r => child.on('exit', r)), sleep(5000)])
  if (child.exitCode === null) child.kill()
  return answer
}

/** Whether Buddy's browser has been used before, so may still be signed in. */
export async function usedBefore() {
  const browser = await find()
  return Boolean(browser && existsSync(path.join(profileFor(browser), 'Default')) && !await windowOpen())
}

/** Sign out of everything and forget it: the whole profile goes. */
export async function forget() {
  await queue
  await rm(PROFILE, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
}
