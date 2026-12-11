// Realtime's words in another voice: the one picked in Settings.
//
// The realtime model answers in text, as it thinks of it, and each sentence is
// spoken as soon as it is whole. The next is being made while one is played,
// so a long answer starts as quickly as a short one.

/** The sound in a WAV file as 16-bit mono at 24 kHz, which is what the bot plays. */
export function pcm24(wav) {
  let at = 12, rate = 24000, channels = 1
  while (at + 8 <= wav.length) {
    const name = wav.toString('latin1', at, at + 4), size = wav.readUInt32LE(at + 4)
    if (name === 'fmt ') { channels = wav.readUInt16LE(at + 10); rate = wav.readUInt32LE(at + 12) }
    if (name === 'data') break
    at += 8 + size + (size % 2)
  }
  if (at + 8 > wav.length) throw new Error('not a WAV file')
  // Some services stream one without knowing how long it will be.
  const pcm = wav.subarray(at + 8, Math.min(wav.length, at + 8 + wav.readUInt32LE(at + 4)))
  const frames = Math.floor(pcm.length / 2 / channels)
  if (rate === 24000 && channels === 1) return pcm.subarray(0, frames * 2)
  const sample = i => { let sum = 0; for (let c = 0; c < channels; c++) sum += pcm.readInt16LE((Math.min(i, frames - 1) * channels + c) * 2); return sum / channels }
  const step = rate / 24000, out = Buffer.alloc(Math.floor(frames / step) * 2)
  for (let i = 0; i < out.length / 2; i++) {
    const x = i * step, j = Math.floor(x), f = x - j
    out.writeInt16LE(Math.round(sample(j) * (1 - f) + sample(j + 1) * f), i * 2)
  }
  return out
}

export class Mouth {
  /**
   * @param {object} o
   * @param {(sentence: string) => Promise<Buffer>} o.speak  make the sound of it, as a WAV
   * @param {(pcm: Buffer) => void} o.play                   play it
   */
  constructor({ speak, play }) {
    Object.assign(this, { speak, play })
    this.turn = 0                // goes up each time it is told to stop
    this.words = ''
    this.line = Promise.resolve()
  }

  /** More of the answer. */
  hear(text) {
    this.words += text
    for (let m; (m = /^([\s\S]*?[.!?…]+["'”’)\]]*)\s+/.exec(this.words));) {
      this.words = this.words.slice(m[0].length)
      this.say(m[1])
    }
  }

  /** That is all of it. Resolves once it has all been handed over to play, with how long it lasts (ms). */
  async end() {
    const rest = this.words
    this.words = ''
    this.say(rest)
    const turn = this.turn
    await this.line
    const ms = turn === this.turn ? this.ms || 0 : 0
    this.ms = 0
    return ms
  }

  say(sentence) {
    // It is read out, so what would be shown is left out.
    const text = sentence.replace(/[*_`#>]+/g, '').replace(/\s+/g, ' ').trim()
    if (!/[\p{L}\p{N}]/u.test(text)) return
    const turn = this.turn
    const sound = this.speak(text).then(pcm24)
    sound.catch(() => {})
    this.line = this.line.then(async () => {
      const pcm = await sound
      if (turn !== this.turn) return
      this.ms = (this.ms || 0) + pcm.length / 48
      this.play(pcm)
    }).catch(e => console.error(`[rt]    could not say "${text.slice(0, 40)}": ${e.message}`))
  }

  /** Someone is talking: say no more. */
  hush() {
    this.turn++
    this.words = ''
    this.ms = 0
  }
}
