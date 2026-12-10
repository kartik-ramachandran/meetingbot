// Whisper and Kokoro shipped with the desktop app, so transcripts and Buddy's
// voice are free and never leave the computer: no keys, no Docker.
//
// The desktop app sets SPEECH_DIR to the folder they were installed in:
//
//   whisper/whisper-server.exe (+ its DLLs)   whisper.cpp, run as a small local server
//   whisper/model.bin, whisper/vad.bin        Whisper small (English) and Silero voice detection
//   kokoro/model.onnx, voices.bin, ...        Kokoro, run through sherpa-onnx in a worker process
//
// whisper.cpp answers on the same path as OpenAI's transcription API, so the
// rest of the server talks to it exactly as it does to any other Whisper.

import { spawn, fork } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { cpus } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const env = process.env
const dir = env.SPEECH_DIR || ''
const at = (...parts) => path.join(dir, ...parts)

export const bundledWhisper = Boolean(dir) && existsSync(at('whisper', 'whisper-server.exe')) && existsSync(at('whisper', 'model.bin'))
export const bundledKokoro = Boolean(dir) && existsSync(at('kokoro', 'model.onnx')) && existsSync(at('kokoro', 'voices.bin'))

// Half the cores, between 2 and 8: enough to be quick without taking the
// computer over during a meeting.
const THREADS = String(Math.max(2, Math.min(8, Math.floor(cpus().length / 2))))

// --- Whisper -----------------------------------------------------------------

let whisper = null   // { url, process, ready }

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

async function startWhisper() {
  const port = await freePort()
  const url = `http://127.0.0.1:${port}/v1`
  const args = ['-m', at('whisper', 'model.bin'), '--host', '127.0.0.1', '--port', String(port),
    '--inference-path', '/v1/audio/transcriptions', '-t', THREADS, '-l', 'en']
  // Voice detection skips the silences, where Whisper otherwise invents words.
  if (existsSync(at('whisper', 'vad.bin'))) args.push('--vad', '-vm', at('whisper', 'vad.bin'))
  const child = spawn(at('whisper', 'whisper-server.exe'), args, { cwd: at('whisper'), windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
  let tail = ''
  child.stderr.on('data', d => { tail = (tail + d).slice(-2000) })
  const state = { url, process: child }
  whisper = state
  child.on('exit', code => {
    if (whisper === state) whisper = null
    if (code) console.warn(`[stt]   the built-in Whisper stopped (${code}): ${tail.split('\n').filter(Boolean).slice(-2).join(' | ')}`)
  })
  state.ready = (async () => {
    // Loading the model takes a few seconds; it answers once it is listening.
    for (let i = 0; i < 120 && whisper === state; i++) {
      try { await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1000) }); return url } catch { /* not yet */ }
      await new Promise(r => setTimeout(r, 500))
    }
    child.kill()
    throw new Error('the built-in Whisper did not start')
  })()
  console.log(`[stt]   started the built-in Whisper (small, English) on port ${port}`)
  return state.ready
}

/** The built-in Whisper's OpenAI-style address, starting it the first time. */
// It holds a few hundred MB while running, so it stops after ten quiet
// minutes; in a meeting a segment arrives every half minute or so.
const IDLE_MS = 10 * 60_000
let idle = null
function stayAwhile() {
  clearTimeout(idle)
  idle = setTimeout(() => {
    if (!whisper) return
    console.log('[stt]   stopped the built-in Whisper after ten quiet minutes')
    stopLocalSpeech()
  }, IDLE_MS)
  idle.unref?.()
}

let starting = null
export async function whisperUrl() {
  if (!bundledWhisper) throw new Error('Whisper is not installed with this app')
  stayAwhile()
  if (whisper) return whisper.ready
  // Two segments at once start it once.
  starting ||= startWhisper().finally(() => { starting = null })
  return starting
}

// --- Kokoro ------------------------------------------------------------------

// Kokoro v1.0's voices, in the order of its voice table. The English ones are
// offered; the rest are there so the numbers line up.
const KOKORO_VOICES = ['af_alloy', 'af_aoede', 'af_bella', 'af_heart', 'af_jessica', 'af_kore', 'af_nicole', 'af_nova',
  'af_river', 'af_sarah', 'af_sky', 'am_adam', 'am_echo', 'am_eric', 'am_fenrir', 'am_liam', 'am_michael', 'am_onyx',
  'am_puck', 'am_santa', 'bf_alice', 'bf_emma', 'bf_isabella', 'bf_lily', 'bm_daniel', 'bm_fable', 'bm_george', 'bm_lewis']
export const kokoroVoices = () => KOKORO_VOICES

// Kokoro runs in a worker process (kokoro-worker.js), kept for the life of the
// app once used, so each reply skips the few seconds of loading the model.
let kokoro = null   // { child, ready, pending: Map }
let nextId = 0

function kokoroWorker() {
  if (kokoro) return kokoro
  const child = fork(fileURLToPath(new URL('./kokoro-worker.js', import.meta.url)), [], {
    // Not Electron, even run as Node: its memory sandbox refuses the audio
    // buffers sherpa-onnx hands back. The app ships a plain Node for this.
    execPath: existsSync(at('node', 'node.exe')) ? at('node', 'node.exe') : process.execPath,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '', KOKORO_DIR: at('kokoro'), KOKORO_THREADS: String(Math.min(4, Number(THREADS))) },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    windowsHide: true,
  })
  const state = { child, pending: new Map() }
  let tail = ''
  child.stderr.on('data', d => { tail = (tail + d).slice(-2000) })
  let started
  state.ready = new Promise((resolve, reject) => { started = { resolve, reject } })
  state.ready.catch(() => {})
  child.on('message', message => {
    if (message.ready) { console.log('[tts]   loaded the built-in Kokoro'); return started.resolve() }
    if (message.failed) return started.reject(new Error(message.failed))
    const waiting = state.pending.get(message.id)
    if (!waiting) return
    state.pending.delete(message.id)
    if (message.error) waiting.reject(new Error(message.error))
    else {
      const bytes = Buffer.from(message.samples, 'base64')
      waiting.resolve(toWav(new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4), message.sampleRate))
    }
  })
  child.on('exit', code => {
    if (kokoro === state) kokoro = null
    const error = new Error(`the built-in Kokoro stopped (${code})${tail ? `: ${tail.trim().split('\n').pop()}` : ''}`)
    started.reject(error)
    for (const waiting of state.pending.values()) waiting.reject(error)
  })
  kokoro = state
  return state
}

/** 16-bit mono WAV from Kokoro's samples (floats between -1 and 1). */
export function toWav(samples, sampleRate) {
  const out = Buffer.alloc(44 + samples.length * 2)
  out.write('RIFF', 0); out.writeUInt32LE(36 + samples.length * 2, 4); out.write('WAVE', 8)
  out.write('fmt ', 12); out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22)
  out.writeUInt32LE(sampleRate, 24); out.writeUInt32LE(sampleRate * 2, 28); out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34)
  out.write('data', 36); out.writeUInt32LE(samples.length * 2, 40)
  for (let i = 0; i < samples.length; i++) out.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), 44 + i * 2)
  return out
}

/** Load Kokoro ahead of its first line, which would otherwise wait several seconds for it. */
export function warmKokoro() {
  if (bundledKokoro) kokoroWorker().ready.catch(e => console.warn(`[tts]   the built-in Kokoro did not load: ${e.message}`))
}

/** Speak with the built-in Kokoro. Returns WAV. */
export async function kokoroSpeak(text, voice) {
  if (!bundledKokoro) throw new Error('Kokoro is not installed with this app')
  const sid = KOKORO_VOICES.includes(voice) ? KOKORO_VOICES.indexOf(voice) : KOKORO_VOICES.indexOf('af_heart')
  const worker = kokoroWorker()
  await worker.ready
  const id = ++nextId
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { worker.pending.delete(id); reject(new Error('the built-in Kokoro took too long')) }, 60_000)
    worker.pending.set(id, { resolve: wav => { clearTimeout(timer); resolve(wav) }, reject: e => { clearTimeout(timer); reject(e) } })
    worker.child.send({ id, text, sid })
  })
}

/** Stop the built-in Whisper and Kokoro with the app. */
export function stopLocalSpeech() {
  whisper?.process.kill()
  whisper = null
}
function stopAll() {
  stopLocalSpeech()
  kokoro?.child.kill()
  kokoro = null
}
process.once('exit', stopAll)
