// Listening live, for conversation.
//
// The recording is cut into fixed segments for the transcript, which is fine
// for notes and far too slow for talking: a question waits for its segment to
// fill before anyone hears it. This listens to the same audio continuously,
// notices when someone starts talking and when they stop, and hands over each
// utterance the moment the speaker pauses.
//
// Voice activity is decided by loudness against a running noise floor, so a
// quiet speaker in a quiet room still counts and room hum does not.

import { openPcm } from './pcm.js'
import { createListeningActivity } from './listening-activity.js'

const RATE = 16000
const FRAME = RATE / 50                 // 20 ms
const START_FRAMES = 4                  // 80 ms of speech starts an utterance
const END_SILENCE_MS = 700              // this long quiet ends it
const PRE_ROLL_MS = 300                 // keep the start of the first word
const MIN_MS = 400                      // shorter is a cough or a click
const SPEAKING_FRAMES = 20              // 400 ms of it is someone talking
const MAX_MS = 15000                    // hand over long speech in pieces

/**
 * Raise an utterance to a steady level before it is transcribed. Teams hands
 * over meeting audio quietly, and quiet audio comes back empty or as nonsense
 * ("Big looking."). The recording path levels its segments with ffmpeg; this
 * does the same for live speech: scale so the loudest moment sits near full
 * scale, never boosting more than 30x so a near-silent click stays quiet.
 */
function normalise(pcm) {
  let peak = 1
  for (let i = 0; i < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)))
  const gain = Math.min(30, (0.8 * 32767) / peak)
  if (gain <= 1.05) return pcm
  const out = Buffer.alloc(pcm.length)
  for (let i = 0; i < pcm.length; i += 2) {
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(pcm.readInt16LE(i) * gain))), i)
  }
  return out
}

function wav(pcm) {
  const h = Buffer.alloc(44)
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8)
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22)
  h.writeUInt32LE(RATE, 24); h.writeUInt32LE(RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34)
  h.write('data', 36); h.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([h, pcm])
}

function rms(frame) {
  let sum = 0
  for (let i = 0; i < frame.length; i += 2) { const s = frame.readInt16LE(i); sum += s * s }
  return Math.sqrt(sum / (frame.length / 2))
}

export class LiveListener {
  /**
   * @param {string|object} monitor  a PulseAudio monitor, or PageAudio (Windows)
   * @param {(wav: Buffer, ms: number) => void} onUtterance
   */
  constructor(monitor, onUtterance, onActivity = () => {}, onSpeaking = () => {}) {
    this.monitor = monitor
    this.onUtterance = onUtterance
    this.onActivity = onActivity
    // Once someone has been talking for a moment: long enough not to be a cough.
    this.onSpeaking = onSpeaking
    this.proc = null
  }

  start() {
    this.proc = openPcm(this.monitor, RATE, { label: 'live' })
    const activity = createListeningActivity(this.onActivity)

    const frameBytes = FRAME * 2
    const preRoll = []                  // recent quiet frames, for the lead-in
    const preRollFrames = PRE_ROLL_MS / 20
    let pending = Buffer.alloc(0)
    let noise = 200                     // running noise floor (RMS)
    let speech = null                   // frames of the utterance in progress
    let loudRun = 0, quietMs = 0, loudInSpeech = 0

    this.proc.stream.on('data', chunk => {
      pending = Buffer.concat([pending, chunk])
      while (pending.length >= frameBytes) {
        const frame = pending.subarray(0, frameBytes)
        pending = pending.subarray(frameBytes)
        const level = rms(frame)
        activity(level)
        // Speech is well above the floor; the floor itself adapts slowly and
        // only while nobody is talking.
        const loud = level > Math.max(noise * 3, 120)
        if (!speech && !loud) noise = noise * 0.995 + level * 0.005

        if (!speech) {
          preRoll.push(Buffer.from(frame))
          if (preRoll.length > preRollFrames) preRoll.shift()
          loudRun = loud ? loudRun + 1 : 0
          if (loudRun >= START_FRAMES) { speech = [...preRoll]; preRoll.length = 0; quietMs = 0; loudInSpeech = 0 }
          continue
        }

        speech.push(Buffer.from(frame))
        quietMs = loud ? 0 : quietMs + 20
        if (loud && ++loudInSpeech === SPEAKING_FRAMES) this.onSpeaking()
        const ms = speech.length * 20
        if (quietMs >= END_SILENCE_MS || ms >= MAX_MS) {
          const spoken = ms - quietMs
          if (spoken >= MIN_MS) this.onUtterance(wav(normalise(Buffer.concat(speech))), spoken)
          speech = null
          loudRun = 0
        }
      }
    })
  }

  stop() {
    this.proc?.stop()
  }
}
