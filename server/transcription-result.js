/** A common shape without losing provider timestamps, words or local voice IDs. */
export function normaliseTranscription(body, provider = 'whisper') {
  if (typeof body === 'string') return { text: body.trim(), phrases: [] }
  const azure = provider === 'azure-speech'
  const source = azure ? body?.phrases : body?.segments
  const phrases = (Array.isArray(source) ? source : []).filter(p => p && typeof p === 'object').map(p => ({
    text: typeof p.text === 'string' ? p.text.trim() : '',
    startMs: azure ? p.offsetMilliseconds : Number.isFinite(p.start) ? Math.round(p.start * 1000) : null,
    endMs: azure ? Number.isFinite(p.offsetMilliseconds) && Number.isFinite(p.durationMilliseconds) ? p.offsetMilliseconds + p.durationMilliseconds : null
      : Number.isFinite(p.end) ? Math.round(p.end * 1000) : null,
    speakerId: typeof p.speaker === 'string' || Number.isFinite(p.speaker) ? String(p.speaker) : null,
  })).filter(p => p.text)
  const combined = Array.isArray(body?.combinedPhrases) ? body.combinedPhrases : []
  const text = (azure ? combined.map(p => typeof p?.text === 'string' ? p.text : '').join(' ') : typeof body?.text === 'string' ? body.text : '') || phrases.map(p => p.text).join(' ')
  return { text: text.trim(), phrases }
}
