import test from 'node:test'
import assert from 'node:assert/strict'
import { participantNames, normaliseSpeechContext, attributeTranscript, nameTheOnlyPerson, transcriptLine } from './speakers.js'
import { normaliseTranscription } from './transcription-result.js'

const context = (who = () => ['Alice']) => normaliseSpeechContext({ startMs: 25000, endMs: 50000,
  timeline: Array.from({ length: 55 }, (_, i) => ({ atMs: 24000 + i * 500, speakers: who(24000 + i * 500), available: true })) })
const phrase = (startMs, endMs, speakerId = null) => ({ text: 'A decision.', startMs, endMs, speakerId })
const assign = (phrases, evidence = context(), segment = 2) => attributeTranscript({ text: 'A decision.', phrases }, evidence, segment)

test('participant names accept old strings and objects, retain Unicode, and reject malformed values', () => {
  assert.deepEqual(participantNames(['Alice', { name: ' Alice ', speaking: true }, { name: '王芳' }, null, {}, 3]), ['Alice', '王芳'])
  assert.deepEqual(participantNames({ name: 'Alice' }), [])
})
test('only sustained unambiguous activity names a timestamped phrase', () => {
  const [row] = assign([phrase(2000, 5000)])
  assert.equal(row.speaker, 'Alice'); assert.equal(row.startMs, 27000)
  assert.equal(transcriptLine(row), '[00:00:27] Alice: A decision.')
  assert.equal(assign([phrase(null, null)])[0].speaker, null)
  assert.equal(assign([phrase(2000, 5000)], null)[0].speaker, null)
  assert.equal(assign([phrase(24000, 30000)])[0].speaker, null)
})
test('speaker changes, overlapping activity and duplicate names remain unassigned', () => {
  const changed = context(t => t < 28000 ? ['Alice'] : ['Bob'])
  assert.equal(assign([phrase(2000, 5000)], changed)[0].attribution, 'speaker-change')
  assert.equal(assign([phrase(2000, 5000)], context(() => ['Alice', 'Bob']))[0].attribution, 'overlap')
  assert.equal(assign([phrase(2000, 5000)], context(() => ['Alice', 'Alice']))[0].speaker, null)
})
test('a short sentence is named although the highlight comes on late and stays on', () => {
  // From a real Teams call: said 6.4-8.1 s, highlighted 6.6-9.4 s.
  const evidence = normaliseSpeechContext({ startMs: 0, endMs: 14000, timeline: Array.from({ length: 35 }, (_, i) => ({ atMs: i * 405,
    speakers: i * 405 >= 6567 && i * 405 <= 9400 ? ['Alice'] : [], available: true })) })
  const [row] = assign([phrase(6370, 8130)], evidence, 1)
  assert.equal(row.speaker, 'Alice'); assert.equal(row.attribution, 'meeting-ui')
})
test('the last speaker’s fading highlight does not hide the next speaker', () => {
  // Alice stops at 30 s but stays lit to 31.2 s; Bob speaks 30.2-34 s, lit from 30.4 s.
  const evidence = context(t => [...(t < 31200 ? ['Alice'] : []), ...(t >= 30400 && t < 35000 ? ['Bob'] : [])])
  assert.equal(assign([phrase(5200, 9000)], evidence)[0].speaker, 'Bob')
  assert.equal(assign([phrase(2000, 4900)], evidence)[0].speaker, 'Alice')
})
test('one brief highlight is not enough to name a long passage', () => {
  const evidence = context(t => t >= 28000 && t < 29000 ? ['Alice'] : [])
  const long = { ...phrase(2000, 9000), text: 'A decision that took some time to explain, with the reasons for it and what follows.' }
  assert.equal(assign([long], evidence)[0].speaker, null)
  // Whisper stretching a couple of words over silence is another matter.
  assert.equal(assign([phrase(2000, 9000)], evidence)[0].speaker, 'Alice')
})
test('missing and stale observations do not carry a previous name forward', () => {
  const evidence = context(); evidence.timeline = evidence.timeline.slice(0, 2)
  assert.equal(assign([phrase(2000, 5000)], evidence)[0].speaker, null)
  const unavailable = context(); unavailable.timeline.forEach(s => { s.available = false })
  assert.equal(assign([phrase(2000, 5000)], unavailable)[0].speaker, null)
})
test('voice mapping is clip-local, needs a strong anchor and cannot override overlapping speech', () => {
  const evidence = context(t => t < 33000 ? ['Alice'] : [])
  const rows = assign([phrase(2000, 6000, '0'), phrase(12000, 14000, '0')], evidence)
  assert.equal(rows[1].speaker, 'Alice'); assert.equal(rows[1].attribution, 'voice-match')
  assert.equal(rows[0].speakerId, '2:0')
  assert.equal(assign([phrase(12000, 14000, '0')], evidence, 3)[0].speaker, null)
  const overlap = assign([phrase(2000, 6000, '0'), phrase(3000, 5000, '1')])
  assert.ok(overlap.every(row => row.speaker === null && row.attribution === 'overlap'))
})
test('conflicting identity anchors invalidate a voice match', () => {
  const rows = assign([phrase(2000, 6000, 'A'), phrase(16000, 20000, 'A')], context(t => t < 35000 ? ['Alice'] : ['Bob']))
  assert.ok(rows.every(row => row.speaker === null && row.attribution === 'conflicting-evidence'))
})
test('metadata validation bounds offsets and tolerates old clients', () => {
  assert.equal(normaliseSpeechContext(null), null)
  assert.equal(normaliseSpeechContext({ startMs: 0, endMs: 999999 }), null)
  assert.equal(normaliseSpeechContext({ startMs: '0', endMs: 1000 }), null)
  assert.deepEqual(normaliseSpeechContext({ startMs: 0, endMs: 1000, timeline: [null, { atMs: 1e8 }] }).timeline, [])
})
test('Azure and Whisper timing/voice IDs survive normalization including speaker zero', () => {
  const azure = normaliseTranscription({ combinedPhrases: [{ text: 'Hello.' }], phrases: [{ text: 'Hello.', offsetMilliseconds: 1200, durationMilliseconds: 700, speaker: 0 }] }, 'azure-speech')
  assert.deepEqual(azure.phrases, [{ text: 'Hello.', startMs: 1200, endMs: 1900, speakerId: '0' }])
  const whisper = normaliseTranscription({ text: 'Hi', segments: [{ text: 'Hi', start: 1.2, end: 2, speaker: 'A' }] })
  assert.equal(whisper.phrases[0].startMs, 1200)
  assert.equal(whisper.phrases[0].speakerId, 'A')
  assert.deepEqual(normaliseTranscription(' plain text '), { text: 'plain text', phrases: [] })
})

test('one other person in the meeting: their name, never with two, never over overlap', () => {
  const rows = () => [{ text: 'Hello there.', speaker: null, attribution: 'unknown' }, { text: 'Both talking.', speaker: null, attribution: 'overlap' }]
  const one = nameTheOnlyPerson(rows(), ['Kartik Ramachandran', 'Jarvis', { name: 'jarvis' }], ['Jarvis', 'Notetaker'])
  assert.equal(one[0].speaker, 'Kartik Ramachandran'); assert.equal(one[0].attribution, 'only-person')
  assert.equal(one[1].speaker, null)
  const two = nameTheOnlyPerson(rows(), ['Kartik Ramachandran', 'Priya Shah', 'Jarvis'], ['Jarvis'])
  assert.equal(two[0].speaker, null)
  const named = nameTheOnlyPerson([{ text: 'x', speaker: 'Priya Shah', attribution: 'meeting-ui' }], ['Kartik Ramachandran'], [])
  assert.equal(named[0].speaker, 'Priya Shah')
})
