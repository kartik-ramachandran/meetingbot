// Kokoro in a process of its own (see local-speech.js). Inside the desktop
// app the server runs in Electron's main process, where sherpa-onnx cannot
// finish its asynchronous work; here it runs as plain Node, and making speech
// does not hold up the app.
//
//   parent → { id, text, sid }            worker → { id, samples: base64 Float32, sampleRate } | { id, error }

import { createRequire } from 'node:module'
import path from 'node:path'

const dir = process.env.KOKORO_DIR
const threads = Number(process.env.KOKORO_THREADS) || 2

const sherpa = createRequire(import.meta.url)('sherpa-onnx-node')
let tts
try {
  tts = new sherpa.OfflineTts({
    model: {
      kokoro: {
        model: path.join(dir, 'model.onnx'), voices: path.join(dir, 'voices.bin'), tokens: path.join(dir, 'tokens.txt'),
        dataDir: path.join(dir, 'espeak-ng-data'), lexicon: path.join(dir, 'lexicon-us-en.txt'), lang: 'en-us',
      },
      numThreads: threads, provider: 'cpu', debug: false,
    },
    maxNumSentences: 1,
  })
  process.send({ ready: true })
} catch (e) {
  process.send({ failed: e.message })
  process.exit(1)
}

process.on('message', ({ id, text, sid }) => {
  try {
    // One request at a time, in order: this process does nothing else.
    const audio = tts.generate({ text: String(text), sid: Number(sid) || 0, speed: 1.0 })
    const samples = Float32Array.from(audio.samples)
    process.send({ id, samples: Buffer.from(samples.buffer).toString('base64'), sampleRate: audio.sampleRate })
  } catch (e) {
    process.send({ id, error: e.message })
  }
})
process.on('disconnect', () => process.exit(0))
