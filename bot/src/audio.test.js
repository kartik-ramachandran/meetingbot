import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { AudioRecorder } from './audio.js'

test('segment timing comes from muxer metadata and simultaneous sweeps stay ordered', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'audio-timing-'))
  try {
    const received = []
    const recorder = new AudioRecorder(dir, '', async (file, timing) => {
      if (file.endsWith('00000.webm')) await new Promise(r => setTimeout(r, 25))
      received.push({ file: path.basename(file), timing })
    })
    recorder.recordingStartedAt = '2026-09-30T00:00:00.000Z'
    for (let i = 0; i < 3; i++) await writeFile(path.join(dir, `seg-0000${i}.webm`), Buffer.alloc(5000))
    await writeFile(path.join(dir, 'segments.csv'), 'seg-00000.webm,0.000000,25.014000\nseg-00001.webm,25.014000,50.014000\nseg-00002.webm,50.014000,57.000000\n')
    await Promise.all([recorder.sweep(), recorder.sweep({ final: true })])
    assert.deepEqual(received.map(r => r.file), ['seg-00000.webm', 'seg-00001.webm', 'seg-00002.webm'])
    assert.equal(received[1].timing.startMs, 25014)
    assert.equal(received[2].timing.endMs, 57000)
    assert.equal(received[0].timing.recordingStartedAt, recorder.recordingStartedAt)
  } finally { await rm(dir, { recursive: true, force: true }) }
})
