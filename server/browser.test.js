import test from 'node:test'
import assert from 'node:assert/strict'
import { defaultBrowser, programIn, known } from './browser.js'

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', FOX = 'C:\\Program Files\\Mozilla Firefox\\firefox.exe'
const windows = (id, exe) => async key => (/UserChoice$/.test(key) ? id : key === `HKCR\\${id}\\shell\\open\\command` ? `"${exe}" --single-argument %1` : null)

test('the browser is whichever one Windows says is the default', async () => {
  const there = () => true
  assert.deepEqual(await defaultBrowser({ read: windows('MSEdgeHTM', EDGE), there }), { exe: EDGE, channel: 'msedge', name: 'Edge', id: 'edge' })
  assert.equal((await defaultBrowser({ read: windows('ChromeHTML', CHROME), there })).name, 'Chrome')
  assert.equal((await defaultBrowser({ read: windows('BraveHTML', 'C:\\x\\brave.exe'), there })).name, 'Brave')
})

test('a default that cannot be used, or none, falls back to one that can', async () => {
  const there = p => /msedge|firefox/.test(p)
  for (const read of [windows('FirefoxURL-308046B0AF4A39CB', FOX), async () => null, windows('../evil', EDGE)]) assert.equal((await defaultBrowser({ read, there })).name, 'Edge')
  assert.equal(await defaultBrowser({ read: async () => null, there: () => false }), null)
  assert.equal((await defaultBrowser({ read: windows('ChromeHTML', CHROME), there })).name, 'Edge', 'uninstalled since')
})

test('the program is read out of a Windows command', () => {
  assert.equal(programIn(`"${EDGE}" --single-argument %1`), EDGE)
  assert.equal(programIn('C:\\x\\chrome.exe -- "%1"'), 'C:\\x\\chrome.exe')
  for (const none of ['', null, 'rundll32 nonsense']) assert.equal(programIn(none), null)
  assert.equal(known(FOX), null)
})
