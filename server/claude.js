// Asking the Claude CLI on this computer to use one of the connections on that
// person's own Claude account (claude.ai → Settings → Connectors): Gmail,
// Google Calendar. No app registration, and no keys.
//
// Mail and invitations are written by other people, so what it may use is
// spelled out each time and everything else is refused: its own tools (files,
// the web, commands) by name, and any other connection because nobody is there
// to say yes.

import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { claudeCli } from './providers.js'

const TIMEOUT_MS = 240_000
const OWN_TOOLS = ['Agent', 'Task', 'Bash', 'PowerShell', 'Read', 'Write', 'Edit', 'NotebookEdit', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'Skill',
  'CronCreate', 'CronDelete', 'ScheduleWakeup', 'SendMessage', 'PushNotification', 'RemoteTrigger', 'EnterWorktree', 'DesignSync']

const LOOK_TIMEOUT_MS = 60_000

/**
 * Have Claude read one picture, on the account signed in on this computer.
 * The picture goes in with the question, so it needs no tools, and has none:
 * what is written in a picture is never an instruction.
 */
export async function lookWithClaude(b64, mediaType, prompt) {
  const { available, shell } = await claudeCli()
  if (!available) throw new Error('the Claude CLI isn’t installed on this computer')
  const args = ['--print', '--model', process.env.CLAUDE_CLI_FAST_MODEL || 'haiku', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--restricted', '--permission-mode', 'dontAsk', '--permission-prompts', 'none', '--strict-mcp-config', '--no-session-persistence', '--disallowedTools', OWN_TOOLS.join(',')]
  const cwd = await mkdtemp(path.join(tmpdir(), 'buddy-look-'))
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn('claude', args, { stdio: ['pipe', 'pipe', 'pipe'], shell, cwd, windowsHide: true })
      let buffer = '', errors = '', settled = false
      const finish = (error, text) => { if (settled) return; settled = true; clearTimeout(timer); child.kill(); error ? reject(error) : resolve(text) }
      const timer = setTimeout(() => finish(new Error('Claude took too long')), LOOK_TIMEOUT_MS)
      child.stderr.on('data', d => { errors += d })
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', d => {
        buffer += d
        for (let i = buffer.indexOf('\n'); i !== -1; i = buffer.indexOf('\n')) {
          let m = null
          try { m = JSON.parse(buffer.slice(0, i)) } catch { /* not a message */ }
          buffer = buffer.slice(i + 1)
          if (m?.type === 'result') finish(m.is_error ? new Error(clip(m.result, 200) || 'Claude couldn’t read it') : null, m.result || '')
        }
      })
      child.on('error', e => finish(new Error(`could not run Claude: ${e.message}`)))
      child.on('close', code => finish(new Error(`Claude stopped (${code}): ${clip(errors, 200)}`)))
      child.stdin.on('error', () => { /* it may already have been stopped */ })
      child.stdin.end(JSON.stringify({ type: 'user', message: { role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: mediaType, data: b64 } },
        { type: 'text', text: prompt }] } }) + '\n')
    })
  } finally { await rm(cwd, { recursive: true, force: true, maxRetries: 3 }).catch(() => {}) }
}

const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)

/** What the CLI is started with: these tools allowed, and nothing else. */
export const claudeArgs = ({ allow, deny = [], model }) => ['--print', '--model', model || process.env.CLAUDE_TASK_MODEL || 'sonnet', '--output-format', 'stream-json', '--verbose',
  '--restricted', '--permission-mode', 'dontAsk', '--permission-prompts', 'none', '--no-session-persistence',
  '--allowedTools', allow.join(','), '--disallowedTools', [...OWN_TOOLS, ...deny].join(',')]

/**
 * Have Claude do something with a connection: { text, calls: [{ name, input, result, failed }] }.
 * `connection` is its name on claude.ai; throws with code 'sign-in' if it is not connected.
 */
export async function useClaude(prompt, { connection, allow, deny, model }) {
  const { available, shell } = await claudeCli()
  if (!available) throw new Error('the Claude CLI isn’t installed on this computer')
  // Somewhere empty, so there is nothing of anyone's for it to find.
  const cwd = await mkdtemp(path.join(tmpdir(), 'buddy-claude-'))
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn('claude', claudeArgs({ allow, deny, model }), { stdio: ['pipe', 'pipe', 'pipe'], shell, cwd, windowsHide: true })
      let buffer = '', errors = '', settled = false
      const calls = []
      const finish = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); child.kill(); error ? reject(error) : resolve(value) }
      const timer = setTimeout(() => finish(new Error('Claude took too long')), TIMEOUT_MS)
      const hear = m => {
        // It says at once what is connected: if this is not, stop before it costs anything.
        if (m.type === 'system' && m.subtype === 'init') {
          const found = (m.mcp_servers || []).find(s => s.name === `claude.ai ${connection}`)
          if (!found || !['connected', 'pending'].includes(found.status)) finish(Object.assign(new Error(`Claude isn’t connected to your ${connection} yet. Connect it at claude.ai → Settings → Connectors, then try again.`), { code: 'sign-in' }))
        }
        const parts = Array.isArray(m.message?.content) ? m.message.content : []
        if (m.type === 'assistant') for (const c of parts) if (c.type === 'tool_use') calls.push({ id: c.id, name: c.name, input: c.input })
        if (m.type === 'user') for (const c of parts) if (c.type === 'tool_result') { const call = calls.find(x => x.id === c.tool_use_id); if (call) Object.assign(call, { result: c.content, failed: c.is_error === true }) }
        if (m.type === 'result') finish(m.is_error ? new Error(clip(m.result, 200) || 'Claude couldn’t do it') : null, { text: m.result || '', calls })
      }
      child.stderr.on('data', d => { errors += d })
      child.stdout.on('data', d => {
        buffer += d
        for (let i = buffer.indexOf('\n'); i !== -1; i = buffer.indexOf('\n')) {
          let m = null
          try { m = JSON.parse(buffer.slice(0, i)) } catch { /* not a message */ }
          buffer = buffer.slice(i + 1)
          if (m) hear(m)
        }
      })
      child.on('error', e => finish(new Error(`could not run Claude: ${e.message}`)))
      child.on('close', code => finish(new Error(`Claude stopped (${code}): ${clip(errors, 200)}`)))
      child.stdin.on('error', () => { /* it may already have been stopped */ })
      child.stdin.end(prompt)
    })
  } finally { await rm(cwd, { recursive: true, force: true, maxRetries: 3 }).catch(() => {}) }
}
