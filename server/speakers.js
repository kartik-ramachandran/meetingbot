export function participantNames(values) {
  if (!Array.isArray(values)) return []
  return [...new Set(values.map(p => typeof p === 'string' ? p : p?.name)
    .filter(v => typeof v === 'string').map(v => v.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 120))
    .filter(v => v && /\p{L}/u.test(v)))].slice(0, 100)
}

/** Validate optional metadata separately: a bad UI observation must not lose audio. */
export function normaliseSpeechContext(value) {
  if (!value || !Number.isFinite(value.startMs) || !Number.isFinite(value.endMs)
    || value.startMs < 0 || value.endMs <= value.startMs || value.endMs - value.startMs > 300000) return null
  const timeline = (Array.isArray(value.timeline) ? value.timeline : []).slice(0, 2000)
    .filter(s => Number.isFinite(s?.atMs) && s.atMs >= value.startMs - 2000 && s.atMs <= value.endMs + 2000)
    .map(s => ({ atMs: s.atMs, available: s.available === true,
      speakers: participantNames(s.speakers), ambiguous: Array.isArray(s.speakers) && new Set(s.speakers).size !== s.speakers.length }))
    .sort((a, b) => a.atMs - b.atMs)
  return { startMs: value.startMs, endMs: value.endMs, timeline,
    recordingStartedAt: typeof value.recordingStartedAt === 'string' && Number.isFinite(Date.parse(value.recordingStartedAt)) ? value.recordingStartedAt : null,
    participantNames: participantNames(value.participantNames) }
}

// How the meeting shows who is talking: the highlight comes on a moment after
// someone starts and stays on for a second or so after they stop. So look at
// the phrase itself and just after it, never before: what is lit there is
// usually the last person still fading out.
const TAIL_MS = 500

// About how long something takes to say. Whisper often stretches a few words
// over ten seconds of silence, which is no reason to doubt who said them.
const speakingTime = text => Math.max(1000, (text || '').length * 80)

function matchTimeline(start, end, context, text) {
  const unnamed = attribution => ({ speaker: null, attribution })
  if (!context || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) return unnamed('unknown')
  const length = end - start, to = Math.min(context.endMs, end + TAIL_MS)
  let seen = 0, sameName = false
  const lit = new Map(), alone = new Map()   // name -> ms highlighted; ms as the only one highlighted
  const add = (map, name, ms) => map.set(name, (map.get(name) || 0) + ms)
  for (let i = 0; i < context.timeline.length; i++) {
    const sample = context.timeline[i]
    // A look covers until the next one, up to 2 s: looks come slower on a busy computer.
    const stop = Math.min(context.timeline[i + 1]?.atMs ?? sample.atMs + 600, sample.atMs + 2000)
    const duration = Math.max(0, Math.min(to, stop) - Math.max(start, sample.atMs))
    if (!duration || !sample.available) continue
    seen += duration
    if (sample.ambiguous) sameName = true
    for (const name of sample.speakers) add(lit, name, duration)
    if (sample.speakers.length === 1) add(alone, sample.speakers[0], duration)
  }
  // Two people with the same name lit at once: no telling which.
  if (sameName) return unnamed('overlap')
  if (!lit.size || seen < length / 2) return unnamed('unknown')
  const ranked = [...alone].sort((x, y) => y[1] - x[1])
  if (!ranked.length) return unnamed('overlap')
  const [name, solo] = ranked[0]
  if ((ranked[1]?.[1] || 0) > solo / 3) return unnamed('speaker-change')
  // With nobody else lit at all, less will do: people pause mid-sentence.
  const total = lit.get(name)
  if (lit.size > 1 && solo < total / 2) return unnamed('overlap')
  if (lit.size === 1 ? total / Math.min(length, speakingTime(text)) < 0.4 : total / length < 0.6) return unnamed('unknown')
  return { speaker: name, attribution: 'meeting-ui' }
}

/** Voice IDs are local to one transcription request, never meeting-wide identities. */
export function attributeTranscript(result, context, segment) {
  const phrases = result.phrases?.length ? result.phrases : [{ text: result.text, startMs: null, endMs: null }]
  const rows = phrases.filter(p => p.text?.trim()).map(p => {
    const timed = Number.isFinite(p.startMs) && Number.isFinite(p.endMs) && p.endMs > p.startMs
      && context && p.startMs >= 0 && p.endMs <= context.endMs - context.startMs + 500
    const startMs = timed ? context.startMs + p.startMs : null
    const endMs = timed ? Math.min(context.endMs, context.startMs + p.endMs) : null
    return { text: p.text.trim(), startMs, endMs, segment, speakerId: p.speakerId == null ? null : `${segment}:${p.speakerId}`,
      ...matchTimeline(startMs, endMs, context, p.text) }
  })
  // Distinct voices occupying the same interval are not safe to name from one tile.
  for (const row of rows) {
    if (row.startMs == null) continue
    if (rows.some(other => other !== row && other.startMs != null && other.speakerId !== row.speakerId
      && other.speakerId && row.speakerId && Math.min(row.endMs, other.endMs) - Math.max(row.startMs, other.startMs) > 100)) {
      row.speaker = null; row.attribution = 'overlap'
    }
  }
  const anchors = new Map()
  for (const row of rows) if (row.speakerId && row.speaker) {
    const names = anchors.get(row.speakerId) || new Map()
    names.set(row.speaker, (names.get(row.speaker) || 0) + row.endMs - row.startMs)
    anchors.set(row.speakerId, names)
  }
  for (const row of rows) {
    const names = anchors.get(row.speakerId)
    if (names?.size > 1) { row.speaker = null; row.attribution = 'conflicting-evidence'; continue }
    if (row.attribution !== 'unknown' || row.startMs == null || names?.size !== 1) continue
    const [name, duration] = [...names][0]
    // Require a substantial unambiguous anchor, and no other voice mapped to it.
    if (duration >= 3000 && ![...anchors].some(([id, group]) => id !== row.speakerId && group.has(name))) {
      row.speaker = name; row.attribution = 'voice-match'
    }
  }
  return rows
}

/**
 * Everyone the bot has seen in the meeting, but for itself, is one person:
 * whatever was said is theirs. Teams often shows no "is speaking" highlight in
 * a one-to-one call, so this is the common case that matching cannot name.
 * Never with two or more people, and never over overlapping voices.
 */
export function nameTheOnlyPerson(rows, people, botNames = []) {
  const bots = new Set(botNames.filter(Boolean).map(n => n.toLowerCase()))
  const others = [...new Set(participantNames(people))].filter(n => !bots.has(n.toLowerCase()))
  if (others.length !== 1) return rows
  for (const row of rows) {
    if (row.speaker || row.attribution === 'overlap') continue
    row.speaker = others[0]
    row.attribution = 'only-person'
  }
  return rows
}

export function transcriptLine(row) {
  const seconds = row.startMs == null ? null : Math.floor(row.startMs / 1000)
  const time = seconds == null ? 'time unavailable' : [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(v => String(v).padStart(2, '0')).join(':')
  return `[${time}] ${row.speaker || 'Unknown speaker'}${row.attribution === 'overlap' ? ' (overlapping speech)' : ''}: ${row.text}`
}
