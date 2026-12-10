import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

test('Azure speaker request, metadata persistence, legacy names and fallback work end-to-end without a paid API', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'speaker-pipeline-'))
  const originalFetch = globalThis.fetch
  const originalEnv = { ...process.env }
  try {
    Object.assign(process.env, { OUT_DIR: dir, SETTINGS_FILE: path.join(dir, 'settings.json'),
      TRANSCRIBE_PROVIDER: 'azure-speech', AZURE_SPEECH_KEY: 'test-only', AZURE_SPEECH_ENDPOINT: 'https://speech.invalid', SPEAKER_DIARIZATION: 'true' })
    const store = await import('./store.js')
    const pipeline = await import('./pipeline.js')
    const { normaliseSpeechContext } = await import('./speakers.js')
    const rec = await store.create({ url: 'https://meet.google.com/test', platform: 'google', botName: 'Notetaker', avatar: true })
    const meeting = store.meetingDir(rec.id)
    await writeFile(path.join(meeting, 'participants.jsonl'), JSON.stringify({ participants: [{ name: 'Alice', speaking: true }, 'Bob', { name: '王芳' }, {}] }) + '\n')
    assert.deepEqual(await pipeline.readAttendees(rec.id), ['Alice', 'Bob', '王芳'])
    // Looks that found nobody at all, not even the bot, count for nothing.
    const other = await store.create({ url: 'https://zoom.us/j/1', platform: 'zoom', botName: 'Notetaker', avatar: true })
    await writeFile(path.join(store.meetingDir(other.id), 'participants.jsonl'),
      [[], ['Notetaker', 'Alice'], [], [], ['Notetaker', 'Alice'], [], []].map(participants => JSON.stringify({ participants })).join('\n') + '\n')
    assert.deepEqual(await pipeline.steadyAttendees(other.id), ['Notetaker', 'Alice'])
    const audio = path.join(meeting, 'test.webm'); await writeFile(audio, 'mock-audio')
    const requests = []
    let fallback = false
    globalThis.fetch = async (url, options) => {
      assert.match(String(url), /^https:\/\/speech\.invalid/)
      const definition = JSON.parse(options.body.get('definition')); requests.push(definition)
      if (fallback && definition.diarization) return new Response('diarization not supported', { status: 400 })
      return Response.json({ combinedPhrases: [{ text: 'Ship on Friday.' }], phrases: [{ text: 'Ship on Friday.', offsetMilliseconds: 2000, durationMilliseconds: 3000, speaker: 0 }] })
    }
    const evidence = normaliseSpeechContext({ startMs: 25000, endMs: 50000,
      timeline: Array.from({ length: 52 }, (_, i) => ({ atMs: 24500 + i * 500, speakers: ['Alice'], available: true })) })
    await pipeline.queueTranscription(rec.id, audio, 2, evidence)
    const turns = await pipeline.readTranscriptTurns(rec.id)
    assert.equal(turns[0].speaker, 'Alice'); assert.equal(turns[0].startMs, 27000)
    assert.equal(turns[0].speakerId, '2:0')
    assert.match(await pipeline.readTranscript(rec.id), /\[00:00:27\] Alice: Ship on Friday\./)
    assert.equal(requests[0].diarization.enabled, true)
    assert.deepEqual(requests[0].phraseList.phrases, ['Notetaker', 'Buddy', 'Alice', 'Bob', '王芳'])
    const { transcribeSegment } = await import('./transcribe.js')
    fallback = true
    assert.equal(await transcribeSegment(audio), 'Ship on Friday.', 'live conversation still receives plain text')
    const detailed = await transcribeSegment(audio, { detailed: true })
    assert.equal(detailed.phrases[0].startMs, 2000)
    assert.equal(requests.at(-1).diarization, undefined)
    assert.ok((await readFile(path.join(meeting, 'transcript-turns.jsonl'), 'utf8')).includes('meeting-ui'))
  } finally {
    globalThis.fetch = originalFetch
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key]
    Object.assign(process.env, originalEnv)
    await rm(dir, { recursive: true, force: true })
  }
})
