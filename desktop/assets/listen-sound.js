// Taking notes of a call from this computer: two sounds into one recording,
// and who was talking when. The microphone is you; what the computer plays is
// everyone else. Plain arithmetic, so it can be tested (listen.test.js).

const OUT_RATE = 16000
const LOUD = 0.1                // what speech is brought to
const rmsOf = x => { let sum = 0; for (let i = 0; i < x.length; i++) sum += x[i] * x[i]; return Math.sqrt(sum / (x.length || 1)) }

/** One side: how loud it is, whether someone is talking, and how much to lift it. */
class Side {
  floor = 0
  gain = 1
  until = 0                     // talking, or only just stopped
  hear(x, atMs) {
    const rms = rmsOf(x)
    // The hum of the room: drops at once, rises slowly.
    this.floor = rms < this.floor ? rms : this.floor + (rms - this.floor) * 0.0005
    const talking = rms > Math.max(0.004, this.floor * 3)
    if (talking) {
      this.until = atMs + 400
      this.gain += (Math.min(15, LOUD / rms) - this.gain) * 0.08
    }
    return { rms, talking }
  }
  // Between words the other side's hiss is turned down, not off.
  level(atMs) { return atMs < this.until ? this.gain : Math.min(this.gain, 1) * 0.25 }
}

class CallSound {
  constructor(rate) {
    this.rate = rate
    this.you = new Side()
    this.others = new Side()
    this.startMs = 0
    this.samples = 0            // since the start
    this.heard = { you: false, others: false }
    this.lastLoudMs = 0
    this.lastOthersMs = 0
    this.clear()
  }

  clear() { this.parts = []; this.timeline = []; this.pending = null }
  get nowMs() { return Math.round((this.samples / this.rate) * 1000) }

  /** A moment of both. */
  add(mic, call) {
    const at = this.nowMs
    const you = this.you.hear(mic, at), others = this.others.hear(call, at)
    // The others, out of a loudspeaker and back in through the microphone, are not you.
    const yours = you.talking && !(others.talking && you.rms < others.rms * 0.35)
    const a = this.you.level(at), b = this.others.level(at)
    const out = new Float32Array(mic.length)
    for (let i = 0; i < out.length; i++) out[i] = Math.tanh(mic[i] * a + call[i] * b)
    this.parts.push(out)
    this.samples += out.length
    if (yours) this.heard.you = true
    if (others.talking) { this.heard.others = true; this.lastOthersMs = at }
    if (yours || others.talking) this.lastLoudMs = at
    this.note(at, yours, others.talking)
  }

  /** Who is talking, four times a second. */
  note(at, you, others) {
    const p = this.pending ||= { atMs: at, you: 0, others: 0, n: 0 }
    p.you += you; p.others += others; p.n++
    if (at - p.atMs < 250) return
    this.timeline.push({ atMs: p.atMs, available: true, speakers: [...(p.you / p.n >= 0.4 ? ['You'] : []), ...(p.others / p.n >= 0.4 ? ['Others'] : [])] })
    this.pending = null
  }

  /** What has been heard since last time, as a WAV file, or null if too little to be anything. */
  take() {
    const startMs = this.startMs, endMs = this.nowMs, parts = this.parts, timeline = this.timeline
    this.clear()
    this.startMs = endMs
    const length = parts.reduce((n, p) => n + p.length, 0)
    if (length < this.rate) return null
    const all = new Float32Array(length)
    let at = 0
    for (const p of parts) { all.set(p, at); at += p.length }
    return { wav: wavOf(resample(all, this.rate)), startMs, endMs, timeline }
  }
}

/** Down to 16 kHz, averaging what falls in each new sample. */
function resample(x, rate) {
  if (rate === OUT_RATE) return x
  const step = rate / OUT_RATE, out = new Float32Array(Math.floor(x.length / step))
  for (let i = 0; i < out.length; i++) {
    const from = Math.floor(i * step), to = Math.max(from + 1, Math.floor((i + 1) * step))
    let sum = 0
    for (let j = from; j < to; j++) sum += x[j]
    out[i] = sum / (to - from)
  }
  return out
}

function wavOf(x) {
  const bytes = new Uint8Array(44 + x.length * 2), view = new DataView(bytes.buffer)
  const text = (at, s) => { for (let i = 0; i < s.length; i++) bytes[at + i] = s.charCodeAt(i) }
  text(0, 'RIFF'); view.setUint32(4, 36 + x.length * 2, true); text(8, 'WAVEfmt ')
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
  view.setUint32(24, OUT_RATE, true); view.setUint32(28, OUT_RATE * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true)
  text(36, 'data'); view.setUint32(40, x.length * 2, true)
  for (let i = 0; i < x.length; i++) view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, x[i])) * 32000, true)
  return bytes
}

globalThis.CallSound = CallSound
