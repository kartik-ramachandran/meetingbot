// Where meetings are kept, on one computer.
//
// Buddy's own folder to start with. People can pick any other folder, and the
// cloud folders on this computer are offered by name: a folder inside
// OneDrive, Dropbox, Google Drive, iCloud or Box is synced to that service by
// its own app, so the meetings are backed up and can be opened anywhere,
// with no sign-in in Buddy and nothing new to trust.
//
// Moving copies every meeting across, checks each copy is whole, and only
// then removes the original. Not while Buddy is in a meeting.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { cp, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import * as store from './store.js'
import * as settings from './settings.js'
import { STORE, BLOB } from './config.js'

const env = process.env

/** Whether people can choose: on one computer, with files on its own disk. */
export const choosable = STORE === 'file' && !BLOB

const isDir = p => { try { return statSync(p).isDirectory() } catch { return false } }
const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
const inside = (child, parent) => {
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

/**
 * The cloud folders on this computer: [{ kind, label, root, folder }], where
 * folder is the Buddy folder Buddy would make inside it.
 */
export function places({ home = os.homedir(), environment = env, drives = process.platform === 'win32' } = {}) {
  const found = []
  const add = (kind, label, root) => {
    if (!root || !isDir(root) || found.some(p => same(p.root, root))) return
    found.push({ kind, label, root: path.resolve(root), folder: path.join(path.resolve(root), 'Buddy') })
  }
  const named = pattern => { try { return readdirSync(home).filter(n => pattern.test(n)) } catch { return [] } }

  // OneDrive: each signed-in account has its own folder, "OneDrive" or "OneDrive - Contoso".
  for (const key of ['OneDriveConsumer', 'OneDriveCommercial', 'OneDrive']) {
    if (environment[key]) add('onedrive', path.basename(environment[key]), environment[key])
  }
  for (const name of named(/^OneDrive( - .+)?$/)) add('onedrive', name, path.join(home, name))

  // Dropbox says where it lives.
  try {
    const info = JSON.parse(readFileSync(path.join(environment.LOCALAPPDATA || '', 'Dropbox', 'info.json'), 'utf8'))
    for (const [kind, account] of Object.entries(info)) add('dropbox', kind === 'business' ? 'Dropbox (work)' : 'Dropbox', account?.path)
  } catch { /* not installed */ }
  for (const name of named(/^Dropbox( \(.+\))?$/)) add('dropbox', name, path.join(home, name))

  // Google Drive for desktop: a drive of its own (G:), with My Drive inside.
  if (drives) for (const letter of 'GHIJKLMNOPQRSTUVWXYZDEF') add('gdrive', 'Google Drive', `${letter}:\\My Drive`)
  add('gdrive', 'Google Drive', path.join(home, 'Google Drive'))
  add('gdrive', 'Google Drive', path.join(home, 'My Drive'))

  add('icloud', 'iCloud Drive', path.join(home, 'iCloudDrive'))
  add('box', 'Box', path.join(home, 'Box'))
  return found
}

/** What a place a folder is in: the cloud folder holding it, or this computer. */
function whereIs(folder, list) {
  return list.find(p => same(p.root, folder) || inside(folder, p.root)) || null
}

async function sizeOf(dir) {
  let bytes = 0, files = 0
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = path.join(dir, entry.name)
    if (entry.isDirectory()) { const s = await sizeOf(p); bytes += s.bytes; files += s.files }
    else if (entry.isFile()) { bytes += (await stat(p)).size; files++ }
  }
  return { bytes, files }
}

/** Meeting folders: each has its own meeting.json. */
async function meetingFolders(dir) {
  return (await readdir(dir, { withFileTypes: true }).catch(() => []))
    .filter(e => e.isDirectory() && existsSync(path.join(dir, e.name, 'meeting.json')))
    .map(e => e.name)
}

let moving = null

/** Copy one meeting's folder, check the copy is whole, then remove the original. */
async function carry(from, to, name) {
  const src = path.join(from, name), dst = path.join(to, name)
  await cp(src, dst, { recursive: true, errorOnExist: true, force: false })
  const [a, b] = await Promise.all([sizeOf(src), sizeOf(dst)])
  if (a.files !== b.files || a.bytes !== b.bytes) {
    await rm(dst, { recursive: true, force: true }).catch(() => {})
    throw new Error(`${name} didn’t copy whole`)
  }
  await rm(src, { recursive: true, force: true, maxRetries: 3 })
}

const IN_PROGRESS = new Set(['starting', 'joining', 'recording', 'summarising'])
const inProgress = (dir, name) => {
  try { return IN_PROGRESS.has(JSON.parse(readFileSync(path.join(dir, name, 'meeting.json'), 'utf8')).status) } catch { return false }
}

/**
 * Bring meetings back together. While the chosen folder could not be reached,
 * new meetings went into Buddy's own folder: when it is back, switch to it and
 * move those across, so none drop out of the list. Run at start and every
 * minute; never moves a meeting that is still going.
 */
export async function gather() {
  if (!choosable || moving) return
  if (store.unreachable) {
    if (!isDir(store.unreachable)) return
    const here = await meetingFolders(store.OUT)
    if (here.some(n => inProgress(store.OUT, n))) return
    console.log(`[store] ${store.unreachable} is back`)
    store.useFolder(store.unreachable)
  }
  const to = path.resolve(store.OUT)
  if (same(to, store.DEFAULT_OUT)) return
  const strays = (await meetingFolders(store.DEFAULT_OUT)).filter(n => !inProgress(store.DEFAULT_OUT, n) && !existsSync(path.join(to, n)))
  moving = to
  try {
    for (const name of strays) {
      try { await carry(store.DEFAULT_OUT, to, name) } catch (e) { console.warn(`[store] couldn’t bring ${name} across: ${e.message}`) }
    }
    if (strays.length) console.log(`[store] brought ${strays.length} meeting(s) across to ${to}`)
    await store.reload()
  } finally { moving = null }
}

/** Keep checking, while a chosen folder is away. */
export function keepGathering() {
  if (!choosable) return
  gather().catch(e => console.warn(`[store] ${e.message}`))
  setInterval(() => gather().catch(e => console.warn(`[store] ${e.message}`)), 60_000).unref()
}

/** Moving right now: no meeting may start until it is done. */
export const busy = () => moving !== null

/** For Settings: where they are now, how much there is, and where else they could go. */
export async function info() {
  if (!choosable) return null
  const list = places()
  const folder = path.resolve(store.OUT)
  const here = whereIs(folder, list)
  const { bytes } = await sizeOf(folder)
  return {
    folder,
    kind: here?.kind || 'computer',
    label: here?.label || 'This computer',
    standard: same(folder, store.DEFAULT_OUT),
    meetings: (await meetingFolders(folder)).length,
    bytes,
    missing: store.unreachable || null,
    moving: moving ? { to: moving } : null,
    places: [
      { kind: 'computer', label: 'This computer', root: path.dirname(store.DEFAULT_OUT), folder: store.DEFAULT_OUT },
      ...list,
    ].map(p => ({ ...p, current: same(p.folder, folder) })),
  }
}

/** Ask Windows to keep a OneDrive folder on this computer, so Buddy can always open it offline. */
function keepOnThisComputer(folder) {
  if (process.platform !== 'win32') return
  execFile('attrib.exe', ['+P', '-U', folder], { windowsHide: true }, () => {})
  execFile('attrib.exe', ['+P', '-U', path.join(folder, '*'), '/S', '/D'], { windowsHide: true }, () => {})
}

/**
 * Move every meeting to `target`, and keep them there from now on.
 * Throws with a status and a message people can act on.
 */
export async function moveTo(target, { running = [] } = {}) {
  const fail = (status, message) => Object.assign(new Error(message), { status })
  if (!choosable) throw fail(400, 'Where meetings are kept is decided by whoever runs Buddy.')
  if (typeof target !== 'string' || !path.isAbsolute(target)) throw fail(400, 'Choose a folder.')
  if (moving) throw fail(409, 'Buddy is already moving its meetings.')
  if (running.length) throw fail(409, 'Buddy is in a meeting. Move them when it has finished and written the notes.')

  const from = path.resolve(store.OUT)
  const to = path.resolve(target)
  if (same(from, to)) return info()
  if (inside(to, from)) throw fail(400, 'That folder is inside the one the meetings are in now. Choose another.')
  if (inside(from, to) && !same(path.dirname(from), to)) throw fail(400, 'The meetings are already inside that folder. Choose another.')

  moving = to
  try {
    try {
      await mkdir(to, { recursive: true })
      const probe = path.join(to, `.buddy-${process.pid}`)
      await writeFile(probe, 'ok')
      await rm(probe, { force: true })
    } catch (e) {
      throw fail(400, `Buddy can’t keep files in ${to}: ${e.code === 'EPERM' || e.code === 'EACCES' ? 'it isn’t allowed to write there' : e.message}.`)
    }

    const names = await meetingFolders(from)
    const clash = names.filter(n => existsSync(path.join(to, n)))
    if (clash.length) throw fail(409, `${to} already has ${clash.length === 1 ? 'a meeting' : `${clash.length} meetings`} with the same name as one here. Choose an empty folder, or one only Buddy uses.`)

    // Copy everything, then check, then let go: a failure part-way leaves every meeting where it was.
    const copied = []
    try {
      for (const name of names) {
        const src = path.join(from, name), dst = path.join(to, name)
        await cp(src, dst, { recursive: true, errorOnExist: true, force: false })
        copied.push(dst)
        const [a, b] = await Promise.all([sizeOf(src), sizeOf(dst)])
        if (a.files !== b.files || a.bytes !== b.bytes) throw new Error(`${name} didn’t copy whole`)
      }
    } catch (e) {
      for (const dst of copied) await rm(dst, { recursive: true, force: true }).catch(() => {})
      throw fail(500, `The meetings couldn’t be moved, so they are still in ${from}. ${e.message}`)
    }

    await settings.save({ folder: same(to, store.DEFAULT_OUT) ? null : to })
    store.useFolder(to)
    await store.reload()
    // Moved and in use: now the originals can go.
    for (const name of names) await rm(path.join(from, name), { recursive: true, force: true, maxRetries: 3 }).catch(e =>
      console.warn(`[store] moved ${name}, but could not tidy up the old copy: ${e.message}`))
    if (whereIs(to, places())?.kind === 'onedrive') keepOnThisComputer(to)
    console.log(`[store] moved ${names.length} meeting(s) from ${from} to ${to}`)
  } finally {
    moving = null
  }
  return info()
}
