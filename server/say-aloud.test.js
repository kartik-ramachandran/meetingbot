import test from 'node:test'
import assert from 'node:assert/strict'
import { Mouth, pcm24 } from './say-aloud.js'

function wav(samples, rate = 24000, channels = 1) {
  const b = Buffer.alloc(44 + samples.length * 2)
  b.write('RIFF', 0); b.writeUInt32LE(36 + samples.length * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(channels, 22)
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2 * channels, 28); b.writeUInt16LE(2 * channels, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(samples.length * 2, 40)
  samples.forEach((s, i) => b.writeInt16LE(s, 44 + i * 2))
  return b
}
const wait = ms => new Promise(r => setTimeout(r, ms))

test('any voice comes out at the rate the bot plays', () => {
  assert.equal(pcm24(wav([1, 2, 3])).length, 6)
  assert.equal(pcm24(wav(Array(22050).fill(500), 22050)).length, 48000, 'a second is a second')
  const stereo = pcm24(wav([100, 300, 100, 300], 24000, 2)); assert.equal(stereo.length, 4); assert.equal(stereo.readInt16LE(0), 200)
  const endless = wav([1, 2, 3]); endless.writeUInt32LE(0xffffffff, 40); assert.equal(pcm24(endless).length, 6)
  assert.throws(() => pcm24(Buffer.from('not a sound at all')))
})

test('each sentence is said as soon as it is whole, and in order', async () => {
  const made = [], played = []
  const mouth = new Mouth({ speak: async t => { made.push(t); await wait(t.startsWith('One') ? 30 : 1); return wav(Array(24).fill(t.length)) }, play: p => played.push(p.readInt16LE(0)) })
  mouth.hear('One thing cost $3.2'); assert.deepEqual(made, [])
  mouth.hear('5 in all. Two'); assert.deepEqual(made, ['One thing cost $3.25 in all.'])
  mouth.hear(' **things**')
  const ms = await mouth.end()
  assert.deepEqual(made, ['One thing cost $3.25 in all.', 'Two things'])
  assert.deepEqual(played, [made[0].length, made[1].length], 'in order, though the first took longer'); assert.equal(ms, 2)
})

test('it stops when someone talks, and starts again after', async () => {
  const played = []
  const mouth = new Mouth({ speak: async t => { await wait(10); return wav([t.length]) }, play: p => played.push(p.readInt16LE(0)) })
  mouth.hear('Never mind this. Nor this'); mouth.hush()
  assert.equal(await mouth.end(), 0); assert.deepEqual(played, [])
  mouth.hear('Hi.'); await mouth.end(); assert.deepEqual(played, [3])
})

test('one sentence failing does not stop the next', async () => {
  const played = []
  const mouth = new Mouth({ speak: async t => { if (t === 'Bad.') throw new Error('no voice'); return wav([7]) }, play: p => played.push(p.length) })
  mouth.hear('Bad. Good. '); await mouth.end(); assert.deepEqual(played, [2])
})
