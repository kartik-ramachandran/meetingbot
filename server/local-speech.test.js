import test from 'node:test'
import assert from 'node:assert/strict'
import { toWav, kokoroVoices, bundledWhisper, bundledKokoro } from './local-speech.js'

test('Kokoro’s samples become a 16-bit mono WAV, clipped to range', () => {
  const wav = toWav(Float32Array.from([0, 0.5, -1, 2]), 24000)
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF')
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE')
  assert.equal(wav.readUInt16LE(22), 1)          // mono
  assert.equal(wav.readUInt32LE(24), 24000)      // sample rate
  assert.equal(wav.readUInt16LE(34), 16)         // bits
  assert.equal(wav.readUInt32LE(40), 8)          // four samples, two bytes each
  assert.deepEqual([0, 1, 2, 3].map(i => wav.readInt16LE(44 + i * 2)), [0, 16384, -32767, 32767])
})

test('the English voices keep their places in Kokoro v1.0’s voice table', () => {
  const voices = kokoroVoices()
  assert.equal(voices.length, 28)
  assert.equal(voices.indexOf('af_heart'), 3)
  assert.equal(voices.indexOf('am_adam'), 11)
  assert.equal(voices.indexOf('bf_emma'), 21)
  assert.equal(voices.indexOf('bm_lewis'), 27)
  assert.ok(voices.every(v => /^[ab][fm]_[a-z]+$/.test(v)))
})

test('without the desktop app’s speech folder, nothing claims to be built in', () => {
  if (process.env.SPEECH_DIR) return
  assert.equal(bundledWhisper, false)
  assert.equal(bundledKokoro, false)
})
