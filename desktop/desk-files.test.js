import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

// A pretend user folder, so the search below walks it rather than the real one.
const home = mkdtempSync(path.join(tmpdir(), 'buddy-files-'))
for (const [file, text] of Object.entries({
  'Documents/Budget 2027.xlsx': 'x',
  'Documents/Old budget notes.docx': 'x',
  'Documents/Lease.pdf': 'x',
  'Downloads/budget-invoice.pdf': 'x',
  'Documents/.env': 'SECRET=1',
  'Documents/budget.pem': 'key',
  'AppData/Roaming/budget.docx': 'x',
  'OneDrive - Example/Plans/Budget plan.pptx': 'x',
  'Documents/node_modules/budget/readme.md': 'x',
  'Downloads/budget (1).xlsx.crdownload': 'x',
  'Documents/PowerShell/Modules/Budget/budget-help.txt': 'x',
})) {
  mkdirSync(path.join(home, path.dirname(file)), { recursive: true })
  writeFileSync(path.join(home, file), text)
}
const paths = { home, desktop: path.join(home, 'Desktop'), documents: path.join(home, 'Documents'), downloads: path.join(home, 'Downloads'), temp: tmpdir() }
mock.module('electron', { namedExports: { app: { getPath: name => paths[name] ?? home }, shell: {} } })
const { searchWords, indexQuery, isPrivate, findFiles } = await import('./desk-files.js')

test('search words are letters and numbers only, without filler', () => {
  assert.deepEqual(searchWords("find my o'brien; DROP TABLE 'budget' files"), ['find', 'o', 'brien', 'DROP', 'TABLE', 'budget'])
  assert.deepEqual(searchWords('the Q3-2027 report.v2 for Māori Housing'), ['Q3-2027', 'report.v2', 'Māori', 'Housing'])
  assert.deepEqual(searchWords(null), [])
})

test('the index query looks in names and contents, inside the user folder only', () => {
  const sql = indexQuery({ words: ['harbour', 'street'], extensions: ['.pdf', '.docx'], since: new Date('2026-09-01T00:00:00Z'), scope: "C:\\Users\\O'Brien" })
  assert.match(sql, /SCOPE='file:C:\/Users\/O''Brien'/)
  assert.match(sql, /\(System\.FileExtension = '\.pdf' OR System\.FileExtension = '\.docx'\)/)
  assert.match(sql, /System\.DateModified >= '2026-09-01'/)
  assert.match(sql, /CONTAINS\(\*, '"harbour\*" AND "street\*"'\) OR \(System\.FileName LIKE '%harbour%' AND System\.FileName LIKE '%street%'\)/)
  assert.match(sql, /ORDER BY System\.Search\.Rank DESC, System\.DateModified DESC$/)
  assert.doesNotMatch(indexQuery({ words: [], scope: 'C:\\Users\\a' }), /CONTAINS|Rank/)
})

test('files with keys, passwords or app data, and anything outside the user folder, are private', () => {
  const at = file => path.join(home, ...file.split('/'))
  for (const file of ['.ssh/id_ed25519', 'AppData/Roaming/Buddy/notetaker.env', 'Documents/.env.local', 'Documents/server.pem',
    'Documents/Passwords.xlsx', 'Vault.kdbx', 'code/.git/config', '.claude/.credentials.json', 'Downloads/env 1.PROD',
    'Downloads/prod.env.bak', 'Documents/client_secret.json', 'Documents/Azure credential notes.docx']) {
    assert.equal(isPrivate(at(file)), true, file)
  }
  assert.equal(isPrivate(path.join(path.dirname(home), 'someone-else', 'Budget.xlsx')), true)
  assert.equal(isPrivate(home), true)
  for (const file of ['Documents/Budget 2027.xlsx', 'Documents/Environment plan.docx', 'Documents/Envelope.pdf', 'Documents/Secretary notes.docx']) {
    assert.equal(isPrivate(at(file)), false, file)
  }
})

test('without the index, it finds files by name in the usual folders and OneDrive, never private ones', async () => {
  const { files } = await findFiles({ query: 'budget', kind: 'any' })
  assert.deepEqual(files.map(f => f.name).sort(), ['Budget 2027.xlsx', 'Budget plan.pptx', 'Old budget notes.docx', 'budget-invoice.pdf'])
  assert.equal(files.find(f => f.name === 'Budget plan.pptx').folder, path.join('OneDrive - Example', 'Plans'))
})

test('it narrows by kind and by folder, and asks what to look for when told nothing', async () => {
  assert.deepEqual((await findFiles({ query: 'budget', kind: 'pdf' })).files.map(f => f.name), ['budget-invoice.pdf'])
  assert.deepEqual((await findFiles({ kind: 'pdf', place: 'documents', sinceDays: 7 })).files.map(f => f.name), ['Lease.pdf'])
  assert.equal((await findFiles({ query: 'the files', kind: 'any' })).why, 'what to look for')
})
