// What a meeting costs to run, for the Settings page.
//
// Estimates, not a bill: list prices (USD, retail, no enterprise discount)
// looked up on 29 September 2026, times what one meeting-hour uses. Update
// PRICES_AS_OF and the numbers below when prices change; nothing else needs to.
//
// Usage per meeting-hour, measured on this bot:
//   - the transcript is about 12,500 tokens; notes come out at about 3,000
//     tokens including the model's reasoning
//   - the realtime voice model hears about 10 audio tokens a second of speech,
//     and at every pause (300-400 an hour) re-reads the conversation so far,
//     mostly at the cached rate

export const PRICES_AS_OF = '29 September 2026'

// Per meeting-hour, USD.
export const TRANSCRIBE_PER_HOUR = {
  'azure-speech': 0.36,          // fast transcription, $0.36/hour of audio
  'azure-openai': 0.36,          // Whisper, about $0.006/minute
  openai: 0.36,                  // Whisper, $0.006/minute
  'local-whisper': 0,            // this machine's own CPU
}

// Claude models, $ per 1M tokens in / out (Anthropic list price; the same on
// Microsoft Foundry). Notes cost = 12.5k in + 3k out per meeting-hour.
export const CLAUDE_MODELS = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', input: 4, output: 20, note: 'best notes for long meetings' },
  { id: 'claude-sonnet-5', label: 'Claude Sonnet 5', input: 2, output: 10, note: 'good notes, half the price' },
  { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', input: 1, output: 5, note: 'cheapest; thinner notes' },
]
const notesCost = (input, output) => (12500 * input + 3000 * output) / 1e6

export function notesPerHour(provider, { anthropicModel } = {}) {
  if (provider === 'anthropic') {
    const m = CLAUDE_MODELS.find(c => c.id === anthropicModel) || CLAUDE_MODELS[0]
    return notesCost(m.input, m.output)
  }
  if (provider === 'azure-openai' || provider === 'openai') return notesCost(4, 20)   // gpt-5.6-sol class
  return 0                                                                               // your own login, or Ollama
}

// Talking back, per meeting-hour.
//   realtime, whole meeting: 0.86 new audio + 2.00 cached re-reads + 0.29 decisions + 0.08 speech
//   realtime, last 5 minutes: the re-reads shrink to about 0.50
//   standard: each sentence of three or more words is transcribed and sent
//             to the notes model, a few hundred times an hour
export const TALK_PER_HOUR = { realtimeAll: 3.25, realtime5m: 1.65, standard: 2.4 }

// Answering costs nothing per hour on the person's own Claude account, or on
// their own computer.
export const FREE = new Set(['claude-cli', 'ollama'])

// Chrome in the call on Azure Container Apps: about 1 vCPU and 2 GiB.
export const BOT_COMPUTE_PER_HOUR = 0.2

export const WORKING_DAYS = 22

const round = n => Math.round(n * 100) / 100

/** A per-meeting-hour breakdown for the current choices. */
export function estimate({ transcription, summary, anthropicModel, talk, realtime, realtimeMemory, hosted = false }) {
  const parts = [
    { label: 'Transcript', perHour: TRANSCRIBE_PER_HOUR[transcription] ?? 0 },
    { label: 'Notes', perHour: notesPerHour(summary, { anthropicModel }) },
    { label: 'Talking back', perHour: !talk ? 0 : realtime ? (realtimeMemory === '5m' ? TALK_PER_HOUR.realtime5m : TALK_PER_HOUR.realtimeAll) : FREE.has(summary) ? 0 : TALK_PER_HOUR.standard },
    // Only when it runs in the cloud: on this computer, the bot is just Edge.
    ...(hosted ? [{ label: 'Bot in the call (compute)', perHour: BOT_COMPUTE_PER_HOUR }] : []),
  ].map(p => ({ ...p, perHour: round(p.perHour) }))
  return {
    pricesAsOf: PRICES_AS_OF,
    workingDays: WORKING_DAYS,
    parts,
    perHour: round(parts.reduce((sum, p) => sum + p.perHour, 0)),
  }
}

/** "≈ $0.36 per meeting-hour", or "Free" — the hint beside each option. */
export function hint(perHour) {
  if (!perHour) return 'Free to run'
  return `≈ $${perHour < 0.1 ? perHour.toFixed(2) : round(perHour).toFixed(2)} per meeting-hour`
}
