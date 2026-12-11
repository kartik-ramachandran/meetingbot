// Live conversation, streamed.
//
// The meeting's audio goes to the server continuously, 100 ms at a time, and
// the server's realtime voice model streams its voice straight back. Nothing
// here decides when to talk: the model hears everything and answers when it
// is spoken to. This only moves audio, both ways, as fast as it can.

import { openPcm } from './pcm.js'

const RATE = 24000
const CHUNK = RATE * 2 / 10           // 100 ms of PCM16 mono

export class RealtimeLink {
  /**
   * @param {object} o
   * @param {string} o.url       ws(s)://…/api/meetings/bot/:id/live?token=…
   * @param {string|object} o.monitor  PulseAudio source carrying the meeting, or PageAudio (Windows)
   * @param {(pcm: Buffer) => Promise<void>} o.play   play some of the bot's voice
   * @param {() => Promise<void>} o.hush              stop speaking now
   */
  constructor({ url, monitor, play, hush, onPost, onLeave }) {
    Object.assign(this, { url, monitor, play, hush, onPost, onLeave })
    this.ws = null
    this.ffmpeg = null
    this.closed = false
    this.pending = []
    this.flushing = false
    // Connected in the lobby, before anyone can hear it: the voice (its hello)
    // waits here, and no meeting audio is sent, until release().
    this.held = true
    this.seen = null          // who is there and who is talking, as last sent
  }

  /** Who is in the meeting and who it shows talking: sent whenever that changes. */
  room({ people, talking }) {
    const look = JSON.stringify({ type: 'room', people, talking })
    if (look === this.seen) return
    this.seen = look
    if (this.ws?.readyState === 1) this.ws.send(look)
  }

  /** Let in: play what is waiting (the hello) at once, and start listening. */
  release() {
    this.held = false
    // It asks whether everyone is happy to be recorded: that is heard out.
    this.askingUntil = Date.now() + 11_000
    this.flush()
  }

  start() {
    this.connect()
    // Levelled for the model's voice detection: Teams hands over meeting
    // audio quietly. speechnorm works syllable by syllable, so it adds no
    // lookahead delay the way a loudness normaliser would.
    this.ffmpeg = openPcm(this.monitor, RATE, { filter: 'speechnorm=e=12.5:r=0.0001:l=1', label: 'rt' })
    let buffered = Buffer.alloc(0)
    this.ffmpeg.stream.on('data', chunk => {
      buffered = Buffer.concat([buffered, chunk])
      while (buffered.length >= CHUNK) {
        const piece = buffered.subarray(0, CHUNK)
        buffered = buffered.subarray(CHUNK)
        if (!this.held && this.ws?.readyState === 1) this.ws.send(piece)
      }
    })
  }

  connect() {
    if (this.closed) return
    const ws = new WebSocket(this.url)
    ws.binaryType = 'arraybuffer'
    this.ws = ws
    ws.onopen = () => {
      console.log('[rt] connected to the conversation')
      if (this.seen) ws.send(this.seen)
    }
    ws.onmessage = ev => {
      if (typeof ev.data === 'string') {
        const msg = JSON.parse(ev.data)
        if (msg.type === 'leave') { this.onLeave?.(); return }
        if (msg.type === 'post' && msg.text) { this.onPost?.(msg.text); return }
        if (msg.type === 'interrupt' && !this.held && Date.now() > this.askingUntil) {
          // Someone started talking: drop what is queued and stop at once.
          this.pending = []
          this.hush().catch(() => {})
        }
        return
      }
      this.pending.push(Buffer.from(ev.data))
      this.flush()
    }
    ws.onclose = () => {
      if (this.closed) return
      console.log('[rt] conversation connection closed; reconnecting')
      setTimeout(() => this.connect(), 1000)
    }
    ws.onerror = () => { /* onclose follows and reconnects */ }
  }

  /** Hand queued voice to the page in batches, never overlapping calls. */
  async flush() {
    if (this.flushing || this.held) return
    this.flushing = true
    try {
      while (this.pending.length) {
        const batch = Buffer.concat(this.pending.splice(0))
        await this.play(batch)
      }
    } catch (e) {
      console.error('[rt] could not play:', e.message)
    } finally {
      this.flushing = false
    }
  }

  stop() {
    this.closed = true
    this.ws?.close()
    this.ffmpeg?.stop()
  }
}
