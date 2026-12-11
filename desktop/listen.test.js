import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

vm.runInThisContext(readFileSync(new URL('./assets/listen-sound.js', import.meta.url), 'utf8'))
const { CallSound } = globalThis
const RATE = 48000, BLOCK = 4096
const voice = (loud, n = BLOCK) => Float32Array.from({ length: n }, (_, i) => Math.sin(i / 20) * loud)
const play = (sound, seconds, you, others) => { for (let i = 0; i < (seconds * RATE) / BLOCK; i++) sound.add(voice(you), voice(others)) }
const said = part => [...new Set(part.timeline.map(t => t.speakers.join('+')))]

test('your side and theirs are told apart', () => {
  const s = new CallSound(RATE)
  play(s, 2, 0.0005, 0); s.take()
  play(s, 5, 0.1, 0); assert.deepEqual(said(s.take()).filter(Boolean), ['You'])
  play(s, 1, 0.0005, 0); s.take()
  play(s, 5, 0.0005, 0.1); assert.deepEqual(said(s.take()).filter(Boolean), ['Others'])
  play(s, 1, 0.0005, 0); s.take()
  play(s, 5, 0.1, 0.1); assert.ok(said(s.take()).includes('You+Others'), 'both at once')
  assert.deepEqual(s.heard, { you: true, others: true })
})

test('their voice back through your microphone is not you', () => {
  const s = new CallSound(RATE)
  play(s, 5, 0.02, 0.15); assert.deepEqual(said(s.take()).filter(Boolean), ['Others'])
})

test('a piece is a whole WAV at 16 kHz, and the next starts where it ended', () => {
  const s = new CallSound(RATE)
  play(s, 25, 0.02, 0); const one = s.take()
  assert.equal(String.fromCharCode(...one.wav.slice(0, 4)), 'RIFF')
  const view = new DataView(one.wav.buffer); assert.equal(view.getUint32(24, true), 16000)
  assert.ok(Math.abs((one.wav.length - 44) / 2 / 16000 - 25) < 0.2); assert.ok(one.timeline.length > 60 && one.timeline.length < 105); assert.equal(one.startMs, 0)
  let peak = 0; for (let i = 44 + 32000; i < one.wav.length; i += 2) peak = Math.max(peak, Math.abs(view.getInt16(i, true)))
  assert.ok(peak > 2500 && peak <= 32000, `a quiet voice is lifted (${peak})`)
  play(s, 2, 0.1, 0); assert.equal(s.take().startMs, one.endMs)
  assert.equal(s.take(), null, 'nothing new')
})

test('silence is noticed', () => {
  const s = new CallSound(RATE)
  play(s, 3, 0.1, 0.1); play(s, 20, 0.0003, 0)
  assert.ok(s.nowMs - s.lastLoudMs > 18_000); assert.ok(s.nowMs - s.lastOthersMs > 18_000)
})
