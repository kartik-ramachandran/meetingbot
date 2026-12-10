// A meeting's files: its audio, transcript, notes, conversation and chat.
//
// On one computer they are a folder per meeting (recordings/<id>/). Hosted,
// the meeting runner writes them to its own disk as the meeting goes, exactly
// as on one computer, and copies them to Azure Blob Storage every few seconds
// (sync). Everyone else, the web app included, reads them from Blob Storage:
//
//   <container>/<organisation>/<person>/<meeting>/transcript.txt …
//
// So the live pipeline keeps writing plain files, and the web app never needs
// the disk of the machine that recorded the meeting.

import { readFile, writeFile, mkdir, readdir, stat, rm } from 'node:fs/promises'
import path from 'node:path'
import { BLOB, LIVE_WORK_HERE } from './config.js'
import * as store from './store.js'

const env = process.env
const CONTAINER = env.AZURE_STORAGE_CONTAINER || 'recordings'

let containerClient = null
async function container() {
  if (containerClient) return containerClient
  const { BlobServiceClient } = await import('@azure/storage-blob')
  let service
  if (env.AZURE_STORAGE_CONNECTION_STRING) {
    service = BlobServiceClient.fromConnectionString(env.AZURE_STORAGE_CONNECTION_STRING)
  } else {
    const { DefaultAzureCredential } = await import('@azure/identity')
    service = new BlobServiceClient(`https://${env.AZURE_STORAGE_ACCOUNT}.blob.core.windows.net`,
      new DefaultAzureCredential({ managedIdentityClientId: env.AZURE_CLIENT_ID }))
  }
  containerClient = service.getContainerClient(CONTAINER)
  await containerClient.createIfNotExists()
  return containerClient
}

async function prefix(id) {
  const rec = store.cached(id) || await store.get(id)
  if (!rec) throw new Error(`no meeting ${id}`)
  return rec.storagePrefix || `local/local/${id}`
}

const TYPES = {
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.json': 'application/json',
  '.jsonl': 'application/x-ndjson', '.log': 'text/plain; charset=utf-8', '.webm': 'audio/webm', '.wav': 'audio/wav',
  '.csv': 'text/csv', '.png': 'image/png',
}

async function upload(id, name, body) {
  const blob = (await container()).getBlockBlobClient(`${await prefix(id)}/${name}`)
  await blob.uploadData(body, { blobHTTPHeaders: { blobContentType: TYPES[path.extname(name)] || 'application/octet-stream' } })
}

/**
 * One of a meeting's files as text, or null if there is none. The meeting's
 * own disk first, where the work happens; Blob Storage otherwise.
 */
export async function readText(id, name) {
  if (LIVE_WORK_HERE) {
    try { return await readFile(path.join(store.meetingDir(id), name), 'utf8') }
    catch (e) { if (e.code !== 'ENOENT' || !BLOB) return null }
  }
  if (!BLOB) return null
  try {
    const buf = await (await container()).getBlockBlobClient(`${await prefix(id)}/${name}`).downloadToBuffer()
    return buf.toString('utf8')
  } catch (e) {
    if (e.statusCode === 404) return null
    throw e
  }
}

/** One of a meeting's files as bytes (a screen picture), or null. */
export async function readBuffer(id, name) {
  if (LIVE_WORK_HERE) {
    try { return await readFile(path.join(store.meetingDir(id), name)) }
    catch (e) { if (e.code !== 'ENOENT' || !BLOB) return null }
  }
  if (!BLOB) return null
  try { return await (await container()).getBlockBlobClient(`${await prefix(id)}/${name}`).downloadToBuffer() }
  catch (e) { if (e.statusCode === 404) return null; throw e }
}

/** Write one of a meeting's files, wherever it lives. */
export async function writeText(id, name, text) {
  if (LIVE_WORK_HERE) {
    await mkdir(store.meetingDir(id), { recursive: true })
    await writeFile(path.join(store.meetingDir(id), name), text)
  }
  if (BLOB) await upload(id, name, Buffer.from(text, 'utf8'))
}

/** Remove one of a meeting's files. */
export async function removeFile(id, name) {
  if (LIVE_WORK_HERE) await rm(path.join(store.meetingDir(id), name), { force: true })
  if (BLOB) await (await container()).getBlockBlobClient(`${await prefix(id)}/${name}`).deleteIfExists()
}

/** Remove everything a meeting left behind. Call before the record goes. */
export async function removeAll(id) {
  await rm(store.meetingDir(id), { recursive: true, force: true })
  if (!BLOB) return
  const c = await container()
  const at = `${await prefix(id)}/`
  for await (const b of c.listBlobsFlat({ prefix: at })) await c.getBlockBlobClient(b.name).deleteIfExists()
}

// What has already been copied up, per meeting: file name -> "size:mtime".
const synced = new Map()

/**
 * Copy a meeting's new and changed files up to Blob Storage. The runner calls
 * this every few seconds while the meeting goes on, and once more at the end.
 * The `live` folder (the last few things said to the bot, for troubleshooting)
 * stays behind.
 */
export async function sync(id) {
  if (!BLOB) return 0
  const dir = store.meetingDir(id)
  const done = synced.get(id) || new Map()
  synced.set(id, done)
  let entries
  try { entries = await readdir(dir, { withFileTypes: true }) } catch { return 0 }
  let n = 0
  for (const e of entries) {
    if (!e.isFile() || e.name.endsWith('.tmp')) continue
    const s = await stat(path.join(dir, e.name))
    const mark = `${s.size}:${s.mtimeMs}`
    if (done.get(e.name) === mark) continue
    await upload(id, e.name, await readFile(path.join(dir, e.name)))
    done.set(e.name, mark)
    n++
  }
  return n
}

/** Blob Storage can be reached, for the readiness check. */
export async function blobReady() {
  if (!BLOB) return true
  try { await container(); return true } catch (e) {
    console.error(`[files] Blob Storage unreachable: ${e.message}`)
    return false
  }
}
