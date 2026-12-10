// Make the setup file to send people with the installer, from a working
// server/.env (or another file):
//
//   node scripts/make-setup.mjs [source.env] [out.env]
//
// Only what someone else's computer needs is copied: the Azure keys and the
// choice of services, plus optional sign-in. Things that exist only on the
// machine it came from (local Whisper, Ollama, the Claude command line) and
// troubleshooting screenshots, which show other people's video, stay behind.
// The result contains keys: send it to people directly.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const desktop = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = process.argv[2] || path.join(desktop, '..', 'server', '.env')
const out = process.argv[3] || path.join(desktop, 'dist', 'buddy-setup.env')

const KEEP = [
  'TRANSCRIBE_PROVIDER', 'AZURE_SPEECH_KEY', 'AZURE_SPEECH_REGION', 'AZURE_SPEECH_ENDPOINT', 'AZURE_SPEECH_LOCALES',
  'SUMMARY_PROVIDER', 'AZURE_OPENAI_ENDPOINT', 'AZURE_OPENAI_API_KEY', 'AZURE_OPENAI_CHAT_DEPLOYMENT',
  'AZURE_OPENAI_TRANSCRIBE_DEPLOYMENT', 'AZURE_OPENAI_API_VERSION',
  'AZURE_REALTIME_ENDPOINT', 'AZURE_REALTIME_API_KEY', 'AZURE_REALTIME_DEPLOYMENT', 'AZURE_REALTIME_VOICE',
  'ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL', 'OPENAI_API_KEY',
  'MS_CLIENT_ID', 'MS_TENANT_ID', 'ALLOWED_USERS', 'ADMIN_EMAILS',
]
// Services other computers will not have; fall back to what they will.
const LOCAL_ONLY = { summary: ['claude-cli', 'ollama'], transcription: ['local-whisper'] }

const values = {}
for (const line of readFileSync(source, 'utf8').split(/\r?\n/)) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
  if (m && KEEP.includes(m[1]) && m[2]) values[m[1]] = m[2]
}
if (LOCAL_ONLY.summary.includes(values.SUMMARY_PROVIDER)) {
  values.SUMMARY_PROVIDER = values.AZURE_OPENAI_API_KEY ? 'azure-openai' : values.ANTHROPIC_API_KEY ? 'anthropic' : ''
}
if (LOCAL_ONLY.transcription.includes(values.TRANSCRIBE_PROVIDER)) {
  values.TRANSCRIBE_PROVIDER = values.AZURE_SPEECH_KEY ? 'azure-speech' : ''
}
if (!values.TRANSCRIBE_PROVIDER && values.AZURE_SPEECH_KEY) values.TRANSCRIBE_PROVIDER = 'azure-speech'
if (!values.SUMMARY_PROVIDER && values.AZURE_OPENAI_API_KEY) values.SUMMARY_PROVIDER = 'azure-openai'

const body = [
  '# Buddy setup file. Contains keys: keep it to yourself.',
  '# In Buddy: choose this file when asked, or tray icon → Load setup file…',
  `# Made ${new Date().toISOString().slice(0, 10)}.`,
  '',
  ...KEEP.filter(k => values[k]).map(k => `${k}=${values[k]}`),
  '',
].join('\n')
mkdirSync(path.dirname(out), { recursive: true })
writeFileSync(out, body, { mode: 0o600 })
console.log(`wrote ${out}: ${KEEP.filter(k => values[k]).map(k => k.replace(/(KEY|SECRET)$/, '$1 (hidden)')).join(', ')}`)
