// Audio segment -> text.
//
// The bot posts a complete WebM/Opus file every SEGMENT_SECONDS, each with its
// own header, which is exactly what a speech-to-text endpoint wants: it can be
// sent on its own, as it lands, without waiting for the meeting to end.
//
// Order matters more than speed here. Segments are transcribed concurrently by
// nobody — one at a time, per meeting — because a transcript stitched out of
// order is worse than one that arrives a few seconds late.

import fs from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { transcribeProvider, whisperModel } from './providers.js'
import { bundledWhisper, whisperUrl } from './local-speech.js'
import { normaliseTranscription } from './transcription-result.js'
import { participantNames } from './speakers.js'

const env = process.env
const MODEL = env.OPENAI_TRANSCRIBE_MODEL || 'whisper-1'
const AZURE_OPENAI_API_VERSION = env.AZURE_OPENAI_API_VERSION || '2024-10-21'
const AZURE_SPEECH_API_VERSION = env.AZURE_SPEECH_API_VERSION || '2025-10-15'

let openai = null
async function openaiClient() {
  if (!openai) {
    const { default: OpenAI } = await import('openai')
    openai = new OpenAI()
  }
  return openai
}

let azureOpenAI = null
async function azureOpenAIClient() {
  if (!azureOpenAI) {
    const { AzureOpenAI } = await import('openai')
    azureOpenAI = new AzureOpenAI({
      endpoint: env.AZURE_OPENAI_ENDPOINT,
      apiKey: env.AZURE_OPENAI_API_KEY,
      apiVersion: AZURE_OPENAI_API_VERSION,
      deployment: env.AZURE_OPENAI_TRANSCRIBE_DEPLOYMENT,
    })
  }
  return azureOpenAI
}

/** The OpenAI-style base URL of a local Whisper server, with its /v1. */
function localWhisperBase() {
  const base = env.WHISPER_URL.replace(/\/+$/, '')
  return base.endsWith('/v1') ? base : `${base}/v1`
}

let localWhisper = null
// The model last confirmed present. Chosen in the web app, so it can change
// between one segment and the next.
let localModelReady = null
async function localWhisperClient() {
  if (bundledWhisper) {
    // Built into the desktop app: started on first use, on a port of its own,
    // and started again (on a new port) if it ever stops.
    const baseURL = await whisperUrl()
    if (localWhisper?.baseURL !== baseURL) {
      const { default: OpenAI } = await import('openai')
      localWhisper = new OpenAI({ baseURL, apiKey: 'local' })
    }
    return localWhisper
  }
  if (!localWhisper) {
    const { default: OpenAI } = await import('openai')
    // No key is checked, but the SDK insists on one.
    localWhisper = new OpenAI({ baseURL: localWhisperBase(), apiKey: env.WHISPER_API_KEY || 'local' })
  }
  // Checked until it works: the Whisper server may be started after this one.
  const model = whisperModel()
  if (localModelReady !== model && await ensureLocalModel(model)) localModelReady = model
  return localWhisper
}

/**
 * Speaches only serves models it has downloaded, and answers 404 for the rest.
 * Ask it to fetch ours the first time, so nobody has to know that a CLI step
 * exists. Best-effort: other OpenAI-compatible servers without this endpoint
 * just carry on.
 */
async function ensureLocalModel(model) {
  const base = localWhisperBase()
  try {
    const listed = await fetch(`${base}/models`).then(r => r.ok ? r.json() : null)
    if (listed?.data?.some(m => m.id === model)) return true
    console.log(`[stt]   asking the local Whisper server to download ${model} — the first transcript may take a minute`)
    const res = await fetch(`${base}/models/${model}`, { method: 'POST' })
    if (res.ok) return true
    console.warn(`[stt]   model download answered ${res.status}; transcription may fail until the model is available`)
    // A server without this endpoint will not grow one; do not ask every segment.
    return res.status === 404 || res.status === 405
  } catch (e) {
    console.warn(`[stt]   could not reach the local Whisper server at ${base}: ${e.message}`)
    return false
  }
}

/** Whisper, locally, on OpenAI or on an Azure OpenAI deployment: the same call each way. */
async function whisper(api, file, model, detailed) {
  const diarized = /diarize/i.test(model)
  const jsonOnly = /gpt-/i.test(model) && !diarized
  const response_format = detailed ? (diarized ? 'diarized_json' : jsonOnly ? 'json' : 'verbose_json') : 'json'
  const request = format => api.audio.transcriptions.create({
    file: fs.createReadStream(file), model, response_format: format,
    // Name prompts can hallucinate on silence; keep using Azure phrase lists only.
  })
  try { return normaliseTranscription(await request(response_format)) }
  catch (error) {
    if (response_format !== 'json' && [400, 422].includes(error.status) && /format|support|parameter/i.test(error.message)) {
      console.warn('[stt] provider does not support speaker/timing output; retaining text with unknown speakers')
      return normaliseTranscription(await request('json'))
    }
    throw error
  }
}

/**
 * Azure AI Speech fast transcription: synchronous, takes WebM as-is, and the
 * audio stays in your Azure tenancy.
 */
async function azureSpeech(file, phrases = [], detailed = false) {
  const base = env.AZURE_SPEECH_ENDPOINT
    || `https://${env.AZURE_SPEECH_REGION}.api.cognitive.microsoft.com`
  const url = `${base.replace(/\/$/, '')}/speechtotext/transcriptions:transcribe?api-version=${AZURE_SPEECH_API_VERSION}`
  const locales = (env.AZURE_SPEECH_LOCALES || 'en-US').split(',').map(l => l.trim()).filter(Boolean)

  const audio = await readFile(file)
  const request = async diarization => {
    const form = new FormData()
    form.append('audio', new Blob([audio], { type: file.endsWith('.wav') ? 'audio/wav' : 'audio/webm' }), path.basename(file))
    form.append('definition', JSON.stringify({ locales,
      ...(phrases.length ? { phraseList: { phrases } } : {}),
      ...(diarization ? { diarization: { enabled: true, maxSpeakers: Math.max(2, Math.min(35, Math.floor(Number(env.AZURE_SPEECH_MAX_SPEAKERS) || 10))) } } : {}),
    }))
    return fetch(url, { method: 'POST', headers: { 'Ocp-Apim-Subscription-Key': env.AZURE_SPEECH_KEY }, body: form,
      signal: AbortSignal.timeout(180000) })
  }
  const diarization = detailed && env.SPEAKER_DIARIZATION !== 'false'
  let res = await request(diarization)
  if (!res.ok && diarization && [400, 422].includes(res.status)) {
    const reason = await res.text()
    if (!/diarization|not supported/i.test(reason)) throw new Error(`Azure Speech ${res.status}: ${reason.slice(0, 300)}`)
    console.warn('[stt] diarization unavailable; falling back to phrase timing and UI observations')
    res = await request(false)
  }
  if (!res.ok) throw new Error(`Azure Speech ${res.status}: ${(await res.text()).slice(0, 300)}`)
  return normaliseTranscription(await res.json(), 'azure-speech')
}

/**
 * Transcribe one segment file.
 * @param names words to expect: the bot's name and the people in the meeting
 * detailed=false keeps live conversation's string contract; true retains phrase timing.
 */
export async function transcribeSegment(file, { names = [], detailed = false } = {}) {
  const provider = transcribeProvider()
  if (!provider) return null

  const phrases = participantNames(names)
  let text
  if (provider === 'local-whisper') text = await whisper(await localWhisperClient(), file, whisperModel(), detailed)
  else if (provider === 'openai') text = await whisper(await openaiClient(), file, MODEL, detailed)
  else if (provider === 'azure-openai') text = await whisper(await azureOpenAIClient(), file, env.AZURE_OPENAI_TRANSCRIBE_DEPLOYMENT, detailed)
  else if (provider === 'azure-speech') text = await azureSpeech(file, phrases, detailed)

  return detailed ? (text || { text: '', phrases: [] }) : (text?.text || '')
}
