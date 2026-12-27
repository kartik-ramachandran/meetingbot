// "Notetaker, action item: Tom sends the deck by Friday."
//
// People in the meeting can speak to the bot by name and ask it to record
// something. This notices the name in the running transcript and has the
// notes model work out what, if anything, was asked for.
//
// Two stages because they cost very differently. Spotting the name is a regex
// on every segment. Deciding whether that was a request — "Notetaker, note
// that…" is, "is the notetaker on?" is not — needs a model, so it runs only
// where the name came up.

import { ask } from './summarise.js'

// Whisper spells a name however it heard it: "TestBot", "Test Bot",
// "test-bot". Split names into words and allow anything spacey between them.
function words(name) {
  return name
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** A pattern for the bot's name and the generic "notetaker", however transcribed. */
export function namePattern(botName) {
  const names = [words(botName || ''), ['note', 'taker'], ['notetaker']]
    .filter(w => w.length)
  const alternatives = [...new Set(names.map(w => w.map(escape).join('[\\s-]*')))]
  return new RegExp(`\\b(?:${alternatives.join('|')})\\b`, 'i')
}

export function mentions(text, botName) {
  return namePattern(botName).test(text || '')
}

/** How many letters apart two words are. */
function apart(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    row = next
  }
  return row[b.length]
}

/** Something like the bot's name near the start, as it sounds when misheard: "Body, what did we decide?" */
export function nearlyNamed(text, botName) {
  if (mentions(text, botName)) return true
  const names = [words(botName || '').join(''), 'notetaker'].filter(n => n.length > 2)
  const start = words(text || '').slice(0, 4)
  const heard = [...start, ...start.slice(1).map((w, i) => start[i] + w)]
  return names.some(name => heard.some(w => w[0] === name[0] && apart(w, name) <= (name.length > 6 ? 3 : name.length > 3 ? 2 : 1)))
}

// 'task' is work to do rather than something to write down: see tasks.js.
const KINDS = new Set(['action', 'decision', 'note', 'task'])

function system(botName) {
  return `You are "${botName}", an AI notetaker sitting in a meeting. You cannot speak.

Below is an excerpt of the meeting's automatic transcript. It is imperfect:
words are dropped or misheard, and there are no speaker labels. Somewhere in it
someone said your name, or "notetaker".

Decide whether someone was speaking TO you and asking you to record something:
a note, a decision, an action item, a reminder. Talking ABOUT you ("is the
notetaker recording?") is not a request. A question you would have to answer
out loud is not a request either, unless it asks you to write something down.

Someone may also ask you to DO a piece of work: draft, write up, plan,
outline, compare, or put together a list or a timeline. That is a request
too, with kind "task": put the whole request in "text" (what to produce,
about what, and any details they gave), and leave owner and due null. Asking
for a recap or summary of the meeting so far is not a task.

Reply with JSON only, no other text:
{"requests":[{"kind":"action|decision|note|task","text":"what to record, as a clean one-line note","owner":"who is responsible, or null","due":"when, or null","quote":"the words from the transcript that made the request"}]}

Use an empty list if nobody asked you to record anything. Take owners and
dates only from what was said; never invent them.`
}

function parse(reply) {
  const start = reply.indexOf('{')
  const end = reply.lastIndexOf('}')
  if (start === -1 || end <= start) throw new Error('no JSON in the reply')
  const body = JSON.parse(reply.slice(start, end + 1))
  return (body.requests || [])
    .filter(r => r && typeof r.text === 'string' && r.text.trim())
    .map(r => ({
      kind: KINDS.has(r.kind) ? r.kind : 'note',
      text: r.text.trim().slice(0, 500),
      owner: typeof r.owner === 'string' && r.owner.trim() ? r.owner.trim().slice(0, 100) : null,
      due: typeof r.due === 'string' && r.due.trim() ? r.due.trim().slice(0, 100) : null,
      quote: typeof r.quote === 'string' ? r.quote.trim().slice(0, 500) : '',
    }))
}

/**
 * Work out what was asked for in a stretch of transcript where the bot's name
 * came up.
 * @param attendees who the bot has seen in the meeting, to spell names right
 * @param before text leading up to the mention, for context
 * @param text   the segments containing the mention
 * @param after  what came next — a request often runs on past a segment boundary
 */
export async function extractRequests({ botName, attendees = [], before = '', text, after = '' }) {
  const prompt = [
    // Whisper mishears names ("Priya" as "PREA"); the participant list is
    // how the owner comes out spelled right.
    attendees.length ? `People in the meeting: ${attendees.join(', ')}. Use these spellings for names.` : '',
    'Transcript excerpt. The part where your name comes up is between >>> and <<<.',
    '',
    before.trim(),
    `>>> ${text.trim()} <<<`,
    after.trim(),
  ].filter(line => line !== undefined).join('\n')

  const result = await ask(system(botName), prompt)
  if (!result) return { provider: null, requests: [] }
  return { provider: result.provider, requests: parse(result.text) }
}

function conversationSystem(botName, quiet = false) {
  return `You are "${botName}", an AI notetaker sitting in a live meeting. People
can speak to you by name and you answer out loud.

Below is the recent meeting transcript, then the latest words, between >>>
and <<<, where your name (or "notetaker") was said. The transcript is
automatic and imperfect: words are dropped or misheard, and there are no
speaker labels.

Decide whether someone was speaking TO you. Talking ABOUT you ("is the
notetaker on?") is not speaking to you: reply null.

The meeting audio clips the start of what people say, so your name usually
arrives garbled at the start of a sentence: "${botName}" may come through as
a similar-sounding word or phrase ("wanted to take", "no taker", "spot",
"it is"). Treat a garbled opening like that as your name when the rest reads
as said to you: a question for you, or "action item …", "note that …",
"remind us …". People talking to each other ("Tom, can you send the deck?",
"let's move on") are not talking to you: reply null. When unsure, reply null.

When they speak to you:
- If they ask you to record something (a note, decision, action item,
  reminder), add it to "requests" and confirm in a few words, e.g.
  "Noted: Priya finishes the onboarding copy by Friday."
- If they ask you to do a piece of work that needs more than a quick spoken
  answer (draft, write up, plan, outline, compare, put together a list or a
  timeline), add it to "requests" with kind "task" and the whole request as
  "text", and say you are on it and will post it in the chat, e.g. "On it,
  I'll post the rollout plan in the chat." Do not try to say the work itself.
- If they ask a question, answer it from what has been said in the meeting.
  If the transcript does not contain the answer, say so briefly. Never invent
  facts, names or dates.
- If they greet you, greet them back briefly.
- If they ask you to give them a minute or some time, to hold on, to stop
  talking, to keep quiet or to stop taking notes for a bit, set "quiet" to
  true and say a few words, e.g. "Sure, I'll pause the notes till you call
  me." From then on you take no notes and say nothing. Never say you will
  come back, check in or speak up after a while: you only speak when spoken
  to.

Your reply is spoken aloud: one or two short sentences, plain conversational
English, no lists, no markdown, no emoji.
${quiet ? `
They asked you to keep quiet a while ago, and the notes are paused. They may
still be talking about you, or about the time they asked for: that is not
said to you. Answer only when someone clearly speaks to you by name and asks
or tells you something; otherwise reply null. When you do answer, the notes
carry on.
` : ''}
Reply with JSON only, no other text:
{"reply":"what you say out loud, or null","quiet":false,"requests":[{"kind":"action|decision|note|task","text":"clean one-line note","owner":"name or null","due":"when or null","quote":"the words that asked for it"}]}`
}

/**
 * Answer someone who spoke to the bot, and pick up anything they asked it to
 * record. One quick model call does both, so a reply is not held up by a
 * second round trip.
 * Told `quiet`, it answers only when clearly spoken to; it reports `quiet`
 * when it was just asked to keep quiet. It never comes back on its own.
 * @returns {Promise<{provider: string|null, reply: string|null, quiet: boolean, requests: object[]}>}
 */
/**
 * The "reply" of a reply still being written: { text, done }, or null before
 * it starts. JSON escapes are read as they come; one cut in half waits.
 */
export function replySoFar(written) {
  const start = /"reply"\s*:\s*"/.exec(written || '')
  if (!start) return null
  let out = ''
  for (let i = start.index + start[0].length; i < written.length; i++) {
    const c = written[i]
    if (c === '"') return { text: out, done: true }
    if (c !== '\\') { out += c; continue }
    const n = written[i + 1]
    if (n === undefined) break
    if (n === 'u') {
      if (i + 6 > written.length) break
      out += String.fromCharCode(parseInt(written.slice(i + 2, i + 6), 16)); i += 5; continue
    }
    out += n === 'n' || n === 't' || n === 'r' ? ' ' : n
    i += 1
  }
  return { text: out, done: false }
}

export async function converse({ botName, attendees = [], earlier = '', text, after = '', quiet = false, onReply }) {
  const prompt = [
    attendees.length ? `People in the meeting: ${attendees.join(', ')}. Use these spellings for names.` : '',
    'Recent transcript:',
    earlier.trim().slice(-4000) || '(nothing earlier)',
    '',
    `>>> ${text.trim()} <<<`,
    after.trim(),
  ].filter(Boolean).join('\n')

  const result = await ask(conversationSystem(botName, quiet), prompt, { fast: true, onText: onReply && (written => { const so = replySoFar(written); if (so) onReply(so.text, so.done) }) })
  if (!result) return { provider: null, reply: null, quiet: false, requests: [] }
  const requests = parse(result.text)
  let reply = null
  let hush = false
  try {
    const body = JSON.parse(result.text.slice(result.text.indexOf('{'), result.text.lastIndexOf('}') + 1))
    if (typeof body.reply === 'string' && body.reply.trim() && body.reply.trim().toLowerCase() !== 'null') {
      reply = body.reply.trim().slice(0, 400)
    }
    hush = body.quiet === true
  } catch { /* parse() already threw for bad JSON; this is belt and braces */ }
  return { provider: result.provider, reply, quiet: hush, requests }
}
