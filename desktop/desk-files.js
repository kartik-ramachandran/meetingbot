// Finding the user's own files when asked: "find the budget spreadsheet I
// worked on last week", "which documents mention Harbour Street?", then "what
// does the second one say?" or "open it".
//
// Searching uses the Windows Search index (the one behind the Start menu), so
// it looks inside documents as well as at their names, in a second or so. If
// indexing is off, Buddy walks the usual folders and matches names only.
//
// Only the user's own folders are searched (their profile, OneDrive included,
// but not AppData), and files that hold keys or passwords are never listed,
// read or opened. The model never names a path: it picks a number from the
// list found here, so nothing it reads can point Buddy at another file.

import { app, shell } from 'electron'
import { execFile } from 'node:child_process'
import { readdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

const KINDS = {
  document: ['.docx', '.doc', '.pdf', '.pptx', '.ppt', '.xlsx', '.xls', '.odt', '.ods', '.odp', '.rtf', '.txt', '.md', '.csv'],
  pdf: ['.pdf'],
  word: ['.docx', '.doc', '.odt', '.rtf'],
  excel: ['.xlsx', '.xlsm', '.xls', '.ods', '.csv'],
  powerpoint: ['.pptx', '.ppt', '.odp'],
  text: ['.txt', '.md', '.csv', '.log', '.json'],
  image: ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'],
}
const IMAGES = new Set(KINDS.image)
const home = () => app.getPath('home')
// Opened in their own app when asked; anything else (programs, scripts,
// shortcuts) is only shown in its folder.
const OPENABLE = new Set([...Object.values(KINDS).flat(), '.mp4', '.mov', '.webm', '.mp3', '.wav', '.m4a', '.vtt', '.html', '.htm'])

// Never listed, read or opened: keys, passwords, sign-ins, and app data.
const PRIVATE_DIR = /[\\/](AppData|\.[^\\/]+|node_modules|\$Recycle\.Bin)([\\/]|$)/i   // dot-folders and dot-files too
const PRIVATE_FILE = /^(\.?env([\s._-].*)?|.*\.env(\..*)?|.*\.(pem|key|pfx|p12|ppk|kdbx|keychain|jks|ovpn|rdp)|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|.*credentials?.*|.*passwords?.*|.*secrets?\b.*)$/i
// Never a document anyone means: half-downloaded files, programs, and installed PowerShell modules.
const CLUTTER = /\.(download|crdownload|partial|tmp|lnk|ini|dll|exe|msi|sys|cab|cat|psd1|psm1|ps1xml)$|[\\/](Windows)?PowerShell[\\/]Modules[\\/]/i

/** Outside the user's folder, in a private folder within it, or a file that holds secrets. */
export function isPrivate(file) {
  const inside = path.relative(home(), file)
  return !inside || inside.startsWith('..') || path.isAbsolute(inside) || PRIVATE_DIR.test(path.sep + inside) || PRIVATE_FILE.test(path.basename(file))
}

const MAX_READ = 20 * 1024 * 1024

/** Where "in my Downloads", "on my desktop" and so on point. */
function places() {
  const at = {}
  for (const name of ['desktop', 'documents', 'downloads', 'pictures', 'videos', 'music']) {
    try { at[name] = app.getPath(name) } catch { /* not on this computer */ }
  }
  return at
}

async function oneDrives() {
  const entries = await readdir(home(), { withFileTypes: true }).catch(() => [])
  return entries.filter(e => e.isDirectory() && /^OneDrive\b/i.test(e.name)).map(e => path.join(home(), e.name))
}

/** The words to look for: letters and numbers only, so nothing reaches the search as anything but words. */
export function searchWords(query) {
  return (String(query || '').normalize('NFC').match(/[\p{L}\p{N}][\p{L}\p{N}._-]*/gu) || [])
    .filter(w => !/^(file|files|document|documents|doc|docs|my|the|a|an|of|for|about|with|in|on)$/i.test(w))
    .slice(0, 6).map(w => w.slice(0, 40))
}

/** The Windows Search query (SQL for the index). Everything in it is either fixed or made safe above. */
export function indexQuery({ words, extensions, since, scope }) {
  const where = [
    `SCOPE='file:${scope.replace(/\\/g, '/').replace(/'/g, "''")}'`,
    `System.ItemType <> 'Directory'`,
  ]
  if (extensions?.length) where.push(`(${extensions.map(e => `System.FileExtension = '${e}'`).join(' OR ')})`)
  if (since) where.push(`System.DateModified >= '${since.toISOString().slice(0, 10)}'`)
  if (words.length) {
    const contents = words.map(w => `"${w}*"`).join(' AND ')
    const names = words.map(w => `System.FileName LIKE '%${w}%'`).join(' AND ')
    where.push(`(CONTAINS(*, '${contents}') OR (${names}))`)
  }
  return `SELECT TOP 80 System.ItemPathDisplay, System.DateModified, System.Size FROM SYSTEMINDEX WHERE ${where.join(' AND ')} ` +
    `ORDER BY ${words.length ? 'System.Search.Rank DESC, ' : ''}System.DateModified DESC`
}

const SEARCH_SCRIPT = `
$c = New-Object -ComObject ADODB.Connection
$c.Open("Provider=Search.CollatorDSO;Extended Properties='Application=Windows';")
$rs = $c.Execute($env:BUDDY_SEARCH)
$out = @()
while (-not $rs.EOF) {
  $out += [pscustomobject]@{ path = $rs.Fields.Item(0).Value; modified = ([datetime]$rs.Fields.Item(1).Value).ToString('o'); size = $rs.Fields.Item(2).Value }
  $rs.MoveNext()
}
$rs.Close(); $c.Close()
ConvertTo-Json -InputObject @($out) -Compress`

let scriptFile = null
async function searchIndex(sql) {
  if (!scriptFile) {
    scriptFile = path.join(app.getPath('temp'), 'buddy-search.ps1')
    await writeFile(scriptFile, SEARCH_SCRIPT)
  }
  const out = await new Promise((resolve, reject) => execFile('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptFile],
    { env: { ...process.env, BUDDY_SEARCH: sql }, timeout: 15_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
    (error, stdout) => (error ? reject(error) : resolve(stdout))))
  return JSON.parse(out.trim() || '[]').filter(f => f.path)
}

/** Without the index: walk the folders, matching names only, for a few seconds at most. */
async function walk(roots, { words, extensions, since }) {
  const found = [], deadline = Date.now() + 5000
  const queue = roots.map(dir => ({ dir, depth: 0 }))
  const lower = words.map(w => w.toLowerCase())
  let seen = 0
  while (queue.length && Date.now() < deadline && seen < 60_000 && found.length < 200) {
    const { dir, depth } = queue.shift()
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const e of entries) {
      seen++
      const full = path.join(dir, e.name)
      if (e.name.startsWith('.') || isPrivate(full)) continue
      if (e.isDirectory()) { if (depth < 8) queue.push({ dir: full, depth: depth + 1 }); continue }
      if (!e.isFile()) continue
      const name = e.name.toLowerCase()
      if (extensions?.length && !extensions.includes(path.extname(name))) continue
      if (!lower.every(w => name.includes(w))) continue
      const info = await stat(full).catch(() => null)
      if (!info || (since && info.mtime < since)) continue
      found.push({ path: full, modified: info.mtime.toISOString(), size: info.size })
    }
  }
  return found.sort((a, b) => b.modified.localeCompare(a.modified))
}

/**
 * Find files. Returns up to ten, best first: { path, name, folder, modified, size }.
 * `kind` is one of KINDS or 'any'; `place` narrows it to a folder ("downloads").
 */
export async function findFiles({ query, kind, sinceDays, place }) {
  const words = searchWords(query)
  const extensions = KINDS[kind] || null
  const since = Number(sinceDays) > 0 ? new Date(Date.now() - Math.min(Number(sinceDays), 3650) * 86_400_000) : null
  const named = place && (place === 'onedrive' ? (await oneDrives())[0] : places()[place])
  const scope = named || home()
  if (!words.length && !extensions && !since) return { files: [], why: 'what to look for' }

  let found, how = 'index'
  try {
    found = await searchIndex(indexQuery({ words, extensions, since, scope }))
  } catch (error) {
    console.warn('[files] Windows Search:', error.message.split('\n')[0])
    found = null
  }
  if (!found?.length) {
    // Not indexed (or indexing off): look by name in the usual folders.
    const roots = named ? [named] : [...new Set([places().desktop, places().documents, places().downloads, ...await oneDrives()].filter(Boolean))]
    const walked = await walk(roots, { words, extensions, since })
    if (walked.length || !found) { found = walked; how = 'names' }
  }

  const unique = new Map()
  for (const f of found) {
    if (isPrivate(f.path) || CLUTTER.test(f.path) || unique.has(f.path.toLowerCase())) continue
    unique.set(f.path.toLowerCase(), f)
  }
  const files = [...unique.values()].slice(0, 10).map(f => ({
    path: f.path,
    name: path.basename(f.path),
    folder: path.relative(home(), path.dirname(f.path)) || 'your user folder',
    modified: f.modified,
    size: Number(f.size) || 0,
  }))
  return { files, total: unique.size, how }
}

/** A file found earlier, read for the assistant: { name, modified, data (base64), image }. */
export async function readFound(file) {
  if (isPrivate(file.path)) throw new Error(`I don’t read ${file.name}: it may hold passwords or keys`)
  const info = await stat(file.path)
  if (info.size > MAX_READ) throw new Error(`${file.name} is too big for me to read (over 20 MB)`)
  const data = await readFile(file.path)
  return { name: file.name, modified: info.mtime.toISOString(), data: data.toString('base64'), image: IMAGES.has(path.extname(file.name).toLowerCase()) }
}

/** Open a file found earlier in its own app, or show it in its folder. */
export async function openFound(file, inFolder) {
  if (isPrivate(file.path)) throw new Error(`I don’t open ${file.name}`)
  if (inFolder || !OPENABLE.has(path.extname(file.name).toLowerCase())) {
    shell.showItemInFolder(file.path)
    return 'folder'
  }
  const error = await shell.openPath(file.path)
  if (error) throw new Error(error)
  return 'opened'
}
