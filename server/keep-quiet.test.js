import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

// "Buddy, give us five minutes": it stops talking and stops taking notes, with
// no timer, until someone says its name to it or Carry on is pressed.
const dir = mkdtempSync(path.join(tmpdir(), 'quiet-'))
Object.assign(process.env, { OUT_DIR: dir, BOT_LAUNCHER: 'process', SETTINGS_FILE: path.join(dir, 's.json') })
const asked = []
let answer = '{"reply":null,"requests":[]}'
mock.module('./summarise.js', { namedExports: {
  ask: async (system, prompt) => { asked.push({ system, prompt }); return { provider: 'test', text: answer } },
  summarise: async () => null, warmCli: async () => {},
} })
// Whisper, as it would hear a 10-second piece: a phrase every 2 seconds.
let phrases = []
mock.module('./transcribe.js', { namedExports: {
  transcribeSegment: async () => ({ text: phrases.map(p => p.text).join(' '), phrases }),
} })
const { converse } = await import('./requests.js')
const { pauseNotes, resumeNotes, isPaused, notesPaused, pausedSpans, queueTranscription, silence } = await import('./pipeline.js')
const store = await import('./store.js')
await store.init?.()
test.after(() => rmSync(dir, { recursive: true, force: true }))

test('asked for a few minutes, it says so and goes quiet', async () => {
  answer = '{"reply":"Sure, I\'ll pause the notes till you call me.","quiet":true,"requests":[]}'
  const r = await converse({ botName: 'Buddy', text: 'Buddy, give us five minutes' })
  assert.equal(r.quiet, true)
  assert.match(asked.at(-1).system, /Never say you will\s+come back/)
  assert.doesNotMatch(asked.at(-1).system, /asked you to keep quiet a while ago/)
})

test('while quiet, it is told to answer only when clearly spoken to', async () => {
  answer = '{"reply":null,"quiet":false,"requests":[]}'
  const r = await converse({ botName: 'Buddy', text: 'is Buddy still listening, it has been five minutes', quiet: true })
  assert.equal(r.reply, null)
  assert.equal(r.quiet, false)
  assert.match(asked.at(-1).system, /asked you to keep quiet a while ago/)
})

test('an answer without "quiet" is not taken as quiet', async () => {
  answer = '{"reply":"The launch is on the 18th.","requests":[]}'
  assert.equal((await converse({ botName: 'Buddy', text: 'Buddy, when is the launch?' })).quiet, false)
})

test('paused, nothing is kept until it carries on, and the notes say there was a gap', async () => {
  const rec = await store.create({ url: 'https://teams.microsoft.com/x', platform: 'microsoft', botName: 'Buddy' })
  await store.update(rec.id, { status: 'recording', recordingSince: new Date().toISOString() })
  assert.equal(notesPaused(rec.id), false)

  await pauseNotes(rec.id)
  assert.equal(isPaused(rec.id), true)
  assert.equal(notesPaused(rec.id, Date.now() + 60 * 60_000), true, 'no timer ends it')

  assert.equal(await resumeNotes(rec.id), true)
  assert.equal(isPaused(rec.id), false)
  // The next piece of the recording began while it was paused.
  assert.equal(notesPaused(rec.id), true)
  assert.equal(notesPaused(rec.id, Date.now() + 31_000), false)

  const after = await store.get(rec.id)
  assert.equal(after.pauses.length, 1)
  assert.match(readFileSync(path.join(store.meetingDir(rec.id), 'transcript.txt'), 'utf8'), /\[Notes paused for 1 minute: nothing said then was kept\]/)
  assert.equal(await resumeNotes(rec.id), false, 'carrying on twice does nothing')
})

const wav = (seconds, rate = 1000) => {
  const data = Buffer.alloc(seconds * rate * 2, 0x11), head = Buffer.alloc(44)
  head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVE', 8); head.write('fmt ', 12)
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(rate, 24)
  head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write('data', 36); head.writeUInt32LE(data.length, 40)
  return Buffer.concat([head, data])
}

test('a piece of the recording that straddles the pause keeps what was said either side of it', async () => {
  const rec = await store.create({ url: 'https://teams.microsoft.com/y', platform: 'microsoft', botName: 'Buddy' })
  const begun = Date.now() - 60_000
  await store.update(rec.id, { status: 'recording', recordingSince: new Date(begun).toISOString(),
    // Paused 2 s into the piece, back 6 s in.
    pauses: [{ from: new Date(begun + 2_000).toISOString(), to: new Date(begun + 6_000).toISOString() }] })
  phrases = ['Buddy, give us five minutes.', 'This is the private part.', 'Still private.', 'Buddy, we are back.', 'Back to the launch.']
    .map((text, i) => ({ text, startMs: i * 2000, endMs: i * 2000 + 1500 }))
  const file = path.join(store.meetingDir(rec.id), 'seg-1.wav')
  writeFileSync(file, wav(10))
  await queueTranscription(rec.id, file, 1, { startMs: 0, endMs: 10_000, timeline: [], recordingStartedAt: new Date(begun).toISOString(), participantNames: [] })

  const said = readFileSync(path.join(store.meetingDir(rec.id), 'transcript.txt'), 'utf8')
  assert.match(said, /give us five minutes/)
  assert.match(said, /Back to the launch/)
  assert.doesNotMatch(said, /private/i)
  // The audio of the pause is silence; either side of it is untouched.
  const audio = readFileSync(file), sample = ms => audio.readInt16LE(44 + Math.floor(ms) * 2)
  assert.equal(sample(1_000), 0x1111); assert.equal(sample(3_000), 0); assert.equal(sample(5_900), 0); assert.equal(sample(7_000), 0x1111)
})

test('the parts of a piece that fall in a pause, open or over', async () => {
  const rec = await store.create({ url: 'https://teams.microsoft.com/z', platform: 'microsoft', botName: 'Buddy' })
  await store.update(rec.id, { pauses: [{ from: new Date(1000).toISOString(), to: new Date(2000).toISOString() }], pausedAt: new Date(5000).toISOString() })
  assert.deepEqual(pausedSpans(rec.id, 0, 10_000), [[1000, 2000], [5000, 10_000]])
  assert.deepEqual(pausedSpans(rec.id, 2000, 5000), [])
})

test('a recording it cannot cut is not kept', async () => {
  const file = path.join(dir, 'seg.webm')
  writeFileSync(file, 'not a wav')
  await silence(file, [[0, 1000]])
  assert.equal(existsSync(file), false)
})
