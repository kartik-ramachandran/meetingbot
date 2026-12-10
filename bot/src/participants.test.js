import test from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { readRoom, SpeakerTracker } from './participants.js'

const launch = () => {
  const executablePath = process.env.CHROMIUM_EXECUTABLE_PATH
  return chromium.launch({ ...(executablePath ? { executablePath } : process.platform === 'win32' ? { channel: 'msedge' } : {}), args: ['--no-sandbox'] })
}
const tile = (attrs, inside) => `<div ${attrs} style="position:relative;width:400px;height:220px">${inside}</div>`
const talking = people => people.filter(p => p.speaking).map(p => p.name)
const names = people => people.map(p => p.name).sort()

test('Google Meet: everyone is named, not only the bot, and the sound bars show who talks', async () => {
  const browser = await launch()
  try {
    const page = await browser.newPage()
    await page.setContent(
      tile('data-participant-id="spaces/a/devices/1"', '<span data-self-name="Buddy" class="notranslate">Buddy</span>')
      + tile('data-participant-id="spaces/a/devices/2"', '<i class="google-symbols notranslate">mic_off</i><span class="notranslate">Priya Shah</span><div class="Oaajhc" style="width:20px;height:20px"></div>')
      + tile('data-participant-id="spaces/a/devices/3"', '<span class="icon notranslate">more_vert</span><span class="notranslate">Sam Lee</span><div id="bars" style="width:20px;height:20px"></div>'))
    let room = await readRoom(page, { botName: 'Buddy' })
    assert.deepEqual(names(room), ['Buddy', 'Priya Shah', 'Sam Lee'])
    assert.deepEqual(talking(room), ['Priya Shah'])
    // A release with new class names: Sam's bars are still seen to move.
    await page.evaluate(async () => {
      document.querySelector('.Oaajhc').className = 'silent'
      for (let i = 0; i < 6; i++) { document.querySelector('#bars').className = `x${i}`; await new Promise(r => setTimeout(r, 90)) }
    })
    room = await readRoom(page, { botName: 'Buddy' })
    assert.deepEqual(talking(room), ['Sam Lee'])
    await page.waitForTimeout(1300)
    assert.deepEqual(talking(await readRoom(page, { botName: 'Buddy' })), [])
  } finally { await browser.close() }
})

test('Zoom: the name under the picture, and the picture given to whoever talks', async () => {
  const browser = await launch()
  try {
    const page = await browser.newPage()
    const avatar = name => `<div class="video-avatar__avatar"><div class="video-avatar__avatar-footer"><span>${name}</span></div></div>`
    await page.setContent(`<div class="speaker-bar-container__video-frame">${avatar('Priya Shah')}</div>
      <div class="single-main-container__video-frame">${avatar('Sam Lee (Host)')}</div>`)
    let room = await readRoom(page)
    assert.deepEqual(names(room), ['Priya Shah', 'Sam Lee'])
    assert.deepEqual(talking(room), ['Sam Lee'])
    await page.setContent(`<div class="speaker-bar-container__video-frame speaker-bar-container__video-frame--active">${avatar('Priya Shah')}</div>
      <div class="speaker-bar-container__video-frame">${avatar('Sam Lee')}</div>`)
    assert.deepEqual(talking(await readRoom(page)), ['Priya Shah'])
  } finally { await browser.close() }
})

test('Teams: named pictures, and the bot known by its own name marked as a guest', async () => {
  const browser = await launch()
  try {
    const page = await browser.newPage()
    await page.setContent(
      tile('data-stream-type="Video" data-tid="Priya Shah"', '<div data-tid="voice-level-stream-outline" class="vdi-frame-occlusion"></div>')
      + tile('data-stream-type="Video" data-tid="Sam Lee"', '<div data-tid="voice-level-stream-outline"></div>')
      + tile('data-stream-type="Video" data-tid="Buddy (Unverified)"', '')
      + tile('data-stream-type="Video" data-tid="video-stream-2"', ''))
    const room = await readRoom(page, { botName: 'Buddy' })
    assert.deepEqual(names(room), ['Buddy', 'Priya Shah', 'Sam Lee'])
    assert.deepEqual(talking(room), ['Priya Shah'])
  } finally { await browser.close() }
})

test('who was there is taken from the whole recording, not from a last look after everyone has left', () => {
  const tracker = new SpeakerTracker(null, { botName: 'Buddy' })
  const look = (atMs, present) => ({ atMs, present, speakers: [], available: present.length > 0 })
  tracker.samples = [...Array(24)].map((_, i) => look(i * 400, i === 3 ? ['Buddy', 'Kim', 'Pop-up'] : ['Buddy', 'Kim']))
    .concat([...Array(12)].map((_, i) => look(9600 + i * 400, [])))
  assert.deepEqual(tracker.attendance({ startMs: 0, endMs: 14200 }), [{ name: 'Buddy' }, { name: 'Kim' }])
  assert.deepEqual(tracker.attendance({ startMs: 10000, endMs: 14200 }), [])
  // For the live voice: who is there now and who is talking, never the bot.
  tracker.samples.push({ atMs: 14400, present: ['Buddy', 'Kim'], speakers: ['Kim'], available: true })
  assert.deepEqual(tracker.room(14400), { people: ['Kim'], talking: ['Kim'] })
  assert.deepEqual(tracker.room(14800), { people: ['Kim'], talking: [] })
  assert.equal(tracker.room(60_000), null, 'a page that says nothing is not an empty room')
  assert.deepEqual(Object.keys(tracker.context({ startMs: 0, endMs: 14200 }).timeline[0]).sort(), ['atMs', 'available', 'speakers'])
})

test('participant extraction handles platform layouts, iframes, Unicode and exact names', async () => {
  const browser = await launch()
  try {
    const page = await browser.newPage()
    await page.setContent(`
      <div data-participant-id="g1" data-is-speaking="true"><span data-self-name="王芳">王芳</span><span>01:23</span></div>
      <div data-tid="participant-item"><span data-tid="displayName">Ann</span></div>
      <div data-tid="participant-item"><span data-tid="displayName">Anne</span><i data-tid="participant-speaking">Speaking</i></div>
      <div class="participants-item speaker-active"><span class="participants-item__display-name">Zoë</span></div>
      <div style="display:none" data-participant-id="hidden"><span data-self-name="Hidden">Hidden</span></div>
      <iframe srcdoc='<div data-participant-id="nested"><span data-self-name="Iframe guest">Iframe guest</span></div>'></iframe>`)
    await page.locator('iframe').waitFor()
    await page.waitForTimeout(100)
    const people = await readRoom(page)
    assert.deepEqual(people.filter(p => p.speaking).map(p => p.name).sort(), ['Anne', 'Zoë', '王芳'].sort())
    assert.ok(people.some(p => p.name === 'Iframe guest'))
    assert.ok(!people.some(p => p.name === 'Hidden' || p.name.includes('01:23')))
    await page.setContent('<div aria-label="Anne is speaking"></div><div data-tid="participant-item"><span data-tid="displayName">Ann</span></div>')
    const next = await readRoom(page)
    assert.equal(next.find(p => p.name === 'Ann').speaking, false)
    assert.equal(next.find(p => p.name === 'Anne').speaking, true)
    await page.setContent('<div>Meeting layout changed</div>')
    assert.deepEqual(await readRoom(page), [])
    // New Teams: no known markers, just tiles with a name in the bottom-left
    // corner, and a coloured frame round whoever is talking.
    await page.setContent(`<div style="display:flex;gap:8px">
      <div class="t" style="position:relative;width:400px;height:220px;background:#333">
        <div style="position:absolute;inset:0;border:3px solid rgb(127,133,245)"></div>
        <span style="position:absolute;left:8px;bottom:8px;color:#fff">Priya Shah</span></div>
      <div class="t" style="position:relative;width:400px;height:220px;background:#333">
        <span style="position:absolute;left:8px;bottom:8px;color:#fff">Kartik Ramachandran</span>
        <span style="position:absolute;right:8px;top:8px;color:#fff">01:08</span></div>
      </div><nav style="height:40px"><button>Chat</button><button>People</button></nav>`)
    const tiles = await readRoom(page)
    assert.deepEqual(tiles.map(p => p.name).sort(), ['Kartik Ramachandran', 'Priya Shah'])
    assert.equal(tiles.find(p => p.name === 'Priya Shah').speaking, true)
    assert.equal(tiles.find(p => p.name === 'Kartik Ramachandran').speaking, false)
  } finally { await browser.close() }
})
