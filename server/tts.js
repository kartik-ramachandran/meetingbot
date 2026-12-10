// Text -> speech, for the bot's spoken replies.
//
// Four ways to get a voice, chosen in the web app's Settings page like the
// transcript and notes services. Azure AI Speech and OpenAI need keys in
// .env; Kokoro is built into the desktop app (local-speech.js), or runs in
// the same local speaches server as Whisper; Windows
// voices are whatever this PC has installed. If the chosen one fails, the
// others that are set up are tried, so a reply is never lost to one outage.
//
// Every provider returns WAV, which the bot's browser decodes directly.

import { spawn } from 'node:child_process'
import { readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import * as settings from './settings.js'
import { bundledKokoro, kokoroSpeak, kokoroVoices, warmKokoro } from './local-speech.js'

const env = process.env

const KOKORO_MODEL = env.KOKORO_MODEL || 'speaches-ai/Kokoro-82M-v1.0-ONNX-int8'
const OPENAI_TTS_MODEL = env.OPENAI_TTS_MODEL || 'gpt-4o-mini-tts'

function speachesBase() {
  const base = (env.WHISPER_URL || '').replace(/\/+$/, '')
  return base.endsWith('/v1') ? base : `${base}/v1`
}

export const VOICES = {
  'azure-speech': {
    label: 'Azure AI Speech',
    detail: 'Natural neural voices. Text is sent to your organisation’s Azure account.',
    needs: 'Needs AZURE_SPEECH_KEY and AZURE_SPEECH_REGION in server/.env.',
    defaultVoice: 'en-US-AvaMultilingualNeural',
    available: () => Boolean(env.AZURE_SPEECH_KEY && env.AZURE_SPEECH_REGION),
  },
  openai: {
    label: 'OpenAI voices',
    detail: 'Natural voices. Text is sent to OpenAI.',
    needs: 'Needs OPENAI_API_KEY in server/.env.',
    defaultVoice: 'alloy',
    available: () => Boolean(env.OPENAI_API_KEY),
  },
  kokoro: {
    label: 'Kokoro on this computer',
    detail: bundledKokoro ? 'Free and natural-sounding, built into Buddy. Nothing leaves this computer.' : 'Free and natural-sounding. Nothing leaves this computer.',
    needs: 'Needs the local Whisper server running (npm run whisper) and WHISPER_URL in server/.env.',
    defaultVoice: 'af_heart',
    available: () => bundledKokoro || Boolean(env.WHISPER_URL),
  },
  windows: {
    label: 'Windows voices',
    detail: 'The voices built into this PC. Robotic, but always there.',
    needs: 'Only when the server runs on Windows.',
    defaultVoice: 'Microsoft Zira Desktop',
    available: () => process.platform === 'win32',
  },
}

const OPENAI_VOICES = ['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer']

/** The voice to use for a provider: picked in the web app, else its default. */
export function voiceFor(provider) {
  return settings.get().voices?.[provider] || VOICES[provider]?.defaultVoice
}

/** Providers able to speak, preferred first. The chosen one leads; the rest back it up. */
export function voiceProviders() {
  // Built into the app, Kokoro is free and good, so it comes first unless another is chosen.
  const ids = bundledKokoro ? ['kokoro', ...Object.keys(VOICES).filter(id => id !== 'kokoro')] : Object.keys(VOICES)
  const order = ids.filter(id => VOICES[id].available())
  const chosen = settings.get().voice || (env.VOICE_PROVIDER || '').toLowerCase()
  if (chosen && order.includes(chosen)) return [chosen, ...order.filter(id => id !== chosen)]
  return order
}

// The robot speaks its reminders with Kokoro: have it loaded before the first one.
if (bundledKokoro) setTimeout(() => { if (voiceProviders()[0] === 'kokoro') warmKokoro() }, 15_000).unref?.()

const escapeXml = s => s.replace(/[<>&'"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]))

async function azure(text, voice) {
  const lang = /^[a-z]{2}-[A-Z]{2}/.exec(voice)?.[0] || 'en-US'
  const res = await fetch(`https://${env.AZURE_SPEECH_REGION}.tts.speech.microsoft.com/cognitiveservices/v1`, {
    method: 'POST',
    headers: {
      'Ocp-Apim-Subscription-Key': env.AZURE_SPEECH_KEY,
      'Content-Type': 'application/ssml+xml',
      'X-Microsoft-OutputFormat': 'riff-24khz-16bit-mono-pcm',
      'User-Agent': 'meeting-notetaker',
    },
    body: `<speak version="1.0" xml:lang="${lang}"><voice name="${escapeXml(voice)}">${escapeXml(text)}</voice></speak>`,
    signal: AbortSignal.timeout(30000),
  })
  if (!res.ok) throw new Error(`Azure Speech ${res.status}: ${(await res.text()).slice(0, 200)}`)
  return Buffer.from(await res.arrayBuffer())
}

async function openai(text, voice) {
  const { default: OpenAI } = await import('openai')
  const res = await new OpenAI().audio.speech.create({
    model: OPENAI_TTS_MODEL, voice, input: text, response_format: 'wav',
  })
  return Buffer.from(await res.arrayBuffer())
}

let kokoroReady = false
async function kokoro(text, voice) {
  if (bundledKokoro) return kokoroSpeak(text, voice)
  if (!kokoroReady) {
    // Speaches serves only models it has downloaded; fetch ours once.
    const res = await fetch(`${speachesBase()}/models/${KOKORO_MODEL}`, { method: 'POST', signal: AbortSignal.timeout(600000) })
    kokoroReady = res.ok || res.status === 409
  }
  const res = await fetch(`${speachesBase()}/audio/speech`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: KOKORO_MODEL, voice, input: text, response_format: 'wav' }),
    signal: AbortSignal.timeout(60000),
  })
  if (!res.ok) throw new Error(`Kokoro ${res.status}: ${(await res.text()).slice(0, 200)}`)
  return Buffer.from(await res.arrayBuffer())
}

/** Run a short PowerShell script, text in on stdin, never on the command line. */
function powershell(script, stdin = '') {
  return new Promise((resolve, reject) => {
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let out = '', err = ''
    p.stdout.on('data', d => { out += d })
    p.stderr.on('data', d => { err += d })
    p.on('error', reject)
    p.on('close', code => code === 0 ? resolve(out) : reject(new Error(`Windows voice failed: ${err.trim().slice(0, 200)}`)))
    p.stdin.end(stdin)
  })
}

async function windows(text, voice) {
  const file = path.join(tmpdir(), `notetaker-say-${randomBytes(6).toString('hex')}.wav`)
  // The voice name and file path are ours; the text arrives on stdin.
  const script = `Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
try { $s.SelectVoice('${voice.replace(/'/g, "''")}') } catch {}
$s.SetOutputToWaveFile('${file.replace(/'/g, "''")}')
$s.Speak([Console]::In.ReadToEnd())
$s.Dispose()`
  try {
    await powershell(script, text)
    return await readFile(file)
  } finally {
    await rm(file, { force: true })
  }
}

const SPEAK = { 'azure-speech': azure, openai, kokoro, windows }

/**
 * Speak a line of text.
 * @returns {Promise<{provider: string, voice: string, audio: Buffer}>}
 */
export async function synthesize(text, { provider: only, voice: forced } = {}) {
  const providers = only ? [only] : voiceProviders()
  if (!providers.length) throw new Error('No voice service is set up.')
  const failures = []
  for (const provider of providers) {
    const voice = (only && forced) || voiceFor(provider)
    try {
      const audio = await SPEAK[provider](text, voice)
      if (!audio?.length) throw new Error('returned no audio')
      if (failures.length) console.warn(`[tts]   fell back to ${provider} after: ${failures.join('; ')}`)
      return { provider, voice, audio }
    } catch (e) {
      failures.push(`${provider}: ${e.message}`)
    }
  }
  throw new Error(failures.join('; '))
}

const voiceCache = new Map()

/** The voices a provider offers, for the Settings page. Cached; lists rarely change. */
export async function listVoices(provider) {
  if (voiceCache.has(provider)) return voiceCache.get(provider)
  let voices = []
  try {
    if (provider === 'azure-speech') {
      const res = await fetch(`https://${env.AZURE_SPEECH_REGION}.tts.speech.microsoft.com/cognitiveservices/voices/list`,
        { headers: { 'Ocp-Apim-Subscription-Key': env.AZURE_SPEECH_KEY }, signal: AbortSignal.timeout(10000) })
      if (res.ok) {
        voices = (await res.json())
          .filter(v => /^en-/.test(v.Locale))
          .map(v => ({ id: v.ShortName, label: `${v.DisplayName} — ${v.LocaleName}, ${v.Gender}` }))
      }
    } else if (provider === 'openai') {
      voices = OPENAI_VOICES.map(id => ({ id, label: id[0].toUpperCase() + id.slice(1) }))
    } else if (provider === 'kokoro' && bundledKokoro) {
      const who = { af: 'American, female', am: 'American, male', bf: 'British, female', bm: 'British, male' }
      voices = kokoroVoices().map(id => ({ id, label: `${id.slice(3)[0].toUpperCase()}${id.slice(4)} — ${who[id.slice(0, 2)]}` }))
    } else if (provider === 'kokoro') {
      const res = await fetch(`${speachesBase()}/audio/voices?model_id=${encodeURIComponent(KOKORO_MODEL)}`,
        { signal: AbortSignal.timeout(5000) })
      if (res.ok) {
        const body = await res.json()
        const list = body.voices || body.data || body
        // Kokoro's ids say accent and gender: af = American female, bm = British male.
        const who = { af: 'American, female', am: 'American, male', bf: 'British, female', bm: 'British, male' }
        voices = list.map(v => (typeof v === 'string' ? v : v.name || v.voice_id))
          .filter(id => who[id.slice(0, 2)])
          .map(id => ({ id, label: `${id.slice(3)[0].toUpperCase()}${id.slice(4)} — ${who[id.slice(0, 2)]}` }))
      }
    } else if (provider === 'windows') {
      const out = await powershell(`Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$s.GetInstalledVoices() | Where-Object Enabled | ForEach-Object { $_.VoiceInfo.Name + '|' + $_.VoiceInfo.Gender + '|' + $_.VoiceInfo.Culture }`)
      voices = out.split(/\r?\n/).filter(Boolean).map(l => {
        const [id, gender, culture] = l.split('|')
        return { id, label: `${id.replace(/^Microsoft /, '')} — ${culture}, ${gender}` }
      })
    }
  } catch { /* an empty list tells the page to show the default only */ }
  if (voices.length) voiceCache.set(provider, voices)
  return voices
}
