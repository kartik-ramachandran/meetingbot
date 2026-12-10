// Isolated Electron integration test: no real meetings, setup file or providers.
import { app, BrowserWindow } from 'electron'
import { createServer } from 'node:http'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { createCompanion } from '../companion.js'

app.whenReady().then(async () => {
const here = path.dirname(fileURLToPath(import.meta.url))
const record = { id: 'smoke-meeting', platform: 'Teams', status: 'scheduled', joinAt: new Date(Date.now() + 240_000).toISOString(), url: 'https://example.com/meeting' }
const server = createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify(req.url === '/api/app/meetings' ? [record] : record))
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const home = `http://127.0.0.1:${server.address().port}/`
const prefs = {}
let saves = 0, opened
const companion = createCompanion({ home, prefs, savePrefs: () => saves++, changed: () => {}, openMeeting: id => { opened = id } })
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
try {
  const overlay = BrowserWindow.getAllWindows()[0]
  let ignoring = true
  const ignoreMouseEvents = overlay.setIgnoreMouseEvents.bind(overlay)
  overlay.setIgnoreMouseEvents = (ignore, options) => { ignoring = ignore; ignoreMouseEvents(ignore, options) }
  await sleep(3500)
  assert.equal(overlay.isVisible(), true)
  assert.equal(overlay.isAlwaysOnTop(), true)
  assert.equal(await overlay.webContents.executeJavaScript('typeof window.companion.act'), 'function')
  assert.match(await overlay.webContents.executeJavaScript('document.getElementById("title").textContent'), /Meeting in/)
  assert.equal(await overlay.webContents.executeJavaScript('typeof require'), 'undefined')
  await overlay.webContents.executeJavaScript('window.companion.hover(true)')
  await sleep(100)
  assert.equal(ignoring, false)
  await overlay.webContents.executeJavaScript('window.companion.hover(false)')
  await sleep(100)
  assert.equal(ignoring, true)
  const target = path.join(here, '..', 'artifacts')
  await mkdir(target, { recursive: true })
  await writeFile(path.join(target, 'companion-preview.png'), (await overlay.webContents.capturePage()).toPNG())
  await overlay.webContents.executeJavaScript('document.getElementById("snooze").click()')
  await sleep(1400)
  assert.equal(overlay.isVisible(), false)
  assert.equal(Object.keys(prefs.companion.snoozed).length, 1)
  assert.ok(saves > 0)
  const page = new BrowserWindow({ show: false, webPreferences: { preload: path.join(here, '..', 'app-preload.cjs'), sandbox: true, contextIsolation: true } })
  await page.loadURL(home)
  const at = new Date(Date.now() + 60_000).toISOString()
  await page.webContents.executeJavaScript(`window.desktopCompanion.remind(${JSON.stringify({ id: record.id, at, text: 'Send recap' })})`)
  assert.equal(prefs.companion.notes[0].text, 'Send recap')
  const rejected = await page.webContents.executeJavaScript(`window.desktopCompanion.remind(${JSON.stringify({ id: record.id, at: 'invalid' })}).then(() => false, () => true)`)
  assert.equal(rejected, true)
  await page.loadURL('about:blank')
  const unauthorized = await page.webContents.executeJavaScript(`window.desktopCompanion.remind(${JSON.stringify({ id: record.id, at })}).then(() => false, () => true)`)
  assert.equal(unauthorized, true)
  companion.menu().submenu.find(i => i.label === 'Meet your robot').click()
  await sleep(2000)
  await overlay.webContents.executeJavaScript('window.companion.act("dismiss")')
  await sleep(100)
  assert.equal(overlay.isVisible(), false)
  assert.equal(opened, undefined)
  page.destroy()
  console.log('PASS: overlay, click-through IPC, isolated preload, renderer, snooze, note scheduling, invalid time, untrusted-page rejection, preview and dismissal')
  companion.stop()
  server.close()
  app.exit(0)
} catch (error) { console.error(error); companion.stop(); server.close(); app.exit(1) }
}).catch(error => { console.error(error); app.exit(1) })
