// Transcript -> the thing people actually wanted.
//
// The transcript is raw material; decisions, action items and owners are the
// output. Any of the routes can do this — whichever key is set, or the
// Claude Code CLI already signed in on this machine — so the prompt lives here
// once and the call shapes are the only difference.

import { spawn } from 'node:child_process'
import { summaryProviders, claudeCli, ollamaModel, OLLAMA_URL } from './providers.js'
import * as settings from './settings.js'

const ANTHROPIC_MODEL = process.env.ANTHROPIC_MODEL || 'claude-opus-5'
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-4o'
// The CLI takes an alias rather than a full model id.
const CLI_MODEL = process.env.CLAUDE_CLI_MODEL || 'opus'
const CLI_TIMEOUT_MS = Number(process.env.CLAUDE_CLI_TIMEOUT_MS || 180_000)

// Spoken replies in a live meeting need an answer in seconds, not a considered
// summary, so they use each provider's quicker model.
const FAST = {
  anthropic: process.env.ANTHROPIC_FAST_MODEL || 'claude-haiku-4-5',
  openai: process.env.OPENAI_FAST_MODEL || 'gpt-4o-mini',
  cli: process.env.CLAUDE_CLI_FAST_MODEL || 'haiku',
}

const SYSTEM = `You are summarising the transcript of a meeting that was recorded by a notetaker bot.

The transcript is stitched from short audio segments and is imperfect: expect
dropped words and misheard names. Timestamped speaker labels are inferred from
meeting activity and audio, not verified identities. Unknown speaker and overlapping
speech must remain unattributed. A separate participant list can help resolve
spellings but cannot establish who said something. Do not invent an action owner
or assign an unnamed "I will" commitment to someone from the participant list.

Write the notes as markdown with these sections, in this order, omitting any
that have no content rather than padding them:

## Summary
Two or three sentences on what the meeting was about and where it landed.

## Attendees
The people in the meeting, comma-separated, from the participant list (never
the notetaker itself).

## Topics
The discussion split by subject, so each part can be filed against its
project, in the order discussed. One bullet per subject, written as:
- **Topic name**: two to four sentences on what was said, naming who said,
  explained, proposed or asked what ("Andrew explained that…", "Kartik
  suggested…") where the transcript names the speaker, with the facts, figures
  and reasoning that matter.
A meeting about one thing has one topic.

## Decisions
What was actually decided. Not what was discussed — what was settled.

## Action items
One line each, as: **Owner**: the action — due <date>
The due date is a calendar date, worked out from the meeting date when people
said things like "by Friday", "next week" or "in two weeks" (for example "due
Friday 16 October 2026"). A weekday means the next one after the meeting: "by
Friday" said on a Friday is the following Friday. If no time frame was given,
write "no date given".
If nobody took it on, the owner is "Owner not stated"; never guess an owner.

## Open questions
Anything left unresolved that someone will need to pick up.

## What was shown
Only when screens were shared: one line per thing shown (a deck, a document,
a dashboard), with the figures or points on it that matter to the meeting.

Be concise and concrete. If the transcript is too short or too garbled to
support a section, say so plainly instead of filling it in.`

/** "Thursday 2 October 2026", in the time zone the notes are for. */
function meetingDate(at) {
  const date = at ? new Date(at) : new Date()
  const timeZone = process.env.NOTES_TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone
  const day = date.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone })
  return `${day} (time zone ${timeZone})`
}

function userPrompt(transcript, participants, requested, chat, screens, when) {
  const who = `The meeting was on ${meetingDate(when)}; work out due dates from this.\n\n`
    + (participants?.length ? `Participants seen during the meeting: ${participants.join(', ')}\n\n` : '')
  // Things people said straight to the notetaker ("Notetaker, action item:
  // ..."). They asked for these by name, so they must not get lost in the
  // summarising the way a passing remark might.
  const asked = requested?.length
    ? 'During the meeting, attendees spoke to the notetaker directly and asked it to record the items below. '
      + 'Include every one of them, under the section it belongs in, and mark each with "(requested)":\n'
      + requested.map(r => `- [${r.kind}] ${r.text}${r.owner ? ` — owner: ${r.owner}` : ''}${r.due ? ` — due: ${r.due}` : ''}`).join('\n')
      + '\n\n'
    : ''
  // The meeting's Teams chat, when someone imported it: links, decisions and
  // questions often land there rather than being said out loud.
  const chatLines = (chat?.messages || []).map(m =>
    `[${new Date(m.at).toISOString().slice(11, 16)}] ${m.from}: ${m.text.replace(/\s+/g, ' ')}`)
  let chatText = chatLines.join('\n')
  if (chatText.length > 30000) chatText = '…\n' + chatText.slice(-30000)
  const chatPart = chatText
    ? `The meeting's chat (times UTC). Use it alongside the transcript: treat decisions, action items and questions written there the same as spoken ones:\n${chatText}\n\n`
    : ''
  // What was shown on screen, read from pictures of the shared screen as it
  // changed: slides, documents, figures that were pointed at but not read out.
  let shown = (screens || []).filter(s => s.text).map(s =>
    `[${new Date(s.at).toISOString().slice(11, 16)}] ${s.text.replace(/\s+/g, ' ')}`).join('\n')
  if (shown.length > 20000) shown = '…\n' + shown.slice(-20000)
  const shownPart = shown
    ? `What was shown on screen during the meeting (times UTC), read from pictures of the shared screen. Use it with the transcript, and fill the "What was shown" section from it:\n${shown}\n\n`
    : ''
  return `${who}${asked}${chatPart}${shownPart}Transcript:\n\n${transcript}`
}

async function summariseWithClaude(system, prompt, { fast = false } = {}) {
  const { default: Anthropic } = await import('@anthropic-ai/sdk')
  const client = new Anthropic()

  // Streaming because the transcript can be long and a non-streaming request
  // with a big max_tokens risks an HTTP timeout.
  const stream = client.beta.messages.stream({
    model: fast ? FAST.anthropic : (settings.get().anthropicModel || ANTHROPIC_MODEL),
    max_tokens: fast ? 1000 : 16000,
    // If a safety classifier declines the request, the API re-runs it on a
    // fallback model in the same call rather than returning nothing. Drop
    // these two lines if you would rather see the refusal.
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    ...(fast ? {} : { thinking: { type: 'adaptive' } }),
    // Summarising is routine work; 'high' is the default and costs more than
    // this task needs. Raise it if the summaries come back shallow.
    output_config: { effort: 'medium' },
    system,
    messages: [{ role: 'user', content: prompt }],
  })

  const message = await stream.finalMessage()

  if (message.stop_reason === 'refusal') {
    throw new Error(`the model declined this request (${message.stop_details?.category ?? 'no category'})`)
  }

  return message.content
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
    .trim()
}

async function summariseWithOpenAI(system, prompt, { fast = false } = {}) {
  const { default: OpenAI } = await import('openai')
  const client = new OpenAI()

  const response = await client.chat.completions.create({
    model: fast ? FAST.openai : OPENAI_MODEL,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: prompt },
    ],
  })

  return (response.choices[0]?.message?.content ?? '').trim()
}

/**
 * Summarise with a model running in Ollama on this machine. Nothing leaves it.
 *
 * Two things that bite otherwise. Ollama's default context window is a few
 * thousand tokens and it drops the start of anything longer without a word,
 * so a long meeting would be summarised from its last ten minutes; num_ctx is
 * raised to fit. And on a CPU the reply can take minutes to begin, longer than
 * fetch waits for headers, so the answer is streamed.
 */
async function summariseWithOllama(system, prompt, { fast = false } = {}) {
  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: ollamaModel(),
      stream: true,
      options: { num_ctx: Number(process.env.OLLAMA_NUM_CTX || 32768) },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: prompt },
      ],
    }),
  })
  if (!res.ok) throw new Error(`Ollama ${res.status}: ${(await res.text()).slice(0, 300)}`)

  // Newline-delimited JSON, one fragment of the reply per line.
  let text = ''
  let pending = ''
  const decoder = new TextDecoder()
  for await (const chunk of res.body) {
    pending += decoder.decode(chunk, { stream: true })
    const lines = pending.split('\n')
    pending = lines.pop()
    for (const line of lines) {
      if (!line.trim()) continue
      const part = JSON.parse(line)
      if (part.error) throw new Error(`Ollama: ${part.error}`)
      text += part.message?.content ?? ''
    }
  }
  // Reasoning models (qwen3, deepseek-r1) put their working in the reply.
  return text.replace(/<think>[\s\S]*?<\/think>/g, '').trim()
}

let azureClient = null
// Whether this deployment accepts reasoning_effort; learned on first use.
let azureReasons = true

async function summariseWithAzureOpenAI(system, prompt, { fast = false } = {}) {
  const deployment = process.env.AZURE_OPENAI_CHAT_DEPLOYMENT
  if (!azureClient) {
    const { AzureOpenAI } = await import('openai')
    // One client, reused, so a spoken reply does not pay for a new connection.
    azureClient = new AzureOpenAI({
      endpoint: process.env.AZURE_OPENAI_ENDPOINT,
      apiKey: process.env.AZURE_OPENAI_API_KEY,
      // reasoning_effort needs a 2025 API version.
      apiVersion: process.env.AZURE_OPENAI_API_VERSION || '2025-04-01-preview',
      deployment,
    })
  }
  const request = {
    model: deployment,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: prompt },
    ],
  }
  // A spoken reply needs no deliberation: with reasoning off, gpt-5.6-sol's
  // first words arrive in about a second instead of nearly two.
  const call = (withReasoning) => azureClient.chat.completions.create(
    fast && withReasoning ? { ...request, reasoning_effort: 'none' } : request)

  let response
  try {
    response = await call(azureReasons)
  } catch (e) {
    // Models without reasoning (gpt-4o) reject the parameter; stop sending it.
    if (!(fast && azureReasons && /reasoning_effort/i.test(e.message))) throw e
    azureReasons = false
    response = await call(false)
  }
  return (response.choices[0]?.message?.content ?? '').trim()
}

/**
 * Summarise through the Claude Code CLI, using whatever login is already on
 * this machine. No API key involved.
 *
 * Worth being clear-eyed about: this spawns a full coding agent to do a text
 * transformation. It is the right tool when you are testing locally and have
 * not got a key, and the wrong one in a container — `claude` will not be
 * installed there and your login certainly will not be. It is also slower than
 * the API by a wide margin.
 *
 * The prompt goes over stdin rather than argv: transcripts are long, Windows
 * has a command-line length limit, and quoting a meeting's worth of text
 * through a shell is a bug waiting to happen. Everything on argv is a bare
 * token, which is what keeps this safe on the npm-shim path where a shell is
 * unavoidable — see claudeCli() for when that applies.
 */
// Claude Code takes over a second to start. When Buddy may be about to answer
// someone out loud, one is started ahead (warmCli) and left waiting for its
// question; it goes after two idle minutes.
let spare = null

function quickArgs() {
  return ['--print', '--model', FAST.cli, '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--include-partial-messages', '--restricted', '--permission-prompts', 'none', '--strict-mcp-config', '--no-session-persistence']
}

/** Have a quick Claude Code started and waiting. Cheap to call often. */
export async function warmCli() {
  if (spare && spare.child.exitCode === null && !spare.child.killed) {
    spare.timer.refresh()
    return
  }
  const { available, shell } = await claudeCli()
  if (!available || (settings.get().summary && settings.get().summary !== 'claude-cli')) return
  const child = spawn('claude', quickArgs(), { stdio: ['pipe', 'pipe', 'pipe'], shell, windowsHide: true })
  child.on('error', () => {})
  child.stdin.on('error', () => {})
  const timer = setTimeout(() => { child.kill(); if (spare?.child === child) spare = null }, 120_000)
  timer.unref?.()
  spare = { child, timer }
}

/**
 * One quick answer, read as it is written: onText(textSoFar) on every piece.
 * Uses the waiting Claude Code if there is one.
 */
async function quickClaudeCli(system, prompt, onText) {
  let child
  if (spare && spare.child.exitCode === null && !spare.child.killed) {
    child = spare.child
    clearTimeout(spare.timer)
    spare = null
  } else {
    const { shell } = await claudeCli()
    child = spawn('claude', quickArgs(), { stdio: ['pipe', 'pipe', 'pipe'], shell, windowsHide: true })
  }
  return new Promise((resolve, reject) => {
    let buffer = '', text = '', errors = '', settled = false
    const finish = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); child.kill(); error ? reject(error) : resolve(value) }
    const timer = setTimeout(() => finish(new Error(`claude CLI timed out after ${CLI_TIMEOUT_MS}ms`)), CLI_TIMEOUT_MS)
    child.stderr.on('data', d => { errors += d })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', d => {
      buffer += d
      for (let i = buffer.indexOf('\n'); i !== -1; i = buffer.indexOf('\n')) {
        let m = null
        try { m = JSON.parse(buffer.slice(0, i)) } catch { /* not a message */ }
        buffer = buffer.slice(i + 1)
        if (m?.type === 'stream_event' && m.event?.type === 'content_block_delta' && m.event.delta?.type === 'text_delta') {
          text += m.event.delta.text
          try { onText?.(text) } catch { /* the listener's problem, not the answer's */ }
        }
        if (m?.type === 'result') finish(m.is_error ? new Error(String(m.result || 'Claude couldn’t answer').slice(0, 300)) : null, String(m.result || text).trim())
      }
    })
    child.on('error', e => finish(new Error(`could not run the claude CLI: ${e.message}`)))
    child.on('close', code => finish(new Error(`claude CLI exited ${code}: ${errors.trim().slice(0, 300)}`)))
    child.stdin.end(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: `${system}\n\n---\n\n${prompt}` }] } }) + '\n')
  })
}

async function summariseWithClaudeCli(system, prompt, { fast = false, onText } = {}) {
  if (fast) return quickClaudeCli(system, prompt, onText)
  const args = [
    '--print',
    '--model', fast ? FAST.cli : CLI_MODEL,
    '--output-format', 'text',
    // Summarising needs no tools. These stop the agent wandering off into the
    // filesystem, and stop it loading whatever MCP servers this machine has
    // configured into what should be one text transformation.
    '--restricted',
    '--permission-prompts', 'none',
    '--strict-mcp-config',
  ]

  const { shell } = await claudeCli()

  return new Promise((resolve, reject) => {
    const child = spawn('claude', args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell,
    })

    let out = ''
    let err = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`claude CLI timed out after ${CLI_TIMEOUT_MS}ms`))
    }, CLI_TIMEOUT_MS)

    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { err += d })
    child.on('error', e => { clearTimeout(timer); reject(new Error(`could not run the claude CLI: ${e.message}`)) })
    child.on('close', code => {
      clearTimeout(timer)
      if (code !== 0) return reject(new Error(`claude CLI exited ${code}: ${err.trim().slice(0, 300)}`))
      resolve(out.trim())
    })

    // There is no --system-prompt-file, and a multi-line system prompt on argv
    // is worse than putting the instructions at the top of the input.
    child.stdin.end(`${system}\n\n---\n\n${prompt}\n`)
  })
}

const RUN = {
  anthropic: summariseWithClaude,
  openai: summariseWithOpenAI,
  'azure-openai': summariseWithAzureOpenAI,
  ollama: summariseWithOllama,
  'claude-cli': summariseWithClaudeCli,
}

/**
 * One prompt to whichever model is chosen for writing, falling back through
 * the others that are set up. Used for the summary and for working out what
 * someone asked the notetaker to record. `{ fast: true }` picks the quicker
 * model, for replies spoken in the meeting.
 * @returns {Promise<{provider: string, text: string}|null>} null if no model is set up
 */
export async function ask(system, prompt, options = {}) {
  const providers = await summaryProviders()
  if (!providers.length) return null

  const failures = []
  for (const provider of providers) {
    try {
      const text = await RUN[provider](system, prompt, options)
      if (!text) throw new Error('returned an empty reply')
      if (failures.length) console.warn(`[llm]   fell back to ${provider} after: ${failures.join('; ')}`)
      return { provider, text }
    } catch (e) {
      failures.push(`${provider}: ${e.message}`)
    }
  }
  throw new Error(failures.join('; '))
}

/**
 * Summarise a finished meeting.
 * @param requested items attendees asked the notetaker to record, by name
 * @returns {Promise<{provider: string, text: string}|null>} null if summarisation is off
 */
export async function summarise(transcript, participants, requested = [], chat = null, screens = [], when = null) {
  const providers = await summaryProviders()
  if (!providers.length) return null

  if ((!transcript || transcript.trim().length < 40) && !requested.length && !chat?.messages?.length && !screens?.some(s => s.text)) {
    // Below this there is nothing to work with, and asking anyway just buys a
    // confidently empty summary.
    return { provider: providers[0], text: '_Not enough transcript to summarise._' }
  }

  return ask(SYSTEM, userPrompt(transcript, participants, requested, chat, screens, when))
}
