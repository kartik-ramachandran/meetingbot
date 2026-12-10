import test from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { join, isInCall, turnedAway, teamsGuestPage } from './index.js'

// Pretend meeting pages, served in place of the real sites. Nothing here goes
// to the network.
const button = (text, then = '', attrs = '') => `<button ${attrs} onclick="${then}">${text}</button>`
const lobby = `document.body.innerHTML='Someone will let you in shortly'`
const denied = `document.body.innerHTML='<h1>Sorry, but you were denied access to the meeting.</h1><button>Dismiss</button>'`
const broken = `document.body.innerHTML='We could not find that meeting'`
const teamsPage = then => `<input data-tid="prejoin-display-name-input"><input type=checkbox data-tid="toggle-mute"><input type=checkbox data-tid="toggle-video">`
  + button('Join now', then, 'data-tid="prejoin-join-button"')

async function withPages(pages, run) {
  const executablePath = process.env.CHROMIUM_EXECUTABLE_PATH
  const browser = await chromium.launch({ ...(executablePath ? { executablePath } : process.platform === 'win32' ? { channel: 'msedge' } : {}), args: ['--no-sandbox'] })
  try {
    const page = await browser.newPage()
    const visited = []
    await page.route('**/*', route => {
      const url = route.request().url()
      const [, body] = Object.entries(pages).find(([start]) => url.startsWith(start)) || []
      if (route.request().isNavigationRequest()) visited.push(url.split('?')[0])
      return body == null ? route.abort() : route.fulfill({ contentType: 'text/html', body })
    })
    const began = Date.now()
    await run(page, visited, () => (Date.now() - began) / 1000)
  } finally { await browser.close() }
}

test('the Teams guest page is worked out only from links that say enough', () => {
  const url = new URL(teamsGuestPage('https://teams.microsoft.com/meet/123456789012?p=abc'))
  assert.equal(url.pathname, '/light-meetings/launch')
  const coords = JSON.parse(Buffer.from(url.searchParams.get('coords'), 'base64').toString())
  assert.equal(coords.meetingCode, '123456789012'); assert.equal(coords.passcode, 'abc')
  assert.match(coords.meetingUrl, /^https:\/\/teams\.microsoft\.com\/meet\/123456789012\?p=abc&anon=true/)
  assert.ok(teamsGuestPage('https://teams.microsoft.com/meet/123456789012', 'abc'), 'passcode given separately')
  for (const link of ['https://teams.microsoft.com/meet/123456789012', 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_x/0?p=abc',
    'https://teams.live.com/meet/123456789012?p=abc', 'https://teams.microsoft.com.evil.example/meet/123456789012?p=abc', 'nonsense']) {
    assert.equal(teamsGuestPage(link), null, link)
  }
})

const TEAMS = 'https://teams.microsoft.com/meet/123456789012?p=abc'

test('Teams: straight to the guest page', () => withPages(
  { 'https://teams.microsoft.com/light-meetings/': teamsPage(lobby) }, async (page, visited, took) => {
    await join(page, TEAMS, 'Buddy', { avatar: true })
    assert.deepEqual(visited, ['https://teams.microsoft.com/light-meetings/launch'])
    assert.ok(took() < 5, `took ${took()} s`)
    assert.equal(await isInCall(page), false, 'waiting in the lobby is not being in the meeting')
  }))

test('Teams: when the guest page leads nowhere, the meeting link is used', () => withPages(
  { 'https://teams.microsoft.com/light-meetings/': teamsPage(broken), 'https://teams.microsoft.com/meet/': teamsPage(lobby) }, async (page, visited) => {
    await join(page, TEAMS, 'Buddy', { avatar: true })
    assert.deepEqual(visited, ['https://teams.microsoft.com/light-meetings/launch', 'https://teams.microsoft.com/meet/123456789012'])
    assert.match(await page.locator('body').innerText(), /let you in/)
  }))

test('Teams: when the guest page does not load, the meeting link is used', () => withPages(
  { 'https://teams.microsoft.com/meet/': teamsPage(lobby) }, async (page) => {
    await join(page, TEAMS, 'Buddy', { avatar: true })
    assert.match(await page.locator('body').innerText(), /let you in/)
  }))

test('Teams: refused at the door, it says so and does not knock again', () => withPages(
  { 'https://teams.microsoft.com/light-meetings/': teamsPage(denied), 'https://teams.microsoft.com/meet/': teamsPage(lobby) }, async (page, visited) => {
    await join(page, TEAMS, 'Buddy', { avatar: true })
    assert.deepEqual(visited, ['https://teams.microsoft.com/light-meetings/launch'])
    assert.equal(await isInCall(page), false)
    assert.equal(await turnedAway(page, 'Buddy'), 'Someone in the meeting chose not to let Buddy in.')
  }))

test('waiting is not being refused, and each site has its own words for refusing', () => withPages({}, async page => {
  const says = async text => { await page.setContent(`<p>${text}</p>`); return turnedAway(page, 'Buddy') }
  assert.equal(await says('Someone will let you in shortly'), null)
  assert.equal(await says('Asking to join…'), null)
  assert.match(await says('Someone in the call denied your request to join'), /chose not to let Buddy in/)
  assert.match(await says('You can’t join this video call'), /didn’t let Buddy join/)
  assert.match(await says('No one responded to your request to join the call'), /Nobody answered/)
}))

test('Google Meet: no waiting for things only other sites have', () => withPages(
  { 'https://meet.google.com/': `<input aria-label="Your name">` + button('Join now', lobby) }, async (page, _visited, took) => {
    await join(page, 'https://meet.google.com/abc-defg-hij', 'Buddy', {})
    assert.match(await page.locator('body').innerText(), /let you in/)
    assert.ok(took() < 6, `took ${took()} s`)
  }))

test('Google Meet: the chooser before the join screen is dismissed', () => withPages(
  { 'https://meet.google.com/': `<div id=c>${button('Continue without microphone', `document.querySelector('#c').innerHTML='<input placeholder=name>${'<button onclick=document.body.innerHTML=String.raw`asking-to-join`.replace(/-/g,String.fromCharCode(32))>Ask to join</button>'}'`)}</div>` }, async (page) => {
    await join(page, 'https://meet.google.com/abc-defg-hij', 'Buddy', {})
    assert.match(await page.locator('body').innerText(), /asking to join/)
  }))

test('Zoom: straight to the name box', () => withPages(
  { 'https://zoom.us/wc/join/': `<input id="input-for-name">` + button('Join', lobby) }, async (page, _visited, took) => {
    await join(page, 'https://zoom.us/j/123456789', 'Buddy', {})
    assert.match(await page.locator('body').innerText(), /let you in/)
    assert.ok(took() < 8, `took ${took()} s`)
  }))
