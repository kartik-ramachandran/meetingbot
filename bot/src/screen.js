// Watching what is shown in the meeting: screen shares, slides, documents.
//
// Every few seconds, look at the biggest video on the page. When its picture
// has changed enough since the last one sent (a new slide, a new page), and
// at least SPACING_MS has passed, take it at full resolution and send it to
// the server, which reads it (what is shown, the key text and numbers) for
// the notes. The server also says when a video is someone's camera rather
// than a shared screen; that video is never sent again. So people's faces are
// looked at once, to tell, and not kept.

const CHECK_MS = 3000
const SPACING_MS = 10_000
const CHANGED = 10          // mean difference (0-255) between 32x18 thumbnails

/**
 * Runs in the page: the biggest live remote video, with a thumbnail to tell
 * whether its picture has changed, or null. Marks it so a later call can take
 * it at full size.
 */
export function biggestVideo(ignore) {
  const skip = new Set(ignore)
  // Only video that arrives over the call: never the bot's own camera.
  const remote = new Set()
  for (const pc of window.__botConnections || []) {
    try { for (const r of pc.getReceivers()) if (r.track?.kind === 'video') remote.add(r.track.id) } catch { /* closed */ }
  }
  let best = null
  for (const v of document.querySelectorAll('video')) {
    v.removeAttribute('data-bot-shot')
    const track = v.srcObject?.getVideoTracks?.()[0]
    if (!track || track.readyState !== 'live' || !v.videoWidth || !v.getClientRects().length) continue
    // The bot's own camera (its avatar) is a canvas capture; never itself.
    if ((remote.size && !remote.has(track.id)) || /canvas|fake|avatar/i.test(track.label) || skip.has(track.id)) continue
    const r = v.getBoundingClientRect()
    const area = r.width * r.height
    if (!best || area > best.area) best = { v, area, track: track.id }
  }
  if (!best || best.area < innerWidth * innerHeight * 0.12) return null
  const c = document.createElement('canvas')
  c.width = 32; c.height = 18
  const g = c.getContext('2d')
  g.drawImage(best.v, 0, 0, 32, 18)
  const d = g.getImageData(0, 0, 32, 18).data
  const thumb = []
  for (let i = 0; i < d.length; i += 4) thumb.push(((d[i] + d[i + 1] + d[i + 2]) / 3) | 0)
  best.v.setAttribute('data-bot-shot', '1')
  const text = document.body?.innerText || ''
  return { track: best.track, width: best.v.videoWidth, height: best.v.videoHeight, thumb,
    presenting: /\b(is presenting|is sharing|stop presenting|presenting now)\b/i.test(text) }
}

/** Runs in the page: the marked video as a JPEG data URL at its own resolution (up to 1920 wide). */
export function shoot() {
  const v = document.querySelector('video[data-bot-shot="1"]')
  if (!v) return null
  const scale = Math.min(1, 1920 / v.videoWidth)
  const c = document.createElement('canvas')
  c.width = Math.round(v.videoWidth * scale); c.height = Math.round(v.videoHeight * scale)
  c.getContext('2d').drawImage(v, 0, 0, c.width, c.height)
  return c.toDataURL('image/jpeg', 0.78)
}

export class ScreenWatcher {
  /** @param {(shot: {jpeg: Buffer, track: string}) => Promise<{keep?: boolean, kind?: string}>} send */
  constructor(page, send) {
    Object.assign(this, { page, send })
    this.ignore = []          // camera tracks: never sent again
    this.last = null
    this.lastAt = 0
    this.timer = null
    this.off = false
    this.sent = 0
  }

  start() {
    const tick = () => this.check().catch(e => console.error('[screen] check failed:', e.message))
      .finally(() => { if (this.timer !== null && !this.off) this.timer = setTimeout(tick, CHECK_MS) })
    this.timer = setTimeout(tick, CHECK_MS)
  }

  async check() {
    if (Date.now() - this.lastAt < SPACING_MS) return
    let seen = null, frame = null
    for (const f of this.page.frames().slice(0, 10)) {
      seen = await f.evaluate(biggestVideo, this.ignore).catch(() => null)
      if (seen) { frame = f; break }
    }
    if (!seen) return
    const sameTrack = this.last?.track === seen.track
    const diff = sameTrack ? seen.thumb.reduce((n, v, i) => n + Math.abs(v - this.last.thumb[i]), 0) / seen.thumb.length : Infinity
    if (diff < CHANGED) return
    const url = await frame.evaluate(shoot).catch(() => null)
    if (!url) return
    this.last = seen
    this.lastAt = Date.now()
    const answer = await this.send({ jpeg: Buffer.from(url.split(',')[1], 'base64'), track: seen.track, presenting: seen.presenting })
    if (answer?.keep === false) {
      console.log('[screen] reading shared screens is switched off in Settings')
      this.stop()
    } else if (answer?.kind === 'camera') {
      this.ignore.push(seen.track)
      this.last = null
      this.lastAt = 0
    } else if (answer?.kind === 'screen') {
      this.sent++
      console.log(`[screen] read what was shown (${seen.width}x${seen.height}${seen.presenting ? ', someone presenting' : ''})`)
    }
  }

  stop() {
    this.off = true
    clearTimeout(this.timer)
    this.timer = null
  }
}
