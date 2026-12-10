// The text of a document, for Buddy to answer questions about the user's files:
// Word, PowerPoint, Excel and OpenDocument files, PDFs, and plain text (notes,
// CSV, code, web pages). Old binary Office files (.doc, .xls, .ppt) and scanned
// PDFs have no text to take out; pictures go to the model that can see instead.

import { inflateRawSync } from 'node:zlib'
import path from 'node:path'

const TEXT = new Set(['.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.log', '.xml', '.html', '.htm', '.yaml', '.yml',
  '.ini', '.sql', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.cs', '.java', '.go', '.rs', '.rb', '.php', '.ps1',
  '.sh', '.bat', '.css', '.scss', '.vtt', '.srt', '.rtf', '.tex'])
export const IMAGES = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'])

/** The files in a .zip (which .docx, .xlsx and .pptx are), by name: name → () => Buffer. */
export function unzip(buffer) {
  // The central directory is listed at the end; find its record from the back.
  let end = -1
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65_557); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { end = i; break }
  }
  if (end < 0) throw new Error('this file is damaged or not really an Office file')
  const count = buffer.readUInt16LE(end + 10)
  let at = buffer.readUInt32LE(end + 16)
  const files = new Map()
  for (let n = 0; n < count && buffer.readUInt32LE(at) === 0x02014b50; n++) {
    const method = buffer.readUInt16LE(at + 10)
    const size = buffer.readUInt32LE(at + 20)
    const nameLength = buffer.readUInt16LE(at + 28)
    const extra = buffer.readUInt16LE(at + 30)
    const comment = buffer.readUInt16LE(at + 32)
    const local = buffer.readUInt32LE(at + 42)
    const name = buffer.toString('utf8', at + 46, at + 46 + nameLength)
    files.set(name, () => {
      const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28)
      const data = buffer.subarray(start, start + size)
      if (method === 0) return data
      if (method === 8) return inflateRawSync(data, { maxOutputLength: 64 * 1024 * 1024 })
      throw new Error('this file is compressed in a way I can’t read')
    })
    at += 46 + nameLength + extra + comment
  }
  return files
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
const decode = s => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) =>
  e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : (ENTITIES[e] ?? m))

/** Text from Office XML: what is inside the given text tags, a line per paragraph. */
function xmlText(xml, textTag, paragraphTag) {
  return decode(xml
    .replace(new RegExp(`</${paragraphTag}>`, 'g'), '\n')
    .replace(/<w:tab\/>|<a:tab\/>/g, '\t')
    .replace(/<w:br\/>|<a:br\/>/g, '\n')
    .replace(new RegExp(`<${textTag}(?:\\s[^>]*)?>([^<]*)</${textTag}>|<[^>]+>`, 'g'), (m, t) => t ?? ''))
    .replace(/\n{3,}/g, '\n\n').trim()
}

const byNumber = (a, b) => Number(/(\d+)\.xml$/.exec(a)?.[1]) - Number(/(\d+)\.xml$/.exec(b)?.[1])
const read = (files, name) => files.get(name)?.().toString('utf8') || ''

function word(files) {
  const parts = ['word/document.xml', ...[...files.keys()].filter(n => /^word\/(footnotes|endnotes)\.xml$/.test(n))]
  return parts.map(n => xmlText(read(files, n), 'w:t', 'w:p')).filter(Boolean).join('\n\n')
}

function powerPoint(files) {
  const slides = [...files.keys()].filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort(byNumber)
  return slides.map((n, i) => {
    const notes = read(files, n.replace('slides/slide', 'notesSlides/notesSlide'))
    const text = xmlText(read(files, n), 'a:t', 'a:p')
    return `Slide ${i + 1}:\n${text}${notes ? `\nSpeaker notes: ${xmlText(notes, 'a:t', 'a:p').replace(/^\d+$/m, '').trim()}` : ''}`
  }).join('\n\n')
}

function excel(zipped) {
  // Excel writes <c>, but files made by other programs often write <x:c>.
  const files = new Map([...zipped].map(([name, get]) => [name, () => Buffer.from(get().toString('utf8').replace(/<(\/?)[a-z][\w.-]*:/gi, '<$1'))]))
  const shared = [...read(files, 'xl/sharedStrings.xml').matchAll(/<si>([\s\S]*?)<\/si>/g)]
    .map(m => decode([...m[1].matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map(t => t[1]).join('')))
  const names = [...read(files, 'xl/workbook.xml').matchAll(/<sheet\b[^>]*\bname="([^"]*)"/g)].map(m => decode(m[1]))
  const sheets = [...files.keys()].filter(n => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort(byNumber)
  return sheets.map((n, i) => {
    const rows = [...read(files, n).matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)].map(row =>
      [...row[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)].map(([, attrs, inner = '']) => {
        const value = /<v>([^<]*)<\/v>/.exec(inner)?.[1]
        if (/\bt="s"/.test(attrs)) return shared[Number(value)] ?? ''
        if (/\bt="inlineStr"/.test(attrs)) return decode([...inner.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map(t => t[1]).join(''))
        return decode(value ?? '')
      }).join('\t').replace(/\t+$/, ''))
    return `Sheet "${names[i] || i + 1}":\n${rows.filter(Boolean).join('\n')}`
  }).join('\n\n')
}

function openDocument(files) {
  return decode(read(files, 'content.xml')
    .replace(/<\/text:(p|h)>/g, '\n').replace(/<text:tab\/>/g, '\t').replace(/<table:table-cell\b[^>]*\/?>/g, '\t')
    .replace(/<[^>]+>/g, '')).replace(/\n{3,}/g, '\n\n').trim()
}

function plain(buffer, ext) {
  let text = buffer[0] === 0xff && buffer[1] === 0xfe ? buffer.toString('utf16le', 2)
    : buffer.toString('utf8', buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf ? 3 : 0)
  if (ext === '.rtf') text = text.replace(/\\par[d]?\b/g, '\n').replace(/\{\\\*[^{}]*\}|\\[a-z]+-?\d* ?|[{}]/gi, '')
  if (ext === '.html' || ext === '.htm') text = decode(text.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '').replace(/<\/(p|div|li|h\d|tr)>|<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' '))
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

async function pdf(buffer) {
  const { extractText, getDocumentProxy } = await import('unpdf')
  const doc = await getDocumentProxy(new Uint8Array(buffer))
  const { text } = await extractText(doc, { mergePages: false })
  return text.map((t, i) => `Page ${i + 1}:\n${t.trim()}`).join('\n\n')
}

/** The text of a file, given its name (for the kind) and contents. Throws, in words a person understands, if there is none. */
export async function documentText(name, buffer) {
  const ext = path.extname(name).toLowerCase()
  let text
  if (TEXT.has(ext)) text = plain(buffer, ext)
  else if (ext === '.pdf') text = await pdf(buffer)
  else if (['.docx', '.docm', '.dotx'].includes(ext)) text = word(unzip(buffer))
  else if (['.pptx', '.pptm', '.ppsx'].includes(ext)) text = powerPoint(unzip(buffer))
  else if (['.xlsx', '.xlsm'].includes(ext)) text = excel(unzip(buffer))
  else if (['.odt', '.ods', '.odp'].includes(ext)) text = openDocument(unzip(buffer))
  else if (['.doc', '.xls', '.ppt'].includes(ext)) throw new Error(`it’s an old ${ext} file; save it as ${ext}x in Office and I can read it`)
  else throw new Error(`I can’t read ${ext || 'that kind of'} files`)
  if (!text.replace(/(Page|Slide) \d+:|Sheet "[^"]*":/g, '').trim()) {
    throw new Error(ext === '.pdf' ? 'it has no text in it, it’s probably a scan' : 'there’s no text in it')
  }
  return text
}
