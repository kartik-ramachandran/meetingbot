// Choices made in the web app's Settings page: which configured service writes
// the transcript and which writes the notes.
//
// Only choices live here, never keys. Keys stay in .env (or Key Vault, hosted),
// where whoever runs the server put them. A choice made here overrides the
// matching .env default, because it is the more recent and more deliberate of
// the two.
//
// On one computer they are kept in settings.json. Hosted, in the database, so
// every copy of the server makes the same choices; each copy re-reads them
// every half minute, and at once after a change it made itself.

import { readFileSync } from 'node:fs'
import { writeFile, rename } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { STORE } from './config.js'

const FILE = process.env.SETTINGS_FILE
  || path.join(path.dirname(fileURLToPath(import.meta.url)), 'settings.json')

// Read once at startup, synchronously, so the first request already sees it.
let current = {}
if (STORE === 'file') {
  try {
    current = JSON.parse(readFileSync(FILE, 'utf8'))
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn(`[settings] ignoring ${FILE}: ${e.message}`)
  }
}

export const KEYS = ['transcription', 'summary', 'fallback', 'ollamaModel', 'whisperModel', 'talk', 'voice', 'voices',
  'realtime', 'realtimeMemory', 'shareBots', 'anthropicModel', 'postNotes', 'readScreens', 'announce', 'folder']

export function get() {
  return current
}

/** Hosted: load from the database now, and keep up with other copies' changes. */
export async function init() {
  if (STORE !== 'postgres') return
  const load = async () => {
    const { query } = await import('./db.js')
    const { rows } = await query(`SELECT data FROM settings WHERE id = 'global'`)
    current = rows[0]?.data || {}
  }
  await load()
  setInterval(() => load().catch(e => console.error(`[settings] reload failed: ${e.message}`)), 30_000).unref()
}

/** Merge and persist. `null` clears a choice back to the .env default. */
export async function save(changes) {
  const next = { ...current }
  for (const key of KEYS) {
    if (!(key in changes)) continue
    if (changes[key] === null) delete next[key]
    else next[key] = changes[key]
  }
  if (STORE === 'postgres') {
    const { query } = await import('./db.js')
    await query(`INSERT INTO settings (id, data) VALUES ('global', $1)
                 ON CONFLICT (id) DO UPDATE SET data = $1, updated_at = now()`, [next])
  } else {
    // Write-then-rename so a crash mid-write cannot leave half a file.
    const tmp = `${FILE}.tmp`
    await writeFile(tmp, JSON.stringify(next, null, 2) + '\n')
    await rename(tmp, FILE)
  }
  current = next
  return current
}
