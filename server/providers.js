// Which provider does what, resolved from the environment.
//
// The rule is "add a key and it works": drop an Anthropic key in and Claude
// writes the summary, drop an OpenAI key in and GPT does, add both and each
// does the part it is better at. Azure OpenAI and Azure AI Speech slot in the
// same way for anyone who needs the audio to stay in their own tenancy, and a
// local Whisper server plus Ollama keep everything on this machine. With no
// keys at all, the Claude Code CLI on this machine will write the summary if
// it is installed and signed in. Nothing here is required — with none of them
// the server behaves as it always did, writing segments to disk.
//
// The asymmetry worth knowing: Claude has no speech-to-text, and neither does
// Ollama. Any route that is only one of those gets you summarisation with
// nothing to summarise. Transcription needs Whisper (local, OpenAI or Azure
// OpenAI) or Azure AI Speech.

import { spawn } from 'node:child_process'
import * as settings from './settings.js'
import { bundledWhisper } from './local-speech.js'
import { TRANSCRIBE_PER_HOUR, CLAUDE_MODELS, notesPerHour, hint } from './costs.js'

const env = process.env

export const hasAnthropic = Boolean(env.ANTHROPIC_API_KEY)
export const hasOpenAI = Boolean(env.OPENAI_API_KEY)

const hasAzureOpenAI = Boolean(env.AZURE_OPENAI_ENDPOINT && env.AZURE_OPENAI_API_KEY)
export const hasAzureOpenAITranscribe = hasAzureOpenAI && Boolean(env.AZURE_OPENAI_TRANSCRIBE_DEPLOYMENT)
export const hasAzureOpenAIChat = hasAzureOpenAI && Boolean(env.AZURE_OPENAI_CHAT_DEPLOYMENT)
export const hasAzureSpeech = Boolean(env.AZURE_SPEECH_KEY && (env.AZURE_SPEECH_REGION || env.AZURE_SPEECH_ENDPOINT))
// Local: built into the desktop app, or a Whisper server at an address
// (setting it is the opt-in). The built-in one wins when both are there.
export const hasLocalWhisper = bundledWhisper || Boolean(env.WHISPER_URL)

export const OLLAMA_URL = (env.OLLAMA_URL || 'http://localhost:11434').replace(/\/+$/, '')

/** The Ollama model to use: picked in the web app, else OLLAMA_MODEL. */
export function ollamaModel() {
  return settings.get().ollamaModel || env.OLLAMA_MODEL || ''
}

// English-only distil-small is quick enough on a CPU to keep up with a meeting.
export const WHISPER_MODELS = [
  { id: 'Systran/faster-distil-whisper-small.en', label: 'Small, English only — fastest' },
  { id: 'Systran/faster-whisper-small', label: 'Small, any language' },
  { id: 'Systran/faster-whisper-medium', label: 'Medium, any language — more accurate, slower' },
  { id: 'Systran/faster-whisper-large-v3', label: 'Large — most accurate, needs a strong computer' },
]

/** The local Whisper model: picked in the web app, else WHISPER_MODEL. */
export function whisperModel() {
  return settings.get().whisperModel || env.WHISPER_MODEL || WHISPER_MODELS[0].id
}

let cliProbe = null

function probe(shell) {
  return new Promise(resolve => {
    const p = spawn('claude', ['--version'], { stdio: 'ignore', shell })
    p.on('exit', code => resolve(code === 0))
    p.on('error', () => resolve(false))
  })
}

/**
 * Find the Claude Code CLI, and work out whether it needs a shell to run.
 *
 * A native install (`claude.exe`) spawns directly. An npm install puts a
 * `claude.cmd` shim on PATH, which Windows cannot execute without a shell — so
 * that is tried second rather than assumed, because passing an args array with
 * `shell: true` is deprecated in current Node and is only safe at all because
 * every argument we pass is a bare token.
 *
 * Probed once, then cached.
 */
export function claudeCli() {
  if (!cliProbe) {
    cliProbe = (async () => {
      if (await probe(false)) return { available: true, shell: false }
      if (process.platform === 'win32' && await probe(true)) return { available: true, shell: true }
      return { available: false, shell: false }
    })()
  }
  return cliProbe
}

/** Whether a Claude Code CLI is on PATH at all. */
export async function claudeCliAvailable() {
  return (await claudeCli()).available
}

// What the Settings page shows for each option, and what setting one up takes
// — written for whoever will pass the message on to the person who can.
const TRANSCRIBERS = {
  'local-whisper': {
    label: 'Whisper on this computer',
    detail: bundledWhisper ? 'Free, and built into Buddy. The audio never leaves this computer.' : 'Free. The audio never leaves this computer.',
    needs: 'Needs WHISPER_URL in server/.env and a Whisper server running (npm run whisper).',
  },
  openai: {
    label: 'OpenAI Whisper',
    detail: 'Quick and accurate. The audio is sent to OpenAI.',
    needs: 'Needs OPENAI_API_KEY in server/.env.',
  },
  'azure-openai': {
    label: 'Azure OpenAI Whisper',
    detail: 'The audio stays in your organisation’s Azure account.',
    needs: 'Needs AZURE_OPENAI_ENDPOINT, AZURE_OPENAI_API_KEY and AZURE_OPENAI_TRANSCRIBE_DEPLOYMENT in server/.env.',
  },
  'azure-speech': {
    label: 'Azure AI Speech',
    detail: 'The audio stays in your organisation’s Azure account.',
    needs: 'Needs AZURE_SPEECH_KEY and AZURE_SPEECH_REGION in server/.env.',
  },
}

const SUMMARISERS = {
  'claude-cli': {
    label: 'Claude — your Claude account',
    detail: 'Uses the Claude account signed in on this computer. No key needed.',
    needs: 'Needs Claude Code installed and signed in on this computer.',
  },
  anthropic: {
    label: 'Claude — API key',
    detail: 'Claude through the Anthropic API.',
    needs: 'Needs ANTHROPIC_API_KEY in server/.env.',
  },
  openai: {
    label: 'OpenAI GPT',
    detail: 'The transcript is sent to OpenAI.',
    needs: 'Needs OPENAI_API_KEY in server/.env.',
  },
  'azure-openai': {
    label: 'Azure OpenAI',
    detail: 'The transcript stays in your organisation’s Azure account.',
    needs: 'Needs AZURE_OPENAI_ENDPOINT, AZURE_OPENAI_API_KEY and AZURE_OPENAI_CHAT_DEPLOYMENT in server/.env.',
  },
  ollama: {
    label: 'Ollama on this computer',
    detail: 'Free, and nothing leaves this computer. Small models miss things; 8B or larger is better.',
    needs: 'Needs Ollama running on this computer with at least one model.',
  },
}

async function summaryAvailability() {
  return {
    anthropic: hasAnthropic,
    openai: hasOpenAI,
    'azure-openai': hasAzureOpenAIChat,
    'claude-cli': await claudeCliAvailable(),
    ollama: Boolean(ollamaModel()),
  }
}

function transcribeAvailability() {
  return {
    'local-whisper': hasLocalWhisper,
    openai: hasOpenAI,
    'azure-openai': hasAzureOpenAITranscribe,
    'azure-speech': hasAzureSpeech,
  }
}

/**
 * The choice to honour. A choice made in the web app wins over .env; if that
 * service has since been taken out of .env, fall back to automatic rather
 * than silently switching the job off. An .env choice that is not set up
 * switches it off, as it always did — whoever wrote it can read the banner.
 */
function choose(chosenInApp, chosenInEnv, available) {
  if (chosenInApp && available[chosenInApp]) return chosenInApp
  const forced = (chosenInEnv || '').toLowerCase()
  if (forced === 'none') return null
  if (forced) return available[forced] ? forced : null
  return Object.keys(available).find(name => available[name]) ?? null
}

/**
 * Who writes the summary.
 *
 * Auto order is Anthropic, OpenAI, Azure OpenAI, the local CLI, then Ollama.
 * A key comes first because this server is meant to end up somewhere the CLI
 * and your login do not exist; the CLI is the local convenience, not the
 * deployment story. Ollama is last because a model small enough to run on a
 * laptop writes noticeably thinner notes. The web app's choice, then
 * SUMMARY_PROVIDER, override all of it.
 */
export async function summaryProvider() {
  return (await summaryProviders())[0] ?? null
}

/**
 * Every provider able to write the summary, preferred first. If the first one
 * fails at the end of a meeting — an expired login, Ollama not running — the
 * next is tried rather than leaving the meeting with no notes. Switched off
 * in the web app, or with SUMMARY_FALLBACK=none.
 */
export async function summaryProviders() {
  const available = await summaryAvailability()
  const preferred = choose(settings.get().summary, env.SUMMARY_PROVIDER, available)
  if (!preferred) return []
  const chosenFallback = settings.get().fallback
  const fallback = chosenFallback ?? (env.SUMMARY_FALLBACK || '').toLowerCase() !== 'none'
  const rest = fallback ? Object.keys(available).filter(n => available[n] && n !== preferred) : []
  return [preferred, ...rest]
}

/**
 * Who turns audio into text: a local Whisper server, Whisper on OpenAI or
 * Azure OpenAI, or Azure AI Speech. Local comes first: it is free, the audio
 * never leaves the machine, and nobody runs one by accident. The web app's
 * choice, then TRANSCRIBE_PROVIDER, pick one when several are set.
 */
export function transcribeProvider() {
  return choose(settings.get().transcription, env.TRANSCRIBE_PROVIDER, transcribeAvailability())
}

async function reachable(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2000) })
    return res.ok ? res : null
  } catch {
    return null
  }
}

/** Models installed in Ollama, or null when Ollama is not running. */
export async function ollamaModels() {
  const res = await reachable(`${OLLAMA_URL}/api/tags`)
  if (!res) return null
  const body = await res.json().catch(() => ({}))
  // A "-cloud" model is only a name here: Ollama forwards it to its own
  // servers, so the transcript leaves this machine after all.
  return (body.models || []).map(m => ({
    id: m.name,
    size: m.details?.parameter_size || '',
    cloud: Boolean(m.remote_host),
  }))
}

/**
 * Everything the Settings page needs: each option, whether it can be used,
 * and why not. The local services are checked live, because "configured but
 * not running" is the likeliest problem and the least obvious one.
 */
export async function catalog() {
  const [available, models, whisperUp] = await Promise.all([
    summaryAvailability(),
    ollamaModels(),
    // The built-in Whisper starts when it is first needed: nothing to check.
    bundledWhisper ? true : hasLocalWhisper ? reachable(`${env.WHISPER_URL.replace(/\/+$/, '').replace(/\/v1$/, '')}/v1/models`) : null,
  ])
  // Ollama counts as set up whenever it is running with a model, even before
  // one has been picked: picking one is what this page is for.
  available.ollama = Boolean(models?.length)
  const transcribeAvail = transcribeAvailability()
  const s = settings.get()

  const describe = (catalogue, avail, warnings, cost) => Object.entries(catalogue).map(([id, info]) => ({
    id, ...info, available: Boolean(avail[id]), warning: avail[id] ? warnings[id] : undefined, cost: cost(id),
  }))
  const anthropicModel = s.anthropicModel || env.ANTHROPIC_MODEL || CLAUDE_MODELS[0].id

  return {
    transcription: {
      chosen: s.transcription || null,
      using: transcribeProvider(),
      options: describe(TRANSCRIBERS, transcribeAvail, {
        'local-whisper': whisperUp ? undefined : `The Whisper server at ${env.WHISPER_URL} isn’t answering. Start it with npm run whisper.`,
      }, id => hint(TRANSCRIBE_PER_HOUR[id])),
      whisperModel: bundledWhisper ? 'small.en' : whisperModel(),
      whisperModels: bundledWhisper ? [] : WHISPER_MODELS,
    },
    summary: {
      chosen: s.summary || null,
      using: await summaryProvider(),
      fallback: s.fallback ?? (env.SUMMARY_FALLBACK || '').toLowerCase() !== 'none',
      options: describe(SUMMARISERS, available, {}, id =>
        id === 'claude-cli' ? 'Your own Claude subscription: fine for trying it out, not for a paid service'
          : hint(notesPerHour(id, { anthropicModel }))),
      anthropicModel,
      claudeModels: CLAUDE_MODELS.map(m => ({ ...m, cost: hint(notesPerHour('anthropic', { anthropicModel: m.id })) })),
      ollamaModel: ollamaModel(),
      ollamaModels: models || [],
    },
  }
}

/** What is switched on, for the startup banner and the web app. */
export async function setup() {
  return { transcription: transcribeProvider(), summary: await summaryProvider() }
}

/** One line at startup so it is obvious what is switched on, before a meeting. */
export async function describeSetup() {
  const { transcription: stt, summary: sum } = await setup()
  const lines = []

  lines.push(stt
    ? `  transcription: ${stt}${stt === 'local-whisper' ? (bundledWhisper ? ' (built in: Whisper small, English)' : ` (${env.WHISPER_URL}, ${whisperModel()})`) : ''}`
    : '  transcription: off — no speech-to-text key, segments are saved but not transcribed')

  lines.push(sum
    ? `  summary:       ${sum}${{
      'claude-cli': ' (your Claude Code login on this machine)',
      ollama: ` (${ollamaModel()})`,
    }[sum] ?? ''}`
    : '  summary:       off — set a model key in .env, or sign in to the Claude Code CLI')

  const fallbacks = (await summaryProviders()).slice(1)
  if (fallbacks.length) lines.push(`  if that fails:  ${fallbacks.join(', then ')}`)

  if (sum && !stt) {
    lines.push('  NOTE: a summary needs a transcript. Claude and Ollama cannot read audio,')
    lines.push('        so without an STT provider there will be nothing to summarise.')
  }
  lines.push('  choose services in the web app under Settings')
  return lines.join('\n')
}
