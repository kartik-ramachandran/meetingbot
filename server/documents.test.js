import test from 'node:test'
import assert from 'node:assert/strict'
import { deflateRawSync } from 'node:zlib'
import { documentText, unzip } from './documents.js'

/** A .zip made here, as Office would: the entries, then the central directory. */
function zip(entries) {
  const locals = [], centrals = []
  let offset = 0
  for (const [name, content] of Object.entries(entries)) {
    const raw = Buffer.from(content), data = deflateRawSync(raw), nameBytes = Buffer.from(name)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8)
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(nameBytes.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(8, 10)
    central.writeUInt32LE(data.length, 20); central.writeUInt32LE(raw.length, 24); central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt32LE(offset, 42)
    locals.push(local, nameBytes, data)
    centrals.push(central, nameBytes)
    offset += 30 + nameBytes.length + data.length
  }
  const directory = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(entries).length, 8); end.writeUInt16LE(Object.keys(entries).length, 10)
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, end])
}

/** A one-page PDF saying the given words, with a correct cross-reference table. */
function pdf(words) {
  const stream = `BT /F1 12 Tf 72 720 Td (${words}) Tj ET`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let out = '%PDF-1.4\n'
  const at = objects.map((o, i) => { const offset = out.length; out += `${i + 1} 0 obj\n${o}\nendobj\n`; return offset })
  const xref = out.length
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}

test('reads a Word document: paragraphs, tabs and entities', async () => {
  const docx = zip({ 'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>Budget</w:t></w:r><w:r><w:t xml:space="preserve"> for 2027</w:t></w:r></w:p><w:p><w:r><w:t>Total:</w:t><w:tab/><w:t>$1,200 &amp; GST</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>' })
  assert.equal(await documentText('Budget.docx', docx), 'Budget for 2027\nTotal:\t$1,200 & GST\nCell')
})

test('reads a spreadsheet: shared strings, numbers, sheet names, and prefixed tags', async () => {
  const xlsx = zip({
    'xl/workbook.xml': '<workbook><sheets><sheet name="Costs" sheetId="1"/><sheet name="Notes &amp; risks" sheetId="2"/></sheets></workbook>',
    'xl/sharedStrings.xml': '<sst><si><t>Item</t></si><si><t>Cost</t></si><si><r><t>Roof</t></r><r><t xml:space="preserve"> repair</t></r></si></sst>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>4500</v></c></row></sheetData></worksheet>',
    // As some programs other than Excel write it: every tag with a prefix.
    'xl/worksheets/sheet2.xml': '<x:worksheet><x:sheetData><x:row r="1"><x:c r="A1" t="inlineStr"><x:is><x:t>Late delivery</x:t></x:is></x:c><x:c r="B1"/></x:row></x:sheetData></x:worksheet>',
  })
  assert.equal(await documentText('Costs.xlsx', xlsx), 'Sheet "Costs":\nItem\tCost\nRoof repair\t4500\n\nSheet "Notes & risks":\nLate delivery')
})

test('reads slides in order, with speaker notes', async () => {
  const pptx = zip({
    'ppt/slides/slide10.xml': '<p:sld><a:p><a:r><a:t>Last</a:t></a:r></a:p></p:sld>',
    'ppt/slides/slide2.xml': '<p:sld><a:p><a:r><a:t>Second</a:t></a:r></a:p></p:sld>',
    'ppt/notesSlides/notesSlide2.xml': '<p:notes><a:p><a:r><a:t>Say this slowly</a:t></a:r></a:p><a:p><a:r><a:t>2</a:t></a:r></a:p></p:notes>',
  })
  assert.equal(await documentText('Deck.pptx', pptx), 'Slide 1:\nSecond\nSpeaker notes: Say this slowly\n\nSlide 2:\nLast')
})

test('reads a PDF, page by page', async () => {
  assert.match(await documentText('Lease.pdf', pdf('The lease ends on 31 March 2027')), /^Page 1:\nThe lease ends on 31 March 2027/)
})

test('reads text files, with or without a byte-order mark, and strips web pages to their words', async () => {
  assert.equal(await documentText('notes.md', Buffer.from('﻿# Notes\nCall Alex')), '# Notes\nCall Alex')
  assert.equal(await documentText('old.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Hello', 'utf16le')])), 'Hello')
  assert.equal((await documentText('page.html', Buffer.from('<html><style>p{}</style><p>Hi &amp; bye</p><script>x()</script></html>'))).trim(), 'Hi & bye')
})

test('explains what it cannot read', async () => {
  await assert.rejects(documentText('Old.doc', Buffer.from('x')), /old \.doc file; save it as \.docx/)
  await assert.rejects(documentText('setup.exe', Buffer.from('x')), /can’t read \.exe files/)
  await assert.rejects(documentText('broken.docx', Buffer.from('not a zip')), /damaged/)
  await assert.rejects(documentText('empty.docx', zip({ 'word/document.xml': '<w:document><w:body><w:p/></w:body></w:document>' })), /no text/)
})

test('unzip lists the entries and stored (uncompressed) ones read back as they are', () => {
  const files = unzip(zip({ 'a.txt': 'alpha', 'dir/b.xml': '<b/>' }))
  assert.deepEqual([...files.keys()], ['a.txt', 'dir/b.xml'])
  assert.equal(files.get('dir/b.xml')().toString(), '<b/>')
})
