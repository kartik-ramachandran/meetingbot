// Hearing the meeting from inside the page, for Windows (the desktop app).
//
// In the Linux container the meeting plays into a PulseAudio sink that ffmpeg
// records. Windows has neither, and the desktop app must not play the meeting
// out of the speakers of someone who is probably in it too. So the browser
// stays muted, and this taps the call's incoming audio where it arrives: every
// remote audio track on the page's peer connections is mixed in a Web Audio
// graph and handed to Node as 16-bit PCM, 24 kHz mono, about ten times a second.
//
// From there it feeds the same three consumers as on Linux: the recording
// (WAV segments, PageRecorder below), the live listener, and the realtime link
// (through open(), which gives each its own sample rate).

import { EventEmitter } from 'node:events'
import { writeFile, mkdir, rm } from 'node:fs/promises'
import path from 'node:path'

export const TAP_RATE = 24000
const SEGMENT_SECONDS = Number(process.env.SEGMENT_SECONDS || 25)

/**
 * Runs in the page (and its frames) before the meeting client does. A Proxy
 * around RTCPeerConnection, like WATCH_CONNECTIONS, so subclassing and
 * instanceof keep working; it only listens for incoming tracks.
 */
export const PAGE_TAP = `(() => {
  const Native = window.RTCPeerConnection
  if (!Native || window.__botTapInstalled) return
  window.__botTapInstalled = true
  const RATE = ${TAP_RATE}
  let ctx = null, mixer = null, carry = 0, prev = 0
  const keep = []                       // elements holding remote streams alive

  function graph() {
    if (ctx) return
    // The page's own rate: a MediaStream source cannot always join a context
    // at another rate, so the resampling to 24 kHz happens below.
    ctx = new AudioContext()
    mixer = ctx.createGain()
    const tap = ctx.createScriptProcessor(2048, 1, 1)
    const step = ctx.sampleRate / RATE
    tap.onaudioprocess = ev => {
      const input = ev.inputBuffer.getChannelData(0)
      const n = Math.floor((input.length - carry) / step)
      if (n <= 0 || typeof window.__botPcm !== 'function') return
      const out = new Int16Array(n)
      for (let i = 0; i < n; i++) {
        const x = carry + i * step, j = Math.floor(x), f = x - j
        // Just before this block's first sample is the last one of the block before.
        const at = k => (k < 0 ? prev : input[Math.min(k, input.length - 1)])
        const s = at(j) * (1 - f) + at(j + 1) * f
        out[i] = Math.max(-32768, Math.min(32767, Math.round(s * 32767)))
      }
      carry = carry + n * step - input.length
      prev = input[input.length - 1]
      let bin = ''
      const bytes = new Uint8Array(out.buffer)
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000))
      window.__botPcm(btoa(bin))
    }
    mixer.connect(tap)
    // A processor only runs while connected to the output; the browser itself
    // is muted, so nothing is heard.
    tap.connect(ctx.destination)
    ctx.resume().catch(() => {})
  }

  function listen(track) {
    if (!track || track.kind !== 'audio') return
    graph()
    const stream = new MediaStream([track])
    // Chromium hands Web Audio silence from a remote track unless something
    // is also playing it; a muted element is enough.
    const el = new Audio()
    el.muted = true
    el.srcObject = stream
    el.play().catch(() => {})
    keep.push(el)
    const source = ctx.createMediaStreamSource(stream)
    source.connect(mixer)
    track.addEventListener('ended', () => {
      try { source.disconnect() } catch (e) {}
      el.srcObject = null
      keep.splice(keep.indexOf(el), 1)
    })
    console.log('[bot-media] listening to an incoming audio track')
  }

  window.RTCPeerConnection = new Proxy(Native, {
    construct(target, args, newTarget) {
      const pc = Reflect.construct(target, args, newTarget)
      pc.addEventListener('track', ev => listen(ev.track))
      return pc
    },
  })
})()`

/** The meeting's audio from the page, as PCM, for whoever opens it. */
export class PageAudio extends EventEmitter {
  lastLoudAt = 0

  async attach(context) {
    // Every 30 seconds, say in the log how loud the meeting was, so a silent
    // recording shows whether nobody spoke or the bot heard nothing at all.
    let peak = 0, chunks = 0
    setInterval(() => {
      if (chunks) console.log(`[audio] heard the meeting: loudest ${Math.round(100 * peak / 32768)}% over the last 30 s`)
      else console.log('[audio] no meeting audio yet')
      peak = 0; chunks = 0
    }, 30_000).unref()
    // Called from every frame that has the call; one call is live at a time.
    await context.exposeBinding('__botPcm', (_source, b64) => {
      const buf = Buffer.from(b64, 'base64')
      chunks++
      let loudest = 0
      for (let i = 0; i < buf.length; i += 8) loudest = Math.max(loudest, Math.abs(buf.readInt16LE(i)))
      peak = Math.max(peak, loudest)
      // Someone talking (above about 2%), for telling an emptied meeting from a quiet one.
      if (loudest > 650) this.lastLoudAt = Date.now()
      this.emit('pcm', buf)
    })
    await context.addInitScript(PAGE_TAP)
  }

  /**
   * The audio at `rate` Hz (16-bit mono), as { stream, stop }: stream emits
   * 'data' with Buffers, like ffmpeg's stdout does on Linux. With `level`, a
   * slow automatic gain lifts quiet meeting audio for voice detection.
   */
  open(rate, { level = false } = {}) {
    const stream = new EventEmitter()
    const step = TAP_RATE / rate
    let carry = 0, last = 0, gain = 1
    const onPcm = buf => {
      const n = buf.length / 2
      const count = Math.floor((n - carry) / step)
      if (count <= 0) return
      const out = Buffer.alloc(count * 2)
      let sum = 0
      for (let i = 0; i < count; i++) {
        const x = carry + i * step, j = Math.floor(x), f = x - j
        const at = k => (k < 0 ? last : buf.readInt16LE(Math.min(k, n - 1) * 2))
        const a = at(j), b = at(j + 1)
        let s = a * (1 - f) + b * f
        if (level) s *= gain
        sum += s * s
        out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(s))), i * 2)
      }
      last = buf.readInt16LE((n - 1) * 2)
      carry = carry + count * step - n
      if (level) {
        // Aim speech at about -20 dBFS; move slowly, never above 30x.
        const rms = Math.sqrt(sum / count) / gain
        if (rms > 60) gain += ((Math.min(30, 3300 / rms)) - gain) * 0.05
      }
      stream.emit('data', out)
    }
    this.on('pcm', onPcm)
    return { stream, stop: () => this.off('pcm', onPcm) }
  }
}

function wav(pcm, rate) {
  const h = Buffer.alloc(44)
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8)
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22)
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34)
  h.write('data', 36); h.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([h, pcm])
}

/**
 * Level a segment for transcription, as ffmpeg's loudnorm does on Linux:
 * meeting audio arrives as quiet as the quietest microphone, and speech
 * recognition fails on quiet audio. Gain is set from the speech, not the
 * loudest click, and peaks are softly limited rather than clipped.
 */
function level(pcm) {
  const n = pcm.length / 2
  const FRAME = 320                       // 20 ms at 16 kHz
  const frames = []
  for (let f = 0; f + FRAME <= n; f += FRAME) {
    let sum = 0
    for (let i = f; i < f + FRAME; i++) { const s = pcm.readInt16LE(i * 2); sum += s * s }
    frames.push(Math.sqrt(sum / FRAME))
  }
  const voiced = frames.filter(r => r > 80).sort((a, b) => a - b)
  if (!voiced.length) return pcm
  const typical = voiced[Math.floor(voiced.length * 0.7)]
  const gain = Math.min(30, 3300 / typical)
  if (gain <= 1.05) return pcm
  const out = Buffer.alloc(pcm.length)
  for (let i = 0; i < n; i++) {
    const s = (pcm.readInt16LE(i * 2) * gain) / 32768
    out.writeInt16LE(Math.round(Math.tanh(s) * 32000), i * 2)
  }
  return out
}

const SEG_RATE = 16000

/**
 * The recording, on Windows: WAV segments every SEGMENT_SECONDS, levelled,
 * handed to onSegment(file, timing) the same way AudioRecorder hands over
 * ffmpeg's WebM segments.
 */
export class PageRecorder {
  constructor(dir, audio, onSegment) {
    Object.assign(this, { dir, audio, onSegment })
    this.chunks = []
    this.count = 0
    this.queue = Promise.resolve()
  }

  async start() {
    await mkdir(this.dir, { recursive: true })
    this.origin = performance.now()
    this.recordingStartedAt = new Date().toISOString()
    this.segmentStart = 0
    this.tap = this.audio.open(SEG_RATE)
    this.tap.stream.on('data', b => this.chunks.push(b))
    this.timer = setInterval(() => this.cut(), SEGMENT_SECONDS * 1000)
    console.log(`[audio] recording the meeting from the page in ${SEGMENT_SECONDS}s segments`)
  }

  cut() {
    const pcm = Buffer.concat(this.chunks.splice(0))
    const startMs = this.segmentStart
    const endMs = Math.round(performance.now() - this.origin)
    this.segmentStart = endMs
    // Under a second of audio is silence or a tail, as on Linux.
    if (pcm.length < SEG_RATE * 2) return this.queue
    const file = path.join(this.dir, `seg-${String(this.count++).padStart(5, '0')}.wav`)
    this.queue = this.queue.then(async () => {
      await writeFile(file, wav(level(pcm), SEG_RATE))
      try { await this.onSegment(file, { startMs, endMs, recordingStartedAt: this.recordingStartedAt }) }
      finally { await rm(file, { force: true }).catch(() => {}) }
    }).catch(e => console.error('[audio] segment failed:', e.message))
    return this.queue
  }

  async stop() {
    clearInterval(this.timer)
    this.tap?.stop()
    await this.cut()
    console.log('[audio] stopped')
  }
}
