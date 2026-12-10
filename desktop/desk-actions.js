// What Buddy can do on the computer when asked out loud: screenshots, screen
// recordings, reading the meeting link you copied, and calling the app.
//
// Everything happens on the screen you are working on (where the mouse is).
// The robot's own window is hidden from screen capture, so it never appears in
// a screenshot or a recording.

import { app, clipboard, desktopCapturer, screen, session, shell } from 'electron'
import { mkdirSync, createWriteStream } from 'node:fs'
import path from 'node:path'

/** POST to the app as the signed-in person (Node's fetch: see companion.js on why). */
export async function appPost(home, resource, body, timeout = 60_000) {
  const cookies = await session.defaultSession.cookies.get({ url: home })
  const response = await fetch(`${home}${resource}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookies.length ? { Cookie: cookies.map(c => `${c.name}=${c.value}`).join('; ') } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  })
  const text = await response.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* not JSON */ }
  if (!response.ok) throw new Error(json?.error || `the app answered ${response.status}`)
  return json
}

/** A Teams, Meet or Zoom link on the clipboard, or null. Nothing else on the clipboard is read out. */
export function meetingLinkFromClipboard() {
  const text = clipboard.readText() || ''
  const link = /https:\/\/[^\s"'<>]*(teams\.microsoft\.com|teams\.live\.com|meet\.google\.com|zoom\.us|zoom\.com)[^\s"'<>]*/i.exec(text)
  return link ? link[0] : null
}

const stamp = () => new Date().toLocaleString('sv-SE').replace(/:/g, '.')

function workingDisplay() {
  return screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
}

async function screenSource(display, withPicture) {
  const size = withPicture
    ? { width: Math.round(display.size.width * display.scaleFactor), height: Math.round(display.size.height * display.scaleFactor) }
    : { width: 1, height: 1 }
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size })
  return sources.find(s => s.display_id === String(display.id)) || sources[0] || null
}

/** The screen you are working on, as an image (Electron NativeImage). */
export async function captureScreen() {
  const source = await screenSource(workingDisplay(), true)
  if (!source || source.thumbnail.isEmpty()) throw new Error('Windows did not let me see the screen')
  return source.thumbnail
}

/** Screenshot: saved to Pictures\Buddy and copied to the clipboard. Returns the file. */
export async function takeScreenshot() {
  const image = await captureScreen()
  const dir = path.join(app.getPath('pictures'), 'Buddy')
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `Screenshot ${stamp()}.png`)
  const { writeFile } = await import('node:fs/promises')
  await writeFile(file, image.toPNG())
  clipboard.writeImage(image)
  return file
}

/** The screen to record, for the robot's window to capture. */
export async function recordingSource() {
  const source = await screenSource(workingDisplay(), false)
  if (!source) throw new Error('Windows did not let me see the screen')
  return source.id
}

/** Where a screen recording is written as it comes in: Videos\Buddy. */
export function recordingFile() {
  const dir = path.join(app.getPath('videos'), 'Buddy')
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `Screen recording ${stamp()}.webm`)
  return { file, stream: createWriteStream(file) }
}

export function showFile(file) {
  shell.showItemInFolder(file)
}
