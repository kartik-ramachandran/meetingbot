// Taking notes of a call from this computer, for calls Buddy cannot join: a
// one-to-one, or one somebody just started, with no link to let it in by.
//
// A window nobody sees (assets/listen-page.js) hears the microphone and what
// the computer plays, and hands over a piece of sound every 25 seconds. From
// there it is a meeting like any other: the pieces go to the server as a
// bot's do (server/bot-api.js), which writes the transcript and the notes.
//
// Nobody else on the call can see this, so it starts only once the person has
// said that the others know (the page asks), and Buddy's window and the tray
// say so all the while.

import { BrowserWindow, desktopCapturer, ipcMain, session } from 'electron'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const QUIET_MS = 15 * 60_000, LONGEST_MS = 4 * 3600_000, GONE_QUIET_MS = 60_000

export function createListener({ home, changed = () => {}, callGone = () => false }) {
  let now = null                 // { id, token, title, app, startedAt, window, heard, sending }

  const request = async (what, options = {}) => {
    // Not the browser's fetch: the server takes one of those for another site's. The sign-in cookie goes by hand.
    const cookies = await session.defaultSession.cookies.get({ url: home })
    const response = await fetch(`${home}${what}`, { signal: AbortSignal.timeout(20_000), ...options, headers: { ...options.headers, ...(cookies.length ? { Cookie: cookies.map(c => `${c.name}=${c.value}`).join('; ') } : {}) } })
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || `the app answered ${response.status}`)
    return response
  }
  const bot = async (what, body, headers = {}) => {
    const response = await fetch(`${home}api/meetings/bot/${now.id}/${what}`, { method: 'POST', body, headers: { Authorization: `Bearer ${now.token}`, ...headers }, signal: AbortSignal.timeout(20_000) })
    if (!response.ok) throw new Error(`the app answered ${response.status}`)
  }
  const mine = event => now?.window && !now.window.isDestroyed() && event.sender === now.window.webContents
  const json = { 'Content-Type': 'application/json' }

  async function upload(part, n) {
    const form = new FormData()
    form.append('audio', new Blob([part.wav], { type: 'audio/wav' }), `seg-${String(n).padStart(5, '0')}.wav`)
    form.append('speechContext', JSON.stringify({ startMs: part.startMs, endMs: part.endMs, timeline: part.timeline, recordingStartedAt: now.startedAt, participantNames: ['You', 'Others'] }))
    for (let attempt = 1; ; attempt++) {
      try { await bot('chunk', form); return }
      catch (e) { if (attempt === 3) { console.error(`[listen] lost a piece: ${e.message}`); return } await new Promise(r => setTimeout(r, attempt * 1500)) }
    }
  }

  ipcMain.handle('listen:segment', (event, part) => {
    if (!mine(event)) return
    const n = now.pieces++
    now.sending = now.sending.then(() => upload(part, n))
  })
  ipcMain.on('listen:level', (event, l) => {
    if (!mine(event)) return
    const was = JSON.stringify(now.heard)
    Object.assign(now, { heard: l.heard, quietMs: l.quietMs, othersQuietMs: l.othersQuietMs })
    if (JSON.stringify(now.heard) !== was) changed()
  })
  ipcMain.on('listen:lost', event => { if (mine(event)) { console.warn('[listen] the sound stopped'); void stop() } })
  // The page's own Stop button, by way of the server.
  process.on('notetaker:here-stop', id => { if (now?.id === id) void stop() })

  // The call is over, or everyone has gone quiet for good: stop by itself.
  setInterval(() => {
    if (!now || now.stopping) return
    const gone = now.app && callGone(now.app) && now.othersQuietMs > GONE_QUIET_MS
    if (gone || now.quietMs > QUIET_MS || Date.now() - Date.parse(now.startedAt) > LONGEST_MS) { console.log('[listen] the call is over'); void stop() }
  }, 15_000)

  function openWindow() {
    const s = session.fromPartition('listen')
    s.setPermissionRequestHandler((_, what, allow) => allow(what === 'media' || what === 'display-capture'))
    s.setDisplayMediaRequestHandler((_, give) => {
      desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }).then(([screen]) => give(screen ? { video: screen, audio: 'loopback' } : {}), () => give({}))
    })
    return new BrowserWindow({ show: false, width: 200, height: 100, skipTaskbar: true, webPreferences: { partition: 'listen', preload: path.join(here, 'listen-preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required' } })
  }

  async function start({ title, app } = {}) {
    if (now) return view()
    const made = await (await request('api/app/meetings/here', { method: 'POST', headers: json, body: JSON.stringify({ title }) })).json()
    now = { id: made.id, token: made.token, title: made.title, app: app || null, startedAt: new Date().toISOString(), pieces: 0, sending: Promise.resolve(), heard: { you: false, others: false }, quietMs: 0, othersQuietMs: 0 }
    try {
      now.window = openWindow()
      now.window.webContents.on('render-process-gone', () => { void stop() })
      await now.window.loadFile(path.join(here, 'assets', 'listen.html'))
      // Hearing what the computer plays has to be started by someone: they just pressed the button.
      await now.window.webContents.executeJavaScript('listen()', true)
    } catch (e) {
      const why = /NotAllowed|Permission/i.test(e.message) ? 'Windows won’t let Buddy use the microphone. Allow desktop apps to, in Windows Settings, Privacy & security, Microphone.' : /NotFound|Requested device/i.test(e.message) ? 'Buddy couldn’t find a microphone.' : 'Buddy couldn’t hear this computer’s sound.'
      console.error(`[listen] could not start: ${e.message}`)
      await bot('fail', JSON.stringify({ reason: why }), json).catch(() => {})
      now.window?.destroy()
      now = null
      changed()
      throw new Error(why)
    }
    console.log(`[listen] ${now.id} taking notes from this computer`)
    changed()
    return view()
  }

  let stopped = null
  /** Stop, send what is left, and have the notes written. */
  function stop() {
    if (!now) return Promise.resolve()
    if (now.stopping) return stopped
    now.stopping = true
    changed()
    stopped = (async () => {
      const w = now.window
      try { if (w && !w.isDestroyed()) await Promise.race([w.webContents.executeJavaScript('finish()'), new Promise(r => setTimeout(r, 8000))]) } catch (e) { console.warn(`[listen] ${e.message}`) }
      if (w && !w.isDestroyed()) w.destroy()         // the microphone is let go of now, whatever happens next
      await now.sending
      await bot('stop').catch(e => console.error(`[listen] could not finish: ${e.message}`))
      console.log(`[listen] ${now.id} stopped`)
      now = null
      changed()
    })()
    return stopped
  }

  const view = () => now && { id: now.id, title: now.title, startedAt: now.startedAt, heard: now.heard, stopping: Boolean(now.stopping) }
  return { start, stop, now: view }
}
