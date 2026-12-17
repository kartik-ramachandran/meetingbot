// The notetaker as a Windows app.
//
// The notetaker's server runs inside this app, listening on this computer only
// (127.0.0.1), and the window shows its web page. Each meeting's bot is a
// background process driving Microsoft Edge (server/launcher-process.js), so
// there is no Docker, no hosting and nothing to install but this.
//
// Closing the window keeps the app in the tray: bots in meetings carry on, and
// scheduled ones still go out on time. While a bot is in a meeting the
// computer is kept from sleeping. Quitting asks the bots to leave first.
//
// Keys never go through the page. Whoever looks after the notetaker sends
// people a setup file (the same settings as server/.env); the app keeps it in
// its own folder (%APPDATA%\Buddy) and asks for it on first run.

import { app, BrowserWindow, Tray, Menu, dialog, ipcMain, powerSaveBlocker, session, shell, nativeImage } from 'electron'
import { execFile } from 'node:child_process'
import path from 'node:path'
import { existsSync, cpSync, copyFileSync, mkdirSync, writeFileSync, readFileSync, createWriteStream, rmSync, statSync, renameSync } from 'node:fs'
import { format } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createCompanion } from './companion.js'
import { callsIn, matchCalls, createCallWatch } from './calls.js'
import { createListener } from './listen.js'
import { watchForUpdates } from './updates.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.NOTETAKER_PORT || 47200)
const URL_HOME = `http://localhost:${PORT}/`
const hidden = process.argv.includes('--hidden')

// In the installed app, the server and the bot sit beside it in resources/;
// running from the repository, they are the repository's own.
const resources = app.isPackaged ? process.resourcesPath : path.join(here, '..')
const SERVER_DIR = path.join(resources, 'server')
const BOT_DIR = path.join(resources, 'bot')
// NOTETAKER_DATA: a separate folder, for trying a build without touching yours.
if (process.env.NOTETAKER_DATA) app.setPath('userData', process.env.NOTETAKER_DATA)
const data = app.getPath('userData')
// The app was called Notetaker: bring its setup, settings and recordings across,
// once, the first time Buddy runs. The old folder is left as it was.
if (!process.env.NOTETAKER_DATA && !existsSync(path.join(data, 'notetaker.env'))) {
  const old = path.join(app.getPath('appData'), 'Notetaker')
  for (const name of ['notetaker.env', 'settings.json', 'desktop.json', 'auth.json', 'recordings']) {
    try { if (existsSync(path.join(old, name))) cpSync(path.join(old, name), path.join(data, name), { recursive: true, errorOnExist: false }) }
    catch (e) { console.error(`[desktop] could not bring ${name} across from Notetaker: ${e.message}`) }
  }
}
const envFile = path.join(data, 'notetaker.env')
const prefsFile = path.join(data, 'desktop.json')
mkdirSync(data, { recursive: true })

// One copy per person: a second launch just shows the first one's window.
if (!app.requestSingleInstanceLock()) app.exit(0)

// Everything the app and its server say goes to buddy.log in the app's
// folder, for when something goes wrong on someone's computer. It says what
// happened, never what was said in a meeting. Logs from before version 0.8
// did hold some of that, so they go; and it never grows past a couple of MB.
const logPath = path.join(data, 'buddy.log'), oldLog = path.join(data, 'buddy-old.log'), logMark = path.join(data, '.log-v2')
try {
  if (!existsSync(logMark)) { rmSync(logPath, { force: true }); rmSync(oldLog, { force: true }); writeFileSync(logMark, '') }
  if (statSync(logPath, { throwIfNoEntry: false })?.size > 2 * 1024 * 1024) renameSync(logPath, oldLog)
} catch { /* keep going with the log as it is */ }
const logFile = createWriteStream(logPath, { flags: 'a' })
for (const level of ['log', 'warn', 'error']) {
  const original = console[level].bind(console)
  console[level] = (...args) => {
    logFile.write(`${new Date().toISOString()} ${format(...args)}
`)
    original(...args)
  }
}
process.on('uncaughtException', e => console.error('[desktop] uncaught:', e?.stack || e))
console.log(`[desktop] Buddy ${app.getVersion()} starting; data in ${data}`)

const prefs = (() => { try { return JSON.parse(readFileSync(prefsFile, 'utf8')) } catch { return {} } })()
const savePrefs = () => writeFileSync(prefsFile, JSON.stringify(prefs, null, 2))

Object.assign(process.env, {
  PORT: String(PORT),
  HOST: '127.0.0.1',
  ENV_FILE: envFile,
  OUT_DIR: path.join(data, 'recordings'),
  SETTINGS_FILE: path.join(data, 'settings.json'),
  AUTH_FILE: path.join(data, 'auth.json'),
  BOT_LAUNCHER: 'process',
  BOT_DIR,
  // Whisper and Kokoro, installed with the app (scripts/speech.mjs); from the
  // repository, the ones the last `npm run stage` laid out.
  SPEECH_DIR: process.env.SPEECH_DIR || (app.isPackaged ? path.join(resources, 'speech') : path.join(here, 'stage', 'speech')),
})

let win = null
let tray = null
let quitting = false
let bots = 0
let awake = null
let companion = null
let update = null      // { version, url }: a newer Buddy on GitHub

// Phosphor icons for the tray's menu (MIT): 16 px, and @2x beside each.
const menuIcon = name => nativeImage.createFromPath(path.join(here, 'assets', 'menu', `${name}.png`))
// By the clock: its own drawing, fitted to 16 px so it stays sharp.
const trayIcon = () => nativeImage.createFromPath(path.join(here, 'assets', 'tray.png'))
const icon = () => nativeImage.createFromPath(path.join(here, 'assets', 'icon.png'))

// --- Calls on this computer -------------------------------------------------
// Buddy asks whether to join one: once, as a Windows notification, and in its
// own window. See calls.js.

const CALLS_EXE = path.join(app.isPackaged ? resources : path.join(here, 'stage'), 'native', 'calls.exe')
let callWatch = null, listener = null
const callsNow = () => ({ calls: callWatch?.waiting() || [], here: listener?.now() || null })
const tellCalls = () => { win?.webContents.send('calls:changed', callsNow()); updateTray() }

/** Which apps are using the microphone, and the windows calls happen in. */
const onTheMic = () => new Promise((resolve, reject) => {
  execFile(CALLS_EXE, [String(process.pid)], { windowsHide: true, timeout: 10_000, encoding: 'utf8' }, (error, out) => {
    try { if (error) throw error; resolve(JSON.parse(out)) } catch (e) { reject(e) }
  })
})

async function lookForCalls() {
  const calls = callsIn(await onTheMic())
  if (!calls.length) return []
  const get = async (what, otherwise) => { try { const r = await session.defaultSession.fetch(`${URL_HOME}api/app/${what}`, { signal: AbortSignal.timeout(8000) }); return r.ok ? await r.json() : otherwise } catch { return otherwise } }
  const [news, meetings] = await Promise.all([get('alerts', {}), get('meetings', [])])
  return matchCalls(calls, { on: news.on || [], meetings: Array.isArray(meetings) ? meetings : [] })
}

function watchCalls(notify) {
  let awakeHere = null
  listener = createListener({ home: URL_HOME, callGone: app => Boolean(callWatch) && !callWatch.has(app), changed: () => {
    if (listener.now() && awakeHere === null) awakeHere = powerSaveBlocker.start('prevent-app-suspension')
    if (!listener.now() && awakeHere !== null) { powerSaveBlocker.stop(awakeHere); awakeHere = null }
    tellCalls()
  } })
  if (process.platform !== 'win32' || !existsSync(CALLS_EXE)) return
  callWatch = createCallWatch({
    look: lookForCalls,
    asking: () => companion.askingAboutCalls(),
    // Nothing about what the call is: a screen may be shared.
    ask: call => notify({ title: call.platform ? `You’re on a ${call.name} call` : 'You’re on a call', text: 'Want Buddy to join and take notes? Click to choose.', silent: true, click: showWindow }),
    changed: tellCalls,
  })
  setInterval(() => void callWatch.tick(), 15_000)
}

/** From the tray: open the window and look. */
function checkCalls() {
  const fresh = !win
  showWindow()
  if (fresh) win.webContents.once('did-finish-load', () => setTimeout(() => win?.webContents.send('calls:please-check'), 500))
  else win.webContents.send('calls:please-check')
}

// Only Buddy's own page may ask.
for (const [name, work] of Object.entries({ now: callsNow, check: () => (callWatch ? callWatch.check() : null), dismiss: id => callWatch?.dismiss(String(id)), stop: () => { void listener?.stop() },
  listen: call => listener.start({ title: String(call?.title || '').slice(0, 120), app: call?.name ? String(call.name) : null }) })) {
  ipcMain.handle(`calls:${name}`, (event, value) => {
    if (event.senderFrame !== event.sender.mainFrame || !event.senderFrame.url.startsWith(URL_HOME)) throw new Error('Not available here.')
    return work(value)
  })
}

// Settings → Where meetings are kept: Windows' own folder picker.
ipcMain.handle('folders:pick', async (event, start) => {
  if (event.senderFrame !== event.sender.mainFrame || !event.senderFrame.url.startsWith(URL_HOME)) throw new Error('Not available here.')
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: 'Where should Buddy keep your meetings?', buttonLabel: 'Keep them here',
    defaultPath: typeof start === 'string' ? start : undefined, properties: ['openDirectory', 'createDirectory'],
  })
  return canceled ? null : filePaths[0]
})
ipcMain.handle('folders:open', event => {
  if (event.senderFrame !== event.sender.mainFrame || !event.senderFrame.url.startsWith(URL_HOME)) throw new Error('Not available here.')
  return shell.openPath(process.env.OUT_DIR)
})

/** Ticks and dots in the tray's menu as Phosphor icons rather than Windows' own marks. */
const withTicks = items => items.map(item => {
  if (item.submenu) return { ...item, submenu: withTicks(item.submenu) }
  if (item.type !== 'checkbox' && item.type !== 'radio') return item
  const { type, checked, click, ...rest } = item
  const sign = type === 'radio' ? (checked ? 'radio-on' : 'radio-off') : (checked ? 'tick-on' : 'tick-off')
  return { ...rest, icon: menuIcon(sign), click: () => { click({ checked: type === 'radio' || !checked }); updateTray() } }
})

/** Ask for the setup file. True if one was put in place. */
async function chooseSetupFile(parent) {
  const { canceled, filePaths } = await dialog.showOpenDialog(parent, {
    title: 'Choose the Buddy setup file',
    buttonLabel: 'Use this setup file',
    properties: ['openFile'],
    filters: [{ name: 'Buddy setup', extensions: ['env', 'txt'] }, { name: 'All files', extensions: ['*'] }],
  })
  if (canceled || !filePaths[0]) return false
  copyFileSync(filePaths[0], envFile)
  return true
}

async function firstRun() {
  // Buddy needs no setup file: speech is built in, and Claude Code (signed in
  // on this computer) writes the notes. A setup file is only for a team's own
  // AI services, loaded from the tray when someone sends one. So no question
  // here, unless asked for (BUDDY_ASK_FOR_SETUP=1).
  if (existsSync(envFile) || process.env.BUDDY_ASK_FOR_SETUP !== '1') return
  const { response } = await dialog.showMessageBox({
    type: 'info', icon: menuIcon('info'),
    title: 'Set up Buddy',
    message: 'Buddy needs its setup file.',
    detail: 'Whoever looks after Buddy for your team will have sent you a setup file. Choose it now, or later from the tray icon (Load setup file).',
    buttons: ['Choose setup file…', 'Later'],
    defaultId: 0,
  })
  if (response === 0) await chooseSetupFile()
}

async function startServer() {
  // A server that cannot load must say so, not leave the app hanging.
  await Promise.race([
    import(pathToFileURL(path.join(SERVER_DIR, 'server.js')).href),
    new Promise((_, reject) => setTimeout(() => reject(new Error('Buddy took too long to load')), 30_000)),
  ])
  // server.js starts listening once it has loaded its records.
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${URL_HOME}healthz`)).ok) return } catch { /* not yet */ }
    await new Promise(r => setTimeout(r, 200))
  }
  throw new Error('Buddy did not start')
}

const BAR = { color: 'rgba(0, 0, 0, 0)', symbolColor: '#eaf6ea', height: 44 }

function showWindow() {
  if (win) { win.show(); win.focus(); return }
  win = new BrowserWindow({
    width: 1280, height: 860, minWidth: 420, minHeight: 600,
    title: 'Buddy', icon: icon(), autoHideMenuBar: true, backgroundColor: '#07150f',
    // The page goes right to the top; Windows' own buttons sit over it.
    titleBarStyle: 'hidden', titleBarOverlay: BAR,
    webPreferences: { preload: path.join(here, 'app-preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  })
  win.loadURL(URL_HOME)
  // The app's own pages and Microsoft sign-in stay in the window; any other
  // link opens in the browser.
  const inApp = url => url.startsWith(URL_HOME) || /^https:\/\/login\.(microsoftonline|live)\.com\//.test(url)
    || (process.env.MS_LOGIN_BASE && url.startsWith(process.env.MS_LOGIN_BASE))
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' } })
  win.webContents.on('will-navigate', (e, url) => { if (!inApp(url)) { e.preventDefault(); shell.openExternal(url) } })
  // Microsoft's sign-in page knows nothing of that: it gets a strip to drag by.
  win.webContents.on('did-finish-load', () => {
    const ours = win.webContents.getURL().startsWith(URL_HOME)
    try { win.setTitleBarOverlay(ours ? BAR : { ...BAR, color: '#ffffff', symbolColor: '#222222' }) } catch { /* it looks as it did */ }
    if (!ours) win.webContents.insertCSS('html::before { content: ""; position: fixed; inset: 0 140px auto 0; height: 44px; z-index: 99999; -webkit-app-region: drag; }').catch(() => {})
  })
  win.on('close', e => {
    if (quitting) return
    e.preventDefault()
    win.hide()
    if (!prefs.toldAboutTray) {
      prefs.toldAboutTray = true; savePrefs()
      tray?.displayBalloon({ icon: icon(), title: 'Buddy is still running', content: 'It stays here in the tray so Buddy can stay in its meetings. Right-click the icon to quit.' })
    }
  })
  win.on('closed', () => { win = null })
}

function updateTray() {
  if (!tray) return
  const noting = listener?.now()
  tray.setToolTip(noting ? 'Buddy is taking notes on your call' : bots ? `Buddy: ${bots} in ${bots === 1 ? 'a meeting' : 'meetings'}` : 'Buddy')
  tray.setContextMenu(Menu.buildFromTemplate(withTicks([
    ...(noting ? [{ label: 'Stop taking notes on this call', icon: menuIcon('stop'), click: () => void listener.stop() }, { type: 'separator' }] : []),
    { label: 'Open Buddy', icon: menuIcon('open'), click: showWindow },
    ...(companion ? [
      { label: 'Talk to Buddy', icon: menuIcon('talk'), accelerator: 'CommandOrControl+Alt+B', click: () => companion.talk() },
      ...(companion.recording() ? [{ label: 'Stop screen recording', icon: menuIcon('stop'), click: () => companion.stopRecording() }] : []),
      { label: 'Check for calls in progress', icon: menuIcon('call'), click: () => checkCalls() },
      { label: 'Show the robot', icon: menuIcon('robot'), click: () => companion.summon() },
      companion.menu(),
    ] : []),
    { type: 'separator' },
    ...(update ? [{ label: `Get Buddy ${update.version}`, icon: menuIcon('open'), click: () => shell.openExternal(update.url) }] : []),
    { label: 'Load setup file…', icon: menuIcon('setup'), click: async () => {
      if (await chooseSetupFile(win)) { app.relaunch(); quit(true) }
    } },
    { label: 'Open recordings folder', icon: menuIcon('folder'), click: () => shell.openPath(process.env.OUT_DIR) },
    { label: 'Start with Windows', type: 'checkbox', checked: app.getLoginItemSettings({ args: ['--hidden'] }).openAtLogin, click: item => {
      app.setLoginItemSettings({ openAtLogin: item.checked, args: ['--hidden'] })
      prefs.startWithWindows = item.checked; savePrefs()
    } },
    { type: 'separator' },
    { label: 'Quit Buddy', icon: menuIcon('quit'), click: () => quit() },
  ])))
}

/** Quit, after asking the bots in meetings to leave properly. */
async function quit(force = false) {
  if (listener?.now() && !force) {
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning', icon: menuIcon('warning'), title: 'Quit Buddy', message: 'Buddy is taking notes on your call.',
      detail: 'Quitting stops it now. The notes cover what it has heard, and are written when Buddy is next open.',
      buttons: ['Stop and quit', 'Keep going'], defaultId: 1, cancelId: 1,
    })
    if (response !== 0) return
  }
  if (listener?.now()) await Promise.race([listener.stop(), new Promise(r => setTimeout(r, 15_000))])
  if (bots && !force) {
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning', icon: menuIcon('warning'), title: 'Quit Buddy',
      message: `Buddy is in ${bots === 1 ? 'a meeting' : `${bots} meetings`}.`,
      detail: 'Quitting makes them leave now. The notes cover what they recorded.',
      buttons: ['Leave and quit', 'Keep running'], defaultId: 1, cancelId: 1,
    })
    if (response !== 0) return
  }
  quitting = true
  companion?.stop()
  try {
    const local = await import(pathToFileURL(path.join(SERVER_DIR, 'launcher-process.js')).href)
    await Promise.race([local.stopAll(), new Promise(r => setTimeout(r, 30_000))])
  } catch { /* quitting anyway */ }
  app.exit(0)
}

// Bots in meetings keep the computer from sleeping, and show in the tray.
process.on('notetaker:bots', n => {
  bots = n
  if (n > 0 && awake === null) awake = powerSaveBlocker.start('prevent-app-suspension')
  if (n === 0 && awake !== null) { powerSaveBlocker.stop(awake); awake = null }
  updateTray()
})

app.on('second-instance', showWindow)
app.on('window-all-closed', () => { /* stay in the tray */ })

// Windows heads a notification with the name of whichever Start menu entry has
// the app's ID, and with the bare ID if there is none. The installer makes one;
// run from its folder, Buddy makes its own.
const APP_ID = 'app.notetaker.desktop'          // the same as build.appId in package.json
function nameOurselves() {
  if (process.platform !== 'win32' || !app.isPackaged) return
  const entry = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Buddy.lnk')
  let there = null
  try { there = shell.readShortcutLink(entry) } catch { /* none yet */ }
  // One that works is left alone, even if it opens another copy.
  const good = there?.appUserModelId === APP_ID && existsSync(there.target)
  const made = good || shell.writeShortcutLink(entry, there ? 'replace' : 'create', {
    target: process.execPath, cwd: path.dirname(process.execPath), icon: process.execPath, iconIndex: 0, description: 'Buddy', appUserModelId: APP_ID,
  })
  if (!made) console.warn('[desktop] could not add Buddy to the Start menu')
  // Without an entry the ID itself is shown, so then it had better read well.
  app.setAppUserModelId(made ? APP_ID : 'Buddy')
}

app.whenReady().then(async () => {
  nameOurselves()
  // On by default, so Buddy joins scheduled meetings even if nobody opened the
  // app. Checked on every start: after a rename or a move, Windows' entry may
  // point at an app that is no longer there.
  if (app.isPackaged && prefs.startWithWindows !== false && !app.getLoginItemSettings({ args: ['--hidden'] }).openAtLogin) {
    app.setLoginItemSettings({ openAtLogin: true, args: ['--hidden'] })
    prefs.startWithWindows = true; savePrefs()
  }
  await firstRun()
  try {
    await startServer()
  } catch (e) {
    console.error('[desktop] could not start:', e?.stack || e)
    dialog.showMessageBoxSync({ type: 'error', icon: menuIcon('error'), title: 'Buddy', message: 'Buddy couldn’t start', detail: `${e.message}

Details are in ${path.join(data, 'buddy.log')}.\n\nIf another copy is running, quit it from its tray icon. Otherwise restart the computer and try again.` })
    app.exit(1)
    return
  }
  tray = new Tray(trayIcon())
  tray.on('click', showWindow)
  // A Windows notification. From the tray icon, so it works without being installed.
  let clicked = null
  tray.on('balloon-click', () => { clicked?.(); clicked = null })
  tray.on('balloon-show', () => console.log('[desktop] notification shown'))
  const notify = ({ title, text, silent, click }) => {
    clicked = click
    tray.displayBalloon({ icon: icon(), title, content: text.slice(0, 250), noSound: silent === true, respectQuietTime: true })
  }
  companion = createCompanion({ home: URL_HOME, menuIcon, prefs, savePrefs, changed: updateTray, openApp: showWindow, notify,
    openMeeting: id => { showWindow(); win.loadURL(`${URL_HOME}#/meetings/${encodeURIComponent(id)}`) },
    openPage: hash => { showWindow(); win.loadURL(`${URL_HOME}${hash}`) },
  })
  watchCalls(notify)
  // A newer Buddy: in the tray menu, and said once per version.
  if (app.isPackaged) watchForUpdates({ current: app.getVersion(), onFound: found => {
    const fresh = update?.version !== found.version
    update = found
    updateTray()
    if (fresh && prefs.toldAboutUpdate !== found.version) {
      prefs.toldAboutUpdate = found.version; savePrefs()
      notify({ title: `Buddy ${found.version} is ready`, text: 'Click to download it. Your meetings and settings stay as they are.', click: () => shell.openExternal(found.url) })
    }
  } })
  updateTray()
  if (!hidden) showWindow()
})
