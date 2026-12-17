// Meeting records: what the web app shows about each meeting, and who it
// belongs to. Plus the few things sign-in needs to remember: people, their
// sessions and their Microsoft tokens.
//
// Two places to keep them, with the same functions in front:
//
//   file      one `meeting.json` per meeting, beside that meeting's audio, so
//             deleting a meeting's folder deletes everything about it. For one
//             computer.
//   postgres  a `meetings` table, for the hosted service, where many copies of
//             the server share the same records.
//
// The audio, transcript and notes are not here; see files.js.

import { mkdir, readFile, writeFile, readdir, rm, rename } from 'node:fs/promises'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { statSync } from 'node:fs'
import { STORE } from './config.js'
import { seal, open } from './secrets.js'
import * as settings from './settings.js'

/** Buddy's own folder for meetings, and Buddy's home: its other files sit beside it. */
export const DEFAULT_OUT = path.resolve(process.env.OUT_DIR || './recordings')
export const HOME = path.dirname(DEFAULT_OUT)

/** A folder chosen in Settings that can't be reached now (a drive not there): meetings go in Buddy's own meanwhile. */
export let unreachable = null

/** Where the meetings are: Buddy's own folder, or the one chosen in Settings (see storage.js). */
export let OUT = (() => {
  const chosen = STORE === 'file' ? settings.get().folder : null
  if (!chosen) return DEFAULT_OUT
  // Only a folder that is there: one that has gone (a drive not plugged in, a
  // cloud app not running) is never quietly made again, empty.
  let there = false
  try { there = statSync(chosen).isDirectory() } catch { /* not there */ }
  if (there) return chosen
  unreachable = chosen
  console.warn(`[store] can’t reach ${chosen}; keeping new meetings in ${DEFAULT_OUT} until it’s back`)
  return DEFAULT_OUT
})()
// The tray's Open recordings folder opens wherever they are.
process.env.OUT_DIR = OUT

/** Keep meetings in another folder from now on (storage.js has moved them there). */
export function useFolder(dir) {
  OUT = path.resolve(dir)
  unreachable = null
  process.env.OUT_DIR = OUT
}

/** A bot is still at work, or the server is still working on its output. */
export const ACTIVE = new Set(['scheduled', 'starting', 'joining', 'recording', 'summarising'])

/** Past the lobby: a bot is (or should be) running. */
export const RUNNING = ['joining', 'recording', 'summarising']

/** Meeting ids become folder names and URL segments, so keep them boring. */
export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

/** Where this process keeps a meeting's working files. */
export function meetingDir(id) {
  return path.join(OUT, id)
}

// The last version of each record this process saw. The live pipeline reads
// the bot's name and whether it talks on every segment; it has no need to ask
// the database each time.
const seen = new Map()
const remember = rec => { if (rec) seen.set(rec.id, rec); return rec }

/** The record as this process last saw it, without a round trip. */
export function cached(id) {
  return seen.get(id)
}

/** Date first so folders sort by when they happened; random so they cannot be guessed. */
function newId() {
  const day = new Date().toISOString().slice(0, 10)
  return `${day}-${randomBytes(4).toString('hex')}`
}

/**
 * A new meeting. `owner` is the signed-in person sending the bot, or null on a
 * computer without sign-in.
 */
export async function create({ url, platform, botName, avatar, avatarStyle = 'robot', talk = false, joinAt = null, passcode = '', owner = null }) {
  const id = newId()
  const tenantId = owner?.tenantId || 'local'
  const ownerId = owner?.id || 'local'
  const rec = {
    id,
    url,
    platform,
    botName,
    avatar,
    avatarStyle,
    // Whether the bot answers out loud; fixed when it is sent.
    talk,
    // A meeting later on waits as "scheduled" until its time comes.
    status: joinAt ? 'scheduled' : 'starting',
    ...(joinAt ? { joinAt } : {}),
    // Only for the bot to type in; never leaves the server (see publicView).
    ...(passcode ? { passcode } : {}),
    createdAt: new Date().toISOString(),
    // Scoped to this meeting alone: a compromised bot can append to the meeting
    // it was sent to and nothing else.
    token: randomBytes(24).toString('base64url'),
    segments: 0,
    tenantId,
    ownerId,
    ...(owner ? { ownerName: owner.name || null, ownerEmail: owner.email || null } : {}),
    // Files are kept per organisation, per person, per meeting.
    storagePrefix: `${safe(tenantId)}/${safe(ownerId)}/${id}`,
  }
  await backend.insert(rec)
  return remember(rec)
}

const safe = s => String(s).replace(/[^A-Za-z0-9_.-]/g, '_')

export async function get(id) { return remember(await backend.get(id)) }

/** One person's meetings, newest first; everyone's on a computer without sign-in. */
export async function list({ ownerId } = {}) {
  const recs = await backend.list({ ownerId })
  for (const r of recs) remember(r)
  return recs
}

/** Merge changes into a record and persist it. */
export async function update(id, changes) {
  return remember(await backend.update(id, changes))
}

export async function remove(id) {
  await backend.remove(id)
  seen.delete(id)
}

/**
 * Change a record only if it is still in one of the `from` states; the
 * updated record, or null if something else changed it first.
 */
export async function transition(id, from, changes) {
  return remember(await backend.transition(id, [].concat(from), changes))
}

/** Meetings with a bot at work or notes being written. */
export async function active() {
  return (await backend.active()).map(remember)
}

/** Scheduled meetings whose time has come, moved to "starting" so only one caller gets each. */
export async function claimDue(limit = 20, leadMs = 0) {
  return (await backend.claimDue(limit, leadMs)).map(remember)
}

/** A meeting runner taking a meeting it was sent: only if nobody else has. */
export async function claimForRunner(id) {
  return remember(await backend.claimForRunner(id))
}

/** The meeting runner is alive. */
export async function heartbeat(id) {
  await backend.heartbeat(id)
}

/**
 * Meetings whose runner has gone quiet for `seconds`: the container died, or
 * was stopped before it could finish. Each is handed to exactly one caller.
 */
export async function claimStale(seconds) {
  return (await backend.claimStale(seconds)).map(remember)
}

/** The meeting already has a notetaker from this person: share it rather than send another. */
export async function findShared({ url, joinAt, ownerId }) {
  const recs = await backend.active()
  return recs.find(m => m.url === url && (ownerId == null || m.ownerId === ownerId)
    && (m.status !== 'scheduled' || m.joinAt === joinAt)) || null
}

/** The record as the browser may see it — never the bot's token. */
export function publicView(rec) {
  const { token, passcode, storagePrefix, tenantId, execution, ...rest } = rec
  // The page may say a passcode was given, never what it is. A passcode that
  // lives in the link itself (Teams' ?p=) is masked the same way.
  const view = { ...rest, hasPasscode: Boolean(passcode) || /[?&](p|pwd)=/.test(rest.url || '') }
  if (view.url) view.url = maskUrl(view.url)
  return view
}

/** A meeting link with any passcode in it replaced by dots. */
export function maskUrl(href) {
  return String(href).replace(/([?&](?:p|pwd)=)[^&#]*/g, '$1••••')
}

// Passcodes are encrypted wherever the record is written down (see secrets.js),
// and so is the link, which for Teams often carries the passcode (?p=).
const SEALED = ['passcode', 'url']
function toStored(rec) {
  const out = { ...rec }
  for (const k of SEALED) if (out[k]) out[k] = seal(out[k])
  return out
}
function fromStored(rec) {
  if (!rec) return rec
  const out = { ...rec }
  for (const k of SEALED) if (out[k]) out[k] = open(out[k])
  return out
}

// ---------------------------------------------------------------------------
// On disk, for one computer.

const records = new Map()
const writes = new Map()

function saveFile(rec) {
  const previous = writes.get(rec.id) || Promise.resolve()
  const next = previous.then(async () => {
    const dir = meetingDir(rec.id)
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'meeting.json'), JSON.stringify(toStored(rec), null, 2))
  }).catch(e => console.error(`[store] could not save ${rec.id}: ${e.message}`))
  writes.set(rec.id, next)
  return next
}

const fileBackend = {
  async init() {
    await this.scan()
    await loadAuthFile()
  },
  async scan() {
    records.clear()
    await mkdir(OUT, { recursive: true })
    for (const entry of await readdir(OUT, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      try {
        const rec = fromStored(JSON.parse(await readFile(path.join(OUT, entry.name, 'meeting.json'), 'utf8')))
        // Meetings from before sign-in belong to this computer's one user.
        rec.ownerId ??= 'local'
        rec.tenantId ??= 'local'
        records.set(rec.id, rec)
      } catch {
        // A folder from a hand-run `docker run` has audio but no record. Leave it.
      }
    }
  },
  async get(id) { return records.get(id) },
  async list({ ownerId }) {
    return [...records.values()]
      .filter(r => ownerId == null || r.ownerId === ownerId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  },
  async insert(rec) { records.set(rec.id, rec); await saveFile(rec) },
  async update(id, changes) {
    const rec = records.get(id)
    if (!rec) return null
    Object.assign(rec, changes)
    await saveFile(rec)
    return rec
  },
  async remove(id) {
    await (writes.get(id) || Promise.resolve())
    records.delete(id)
    writes.delete(id)
    await rm(meetingDir(id), { recursive: true, force: true })
  },
  async transition(id, from, changes) {
    const rec = records.get(id)
    if (!rec || !from.includes(rec.status)) return null
    return this.update(id, changes)
  },
  async active() { return [...records.values()].filter(r => ACTIVE.has(r.status)) },
  async claimDue(limit, leadMs = 0) {
    const due = [...records.values()]
      .filter(r => r.status === 'scheduled' && new Date(r.joinAt).getTime() <= Date.now() + leadMs)
      .slice(0, limit)
    for (const r of due) await this.update(r.id, { status: 'starting' })
    return due
  },
  async claimForRunner(id) {
    const rec = records.get(id)
    if (!rec || rec.status !== 'starting') return null
    return this.update(id, { status: 'joining', heartbeatAt: new Date().toISOString() })
  },
  async heartbeat(id) { if (records.has(id)) records.get(id).heartbeatAt = new Date().toISOString() },
  async claimStale(seconds) {
    const cutoff = Date.now() - seconds * 1000
    const stale = [...records.values()].filter(r => RUNNING.includes(r.status) && r.heartbeatAt && new Date(r.heartbeatAt).getTime() < cutoff)
    for (const r of stale) r.heartbeatAt = new Date().toISOString()
    return stale
  },
}

// ---------------------------------------------------------------------------
// PostgreSQL, for the hosted service. `data` holds the whole record; the
// columns beside it are what queries filter on, kept in step on every write.

let db = null
const COLUMNS = 'data, status, join_at, heartbeat_at'

function fromRow(row) {
  if (!row) return undefined
  return fromStored({
    ...row.data,
    status: row.status,
    ...(row.join_at ? { joinAt: row.join_at.toISOString() } : {}),
    ...(row.heartbeat_at ? { heartbeatAt: row.heartbeat_at.toISOString() } : {}),
  })
}

const pgBackend = {
  async init() {
    db = await import('./db.js')
    await db.connect()
  },
  async get(id) {
    const { rows } = await db.query(`SELECT ${COLUMNS} FROM meetings WHERE id = $1`, [id])
    return fromRow(rows[0])
  },
  async list({ ownerId }) {
    const { rows } = ownerId == null
      ? await db.query(`SELECT ${COLUMNS} FROM meetings ORDER BY created_at DESC LIMIT 500`)
      : await db.query(`SELECT ${COLUMNS} FROM meetings WHERE owner_id = $1 ORDER BY created_at DESC LIMIT 500`, [ownerId])
    return rows.map(fromRow)
  },
  async insert(rec) {
    await db.query(
      `INSERT INTO meetings (id, tenant_id, owner_id, status, join_at, created_at, data)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [rec.id, rec.tenantId, rec.ownerId, rec.status, rec.joinAt || null, rec.createdAt, toStored(rec)])
  },
  async update(id, changes) {
    // One statement, merged in the database: two processes updating the same
    // meeting (the runner and the web app) never undo each other's changes.
    const stored = toStored(changes)
    const { rows } = await db.query(
      `UPDATE meetings SET
         data = data || $2::jsonb,
         status = COALESCE($3, status),
         join_at = CASE WHEN $4 THEN $5::timestamptz ELSE join_at END
       WHERE id = $1 RETURNING ${COLUMNS}`,
      [id, JSON.stringify(stored), changes.status ?? null, 'joinAt' in changes, changes.joinAt ?? null])
    return fromRow(rows[0]) ?? null
  },
  async transition(id, from, changes) {
    const { rows } = await db.query(
      `UPDATE meetings SET data = data || $3::jsonb, status = COALESCE($4, status)
       WHERE id = $1 AND status = ANY($2) RETURNING ${COLUMNS}`,
      [id, from, JSON.stringify(toStored(changes)), changes.status ?? null])
    return fromRow(rows[0]) ?? null
  },
  async remove(id) {
    await db.query('DELETE FROM meetings WHERE id = $1', [id])
  },
  async active() {
    const { rows } = await db.query(
      `SELECT ${COLUMNS} FROM meetings WHERE status = ANY($1) ORDER BY created_at DESC`, [[...ACTIVE]])
    return rows.map(fromRow)
  },
  async claimDue(limit, leadMs = 0) {
    const { rows } = await db.query(
      `UPDATE meetings SET status = 'starting', data = data || '{"status":"starting"}'
       WHERE id IN (SELECT id FROM meetings WHERE status = 'scheduled' AND join_at <= now() + make_interval(secs => $2)
                    ORDER BY join_at LIMIT $1 FOR UPDATE SKIP LOCKED)
       RETURNING ${COLUMNS}`, [limit, leadMs / 1000])
    return rows.map(fromRow)
  },
  async claimForRunner(id) {
    const { rows } = await db.query(
      `UPDATE meetings SET status = 'joining', heartbeat_at = now(), data = data || '{"status":"joining"}'
       WHERE id = $1 AND status = 'starting' RETURNING ${COLUMNS}`, [id])
    return fromRow(rows[0]) ?? null
  },
  async heartbeat(id) {
    await db.query('UPDATE meetings SET heartbeat_at = now() WHERE id = $1', [id])
  },
  async claimStale(seconds) {
    const { rows } = await db.query(
      `UPDATE meetings SET heartbeat_at = now()
       WHERE id IN (SELECT id FROM meetings WHERE status = ANY($1) AND heartbeat_at < now() - make_interval(secs => $2)
                    LIMIT 20 FOR UPDATE SKIP LOCKED)
       RETURNING ${COLUMNS}`, [RUNNING, seconds])
    return rows.map(fromRow)
  },
}

const backend = STORE === 'postgres' ? pgBackend : fileBackend

let ready = null
/** Load the records (file) or connect and create the tables (postgres). Once. */
export function init() {
  ready ??= backend.init()
  return ready
}

/** Read the meetings again from where they are now (after storage.js has moved them). */
export async function reload() {
  if (STORE !== 'file') return
  await fileBackend.scan()
  seen.clear()
}

// ---------------------------------------------------------------------------
// Sign-in: people, their sessions, and their Microsoft refresh tokens.
//
// On one computer these live in server/.auth.json (git-ignored); hosted, in
// the database. Session ids are stored only as hashes, and refresh tokens only
// encrypted, in both.

const AUTH_FILE = process.env.AUTH_FILE || path.join(path.dirname(fileURLToPath(import.meta.url)), '.auth.json')
let authData = { users: {}, sessions: {}, tokens: {} }

async function loadAuthFile() {
  try { authData = { users: {}, sessions: {}, tokens: {}, ...JSON.parse(await readFile(AUTH_FILE, 'utf8')) } } catch { /* nobody signed in yet */ }
}

let authWrite = Promise.resolve()
function saveAuthFile() {
  authWrite = authWrite.then(async () => {
    const tmp = `${AUTH_FILE}.tmp`
    await writeFile(tmp, JSON.stringify(authData, null, 2), { mode: 0o600 })
    await rename(tmp, AUTH_FILE)
  }).catch(e => console.error(`[store] could not save sign-ins: ${e.message}`))
  return authWrite
}

export const users = {
  async upsert(u) {
    if (STORE === 'postgres') {
      await db.query(
        `INSERT INTO users (id, tenant_id, email, name, roles, last_login_at) VALUES ($1, $2, $3, $4, $5, now())
         ON CONFLICT (id) DO UPDATE SET email = $3, name = $4, roles = $5, last_login_at = now()`,
        [u.id, u.tenantId, u.email, u.name, JSON.stringify(u.roles || [])])
    } else {
      authData.users[u.id] = { ...u, lastLoginAt: new Date().toISOString() }
      await saveAuthFile()
    }
  },
}

export const sessions = {
  async create(idHash, userId, expiresAt) {
    if (STORE === 'postgres') {
      await db.query('INSERT INTO sessions (id_hash, user_id, expires_at) VALUES ($1, $2, $3)', [idHash, userId, expiresAt])
      // Now and then, clear out the expired ones.
      if (Math.random() < 0.05) db.query('DELETE FROM sessions WHERE expires_at < now()').catch(() => {})
    } else {
      for (const [k, s] of Object.entries(authData.sessions)) if (new Date(s.expiresAt) < new Date()) delete authData.sessions[k]
      authData.sessions[idHash] = { userId, expiresAt: expiresAt.toISOString() }
      await saveAuthFile()
    }
  },
  /** The session and its person, if it exists and has not expired. */
  async get(idHash) {
    if (STORE === 'postgres') {
      const { rows } = await db.query(
        `SELECT s.user_id, s.expires_at, u.tenant_id, u.email, u.name, u.roles
         FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.id_hash = $1 AND s.expires_at > now()`, [idHash])
      const r = rows[0]
      return r ? { expiresAt: r.expires_at, user: { id: r.user_id, tenantId: r.tenant_id, email: r.email, name: r.name, roles: r.roles } } : null
    }
    const s = authData.sessions[idHash]
    if (!s || new Date(s.expiresAt) < new Date()) return null
    const u = authData.users[s.userId]
    return u ? { expiresAt: new Date(s.expiresAt), user: u } : null
  },
  async remove(idHash) {
    if (STORE === 'postgres') await db.query('DELETE FROM sessions WHERE id_hash = $1', [idHash])
    else { delete authData.sessions[idHash]; await saveAuthFile() }
  },
}

export const tokens = {
  async get(userId) {
    if (STORE === 'postgres') {
      const { rows } = await db.query('SELECT refresh_token, scopes FROM user_tokens WHERE user_id = $1', [userId])
      return rows[0] ? { refreshToken: open(rows[0].refresh_token), scopes: rows[0].scopes } : null
    }
    const t = authData.tokens[userId]
    return t ? { refreshToken: open(t.refreshToken), scopes: t.scopes } : null
  },
  async set(userId, refreshToken, scopes) {
    if (STORE === 'postgres') {
      await db.query(
        `INSERT INTO user_tokens (user_id, refresh_token, scopes) VALUES ($1, $2, $3)
         ON CONFLICT (user_id) DO UPDATE SET refresh_token = $2, scopes = $3, updated_at = now()`,
        [userId, seal(refreshToken), scopes])
    } else {
      authData.tokens[userId] = { refreshToken: seal(refreshToken), scopes }
      await saveAuthFile()
    }
  },
  async remove(userId) {
    if (STORE === 'postgres') await db.query('DELETE FROM user_tokens WHERE user_id = $1', [userId])
    else { delete authData.tokens[userId]; await saveAuthFile() }
  },
}
