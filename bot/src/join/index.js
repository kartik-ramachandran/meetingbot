// Getting into the meeting.
//
// Each platform's web client has its own way in, and all of them change without
// warning. The flows below are written to be forgiving: every selector is tried
// from a list, anything optional is allowed to fail, and a step that cannot find
// what it expects says so rather than throwing, so a changed button gives us a
// readable log line instead of a silent no-show.
//
// None of this is an official API. Google Meet has no bot API at all, which is
// why joining as a guest in a browser is the only route that covers it.

import { randomUUID } from 'node:crypto'

const NAME_FIELDS = [
  '[data-tid="prejoin-display-name-input"]',
  'input[aria-label*="name" i]',
  'input[placeholder*="name" i]',
  'input[name="name"]',
  '#name',
]

/**
 * The first of these to be on the page, or null after `timeout`. Looks for all
 * of them at once: waiting for each in turn made joining Meet take a minute,
 * most of it spent on names only Teams uses.
 */
async function firstVisible(page, selectors, timeout) {
  const until = Date.now() + timeout
  for (;;) {
    for (const selector of selectors) {
      if (await page.locator(selector).first().isVisible().catch(() => false)) return selector
    }
    if (Date.now() >= until) return null
    await page.waitForTimeout(100)
  }
}

/** Do this to the first of these that lets it be done, within `timeout`. */
async function onFirst(page, selectors, timeout, act) {
  const until = Date.now() + timeout
  let left = selectors
  while (left.length) {
    const selector = await firstVisible(page, left, Math.max(0, until - Date.now()))
    if (!selector) return null
    try { await act(page.locator(selector).first()); return selector }
    catch { left = left.filter(s => s !== selector) }
  }
  return null
}

/** Click the first of these that exists and is enabled. */
async function clickAny(page, selectors, { timeout = 8000, label = 'button' } = {}) {
  const clicked = await onFirst(page, selectors, timeout, el => el.click({ timeout: 4000 }))
  console.log(clicked ? `[join] clicked ${label}: ${clicked}` : `[join] could not find ${label}`)
  return Boolean(clicked)
}

async function fillAny(page, selectors, value, { timeout = 8000 } = {}) {
  const filled = await onFirst(page, selectors, timeout, el => el.fill(value, { timeout: 4000 }))
  if (filled) console.log(`[join] filled name via ${filled}`)
  return Boolean(filled)
}

/**
 * Set an on/off switch that knows its own state. Teams' join screen uses
 * checkbox switches (data-tid toggle-mute / toggle-video) whose only label is
 * a title like "Mute mic"; clicking blindly would flip whatever state it is
 * in, so read it first. Returns false if the switch is not on this page.
 */
async function setSwitch(page, selector, on, label) {
  const el = page.locator(selector).first()
  try {
    if (!await el.isVisible({ timeout: 1000 })) return false
    if (await el.isChecked() !== on) await el.click({ force: true, timeout: 3000 })
    console.log(`[join] ${label} ${on ? 'on' : 'off'}`)
    return true
  } catch {
    return false
  }
}

/**
 * Microphone off unless the bot talks: then it is on, carrying the bot's own
 * voice line (silent between replies) rather than a real device. Camera on
 * with the avatar whenever there is one. Run on the join screen and again once
 * admitted, because the meeting view has its own controls.
 */
export async function configureMedia(page, { avatar = false, mic = false } = {}) {
  // Switches with state (Teams' join screen).
  const micSet = await setSwitch(page, '[data-tid="toggle-mute"]', mic, 'microphone')
  const camSet = await setSwitch(page, '[data-tid="toggle-video"]', avatar, 'camera')

  // Buttons named for what they do next (Meet, Zoom, Teams in the meeting).
  // A button offering "Mute" means the mic is on, so pressing it mutes.
  if (!micSet) await ensureMic(page, mic)
  if (camSet) return
  const cameraButtons = avatar
    ? ['[aria-label*="Turn on camera" i]', '[title^="Turn camera on" i]',
      '[data-is-muted="true"][aria-label*="camera" i]', '[aria-label*="Start video" i]']
    : ['[aria-label*="Turn off camera" i]', '[title^="Turn camera off" i]',
      '[data-is-muted="false"][aria-label*="camera" i]', '[aria-label*="Stop video" i]']
  await clickAny(page, cameraButtons, {
    timeout: 1000, label: avatar ? 'camera on (may already be on)' : 'camera off (may already be off)',
  })
}

/**
 * Put the microphone in the state wanted, using the control that offers the
 * opposite: "Unmute" is showing only while muted. Returns true if pressed.
 */
export async function ensureMic(page, on) {
  const offers = on
    ? ['button[aria-label^="Unmute" i]', 'button[title^="Unmute" i]', '[aria-label*="Turn on microphone" i]',
      '[data-is-muted="true"][aria-label*="microphone" i]']
    : ['[aria-label*="Turn off microphone" i]', '[title^="Mute mic" i]', '[title^="Mute (" i]',
      'button[aria-label^="Mute" i]:not([aria-label*="Unmute" i])', '[data-is-muted="false"][aria-label*="microphone" i]']
  for (const selector of offers) {
    const el = page.locator(selector).first()
    try {
      if (!await el.isVisible({ timeout: 500 })) continue
      await el.click({ timeout: 2000 })
      console.log(`[join] microphone ${on ? 'on' : 'off'} via ${selector}`)
      return true
    } catch { /* not this one */ }
  }
  return false
}

/**
 * Runs in the page before the meeting client loads: keep a list of its peer
 * connections, so we can ask whether a live video track is actually being sent.
 */
export const WATCH_CONNECTIONS = `(() => {
  const Native = window.RTCPeerConnection
  if (!Native || window.__botConnections) return
  window.__botConnections = []
  // A Proxy, not a replacement function: the client may subclass
  // RTCPeerConnection or check instanceof, and a Proxy keeps both working.
  // (A plain wrapper around AudioContext broke a Teams call outright.)
  const ts = () => new Date().toISOString().slice(11, 19)
  window.RTCPeerConnection = new Proxy(Native, {
    construct(target, args, newTarget) {
      const pc = Reflect.construct(target, args, newTarget)
      const n = window.__botConnections.push(pc)
      console.log('[bot-media] ' + ts() + ' call connection #' + n + ' opened')
      pc.addEventListener('connectionstatechange', () =>
        console.log('[bot-media] ' + ts() + ' call connection #' + n + ' ' + pc.connectionState))
      return pc
    },
  })
  // How video is attached to the call, which differs by client.
  const P = Native.prototype
  const note = (what, track) => track && track.kind === 'video'
    && console.log('[bot-media] ' + what + ' video ' + track.readyState + ' ' + (track.getSettings ? JSON.stringify(track.getSettings()).slice(0, 80) : ''))
  const addTrack = P.addTrack
  P.addTrack = function (track, ...rest) { note('addTrack', track); return addTrack.call(this, track, ...rest) }
  const addTransceiver = P.addTransceiver
  P.addTransceiver = function (what, ...rest) { note('addTransceiver', typeof what === 'string' ? null : what); return addTransceiver.call(this, what, ...rest) }
  const replaceTrack = RTCRtpSender.prototype.replaceTrack
  RTCRtpSender.prototype.replaceTrack = function (track) { note('replaceTrack', track); return replaceTrack.call(this, track) }

  // Report every camera request and what came back, so a camera that works on
  // the join screen and not in the call says why.
  const md = navigator.mediaDevices
  if (md && md.getUserMedia) {
    const gum = md.getUserMedia.bind(md)
    md.getUserMedia = async (constraints) => {
      const wanted = JSON.stringify(constraints && constraints.video)
      try {
        const stream = await gum(constraints)
        if (constraints && constraints.video) {
          const t = stream.getVideoTracks()[0]
          const st = t && t.getSettings ? t.getSettings() : {}
          console.log('[bot-media] camera ok ' + (t ? t.label + ' ' + st.width + 'x' + st.height + ' ' + t.readyState : 'no track') + ' for ' + wanted)
          if (t) t.addEventListener('ended', () => console.log('[bot-media] camera track ended'))
        }
        return stream
      } catch (e) {
        if (constraints && constraints.video) console.log('[bot-media] camera FAILED ' + e.name + ': ' + e.message + ' for ' + wanted)
        throw e
      }
    }
  }
})()`

/**
 * What the call is actually carrying: audio coming in (is the meeting reaching
 * us?) and going out (is our voice leaving?). Logged through the call so a
 * silent recording says whether Teams stopped sending or the page stopped
 * playing.
 */
export async function audioReport(page) {
  try {
    return await page.evaluate(async () => {
      const parts = []
      for (const [i, pc] of (window.__botConnections || []).entries()) {
        if (pc.connectionState === 'closed') continue
        const stats = await pc.getStats()
        stats.forEach(r => {
          if (r.kind !== 'audio') return
          if (r.type === 'inbound-rtp') parts.push(`#${i} in: ${r.packetsReceived} pkts, level ${(r.audioLevel ?? 0).toFixed(3)}, energy ${(r.totalAudioEnergy ?? 0).toFixed(3)}`)
          if (r.type === 'outbound-rtp') parts.push(`#${i} out: ${r.packetsSent} pkts`)
          if (r.type === 'media-source') parts.push(`#${i} voice level ${(r.audioLevel ?? 0).toFixed(3)}`)
        })
        parts.push(`#${i} ${pc.connectionState}`)
      }
      // Is the page actually playing what arrives? Paused or muted elements are silence.
      const media = [...document.querySelectorAll('audio, video')].filter(m => m.srcObject)
        .map(m => `${m.tagName.toLowerCase()}${m.paused ? ' paused' : ' playing'}${m.muted ? ' muted' : ''}`)
      return (parts.join(' | ') || 'no open call connections') + ` | page media: ${media.join(', ') || 'none'}`
    })
  } catch (e) {
    return `could not read call stats: ${e.message}`
  }
}

/** Is a live camera track going out on any connection? */
async function sendingVideo(page) {
  try {
    return await page.evaluate(() => (window.__botConnections || []).some(pc =>
      pc.connectionState !== 'closed' && pc.getSenders().some(s =>
        s.track && s.track.kind === 'video' && s.track.readyState === 'live' && s.track.enabled)))
  } catch {
    return false
  }
}

/**
 * Make sure the avatar is on camera once in the meeting. Check what is really
 * being sent, press the camera control if nothing is, and check again — each
 * client labels that control differently (Teams' is just "Camera").
 */
export async function ensureCamera(page, { quiet = false } = {}) {
  if (!quiet) await page.waitForTimeout(2000)
  // The control names the action it would take, so "Turn camera off" means
  // the camera is on. Press only when it offers to turn the camera on.
  const offerOn = page.locator([
    'button[aria-label*="Turn camera on" i]',
    'button[aria-label*="Turn on camera" i]',
    'button[title^="Turn camera on" i]',
    'button[aria-label*="Start video" i]',
  ].join(', ')).first()
  if (await offerOn.isVisible({ timeout: 1000 }).catch(() => false)) {
    await offerOn.click({ timeout: 3000 }).catch(() => {})
    console.log('[join] camera was off; turned it back on')
    await page.waitForTimeout(3000)
  } else if (quiet) {
    return true
  } else {
    console.log('[join] the meeting shows the camera as on')
  }
  const sending = await sendingVideo(page)
  console.log(`[join] video going out: ${sending ? 'yes' : 'no'}`)
  return sending
}

async function joinGoogleMeet(page, url, botName, options) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 })
  // Meet sometimes offers a chooser before the green room.
  const chooser = ['button:has-text("Continue without")', 'button:has-text("Dismiss")']
  const joinButtons = [
    'button:has-text("Ask to join")',
    'button:has-text("Join now")',
    '[aria-label="Ask to join"]',
    '[aria-label="Join now"]',
  ]
  const ready = await firstVisible(page, [...chooser, ...NAME_FIELDS, ...joinButtons], 20000)
  if (chooser.includes(ready)) await clickAny(page, chooser, { timeout: 1000, label: 'pre-join dismiss' })

  await fillAny(page, NAME_FIELDS, botName, { timeout: 5000 })
  await configureMedia(page, options)

  const joined = await clickAny(page, joinButtons, { timeout: 20000, label: 'join' })

  if (!joined) throw new Error('Could not find the join button on Google Meet')
}

const PASSCODE_FIELDS = [
  '#input-for-pwd',                          // Zoom's web client
  'input[aria-label*="passcode" i]',
  'input[placeholder*="passcode" i]',
  'input[name*="passcode" i]',
  'input[aria-label*="password" i]',
  'input[type="password"]',
]

/**
 * Type the meeting's passcode if the page asks for one. Returns true if it
 * did. The value is never logged.
 */
async function enterPasscode(page, passcode, { timeout = 5000 } = {}) {
  if (!passcode) return false
  const field = page.locator(PASSCODE_FIELDS.join(', ')).first()
  if (!await field.isVisible({ timeout }).catch(() => false)) return false
  await field.fill(passcode, { timeout: 4000 })
  console.log('[join] entered the meeting passcode')
  return true
}

/**
 * Teams' guest page for this meeting, or null when the link is not one it can
 * be worked out from. An ordinary link loads the whole of Teams, about five
 * seconds' worth, only to find out we are a guest and come here instead.
 */
export function teamsGuestPage(link, passcode = '') {
  let url
  try { url = new URL(link) } catch { return null }
  const code = /^\/meet\/(\d{9,})\/?$/.exec(url.pathname)?.[1]
  const p = url.searchParams.get('p') || passcode
  if (url.hostname !== 'teams.microsoft.com' || !code || !p) return null
  const shared = { p, anon: 'true', launchAgent: 'join_launcher_web', lightExperience: 'true', correlationId: randomUUID() }
  const meetingUrl = `https://teams.microsoft.com/meet/${code}?${new URLSearchParams({ ...shared })}`
  const coords = Buffer.from(JSON.stringify({ meetingUrl, meetingCode: code, passcode: p })).toString('base64')
  return `https://teams.microsoft.com/light-meetings/launch?${new URLSearchParams({ ...shared, agent: 'web', coords, deeplinkId: randomUUID() })}`
}

const TEAMS_JOIN = ['[data-tid="prejoin-join-button"]', 'button:has-text("Join now")']

/**
 * Whether pressing Join got somewhere: the lobby, the meeting, a call being
 * set up, or a refusal (no reason to knock again).
 */
async function gotThrough(page, timeout) {
  const until = Date.now() + timeout
  while (Date.now() < until) {
    if (await inLobby(page) || await isInCall(page) || await turnedAway(page, '')) return true
    if (await page.evaluate(() => (window.__botConnections || []).some(pc => pc.connectionState !== 'closed')).catch(() => false)) return true
    await page.waitForTimeout(250)
  }
  return false
}

/**
 * The quick way in. False if it did not work, for the ordinary way to be tried:
 * the guest page shows a Join button even for a meeting that does not exist,
 * so what counts is where pressing it leads.
 */
async function joinTeamsDirectly(page, guestPage, botName, options) {
  try {
    await page.goto(guestPage, { waitUntil: 'commit', timeout: 20000 })
    if (!await fillAny(page, NAME_FIELDS, botName, { timeout: 15000 })) return false
    await configureMedia(page, options)
    if (!await clickAny(page, TEAMS_JOIN, { timeout: 10000, label: 'join' })) return false
    return await gotThrough(page, 15000)
  } catch (e) {
    console.log(`[join] the guest page failed: ${e.message.split('\n')[0].replace(/https?:\S+/g, '(link)')}`)
    // The browser shows its own error page a moment later, which would cut
    // short opening anything else before then.
    await page.waitForTimeout(500).catch(() => {})
    return false
  }
}

async function joinTeams(page, url, botName, options) {
  const guestPage = teamsGuestPage(url, options.passcode)
  if (guestPage) {
    if (await joinTeamsDirectly(page, guestPage, botName, options)) return
    console.log('[join] could not go straight to the guest page; using the meeting link')
  }
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 })

  // A Teams link without its passcode opens a "meeting passcode" page first.
  if (await enterPasscode(page, options.passcode, { timeout: 8000 })) {
    await clickAny(page, [
      'button:has-text("Join meeting")',
      'button:has-text("Continue")',
      'button:has-text("Next")',
    ], { timeout: 5000, label: 'continue after passcode' })
  }

  // Teams used to push its desktop app with a "continue in this browser"
  // page first. Current links go straight to the pre-join screen, so only
  // look for that button if the name field has not appeared on its own —
  // otherwise it costs the full timeout of every selector, for nothing.
  const nameField = page.locator(NAME_FIELDS.join(', ')).first()
  const straightIn = await nameField.waitFor({ state: 'visible', timeout: 20000 }).then(() => true, () => false)
  if (!straightIn) {
    await clickAny(page, [
      'button:has-text("Continue on this browser")',
      'button:has-text("Join on the web instead")',
      'a:has-text("Join on the web instead")',
    ], { timeout: 5000, label: 'use the web client' })
  }

  await fillAny(page, NAME_FIELDS, botName, { timeout: 20000 })
  await configureMedia(page, options)

  const joined = await clickAny(page, TEAMS_JOIN, { timeout: 20000, label: 'join' })

  if (!joined) throw new Error('Could not find the join button on Teams')
}

async function joinZoom(page, url, botName, options) {
  // The plain link opens the desktop client; the web client lives under /wc/join.
  const web = url.replace(/\/j\//, '/wc/join/')
  await page.goto(web, { waitUntil: 'domcontentloaded', timeout: 60000 })

  const inBrowser = ['a:has-text("Join from your browser")', 'button:has-text("Join from your browser")']
  const nameFields = ['#input-for-name', ...NAME_FIELDS]
  if (inBrowser.includes(await firstVisible(page, [...nameFields, ...inBrowser], 20000))) {
    await clickAny(page, inBrowser, { timeout: 1000, label: 'join from browser' })
  }

  await fillAny(page, nameFields, botName, { timeout: 20000 })
  // Zoom asks for the passcode on the same page as the name.
  await enterPasscode(page, options.passcode, { timeout: 6000 })

  const joined = await clickAny(page, [
    'button:has-text("Join")',
    '#joinBtn',
  ], { timeout: 20000, label: 'join' })

  if (!joined) throw new Error('Could not find the join button on Zoom')
  await configureMedia(page, options)
}

/** Pick the flow from the link, the same way the server classifies it. */
export function platformOf(url) {
  const u = (url || '').toLowerCase()
  if (u.includes('meet.google.')) return 'google'
  if (u.includes('teams.microsoft.') || u.includes('teams.live.')) return 'microsoft'
  if (u.includes('zoom.us') || u.includes('zoom.com')) return 'zoom'
  return 'other'
}

export async function join(page, url, botName, options = {}) {
  const platform = platformOf(url)
  console.log(`[join] ${platform} as "${botName}"`)

  switch (platform) {
    case 'google': return joinGoogleMeet(page, url, botName, options)
    case 'microsoft': return joinTeams(page, url, botName, options)
    case 'zoom': return joinZoom(page, url, botName, options)
    default:
      // Unknown platform: open it and try the generic name-and-join shape.
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 })
      await fillAny(page, NAME_FIELDS, botName, { timeout: 15000 })
      await configureMedia(page, options)
      await clickAny(page, ['button:has-text("Join")'], { timeout: 15000, label: 'join' })
  }
}

/**
 * Waiting-room wording on each platform. The lobby has a Leave button too, so
 * without this the bot counts itself admitted the moment it asks to join and
 * starts recording silence while it waits.
 */
const LOBBY_TEXT = /let you in|waiting for (the )?(host|organi[sz]er)|asking to join|waiting to be admitted|we've let people in the meeting know you're waiting|when the meeting starts/i

// What each client says to someone it will not let in, and what that means.
const TURNED_AWAY = [
  [/denied access to the meeting|(denied|declined) your request|request to join (was|has been) (denied|declined)|host (has )?(denied|declined|removed) you/i,
    name => `Someone in the meeting chose not to let ${name} in.`],
  [/no ?one responded to your request/i, name => `Nobody answered ${name}’s request to join.`],
  [/you can[’']t join this (video )?call/i, name => `The meeting didn’t let ${name} join.`],
]

/**
 * Why we are not being let in, if the page says so, or null. Only for while
 * waiting: in the meeting, people's own words are on the page too.
 */
export async function turnedAway(page, botName) {
  const text = await page.locator('body').innerText({ timeout: 2000 }).catch(() => '')
  return TURNED_AWAY.find(([words]) => words.test(text))?.[1](botName) ?? null
}

/** Whether the page says the meeting is over, or that we are no longer in it. */
export async function meetingOver(page) {
  const text = await page.locator('body').innerText({ timeout: 2000 }).catch(() => '')
  return /\b(meeting|call) (has )?ended\b|removed (you )?from (the|this) (meeting|call)|you(['’]ve| have) been removed|you(['’]ve| have)? left the (meeting|call)/i.test(text)
}

/** Whether the page is showing video that comes over the call: somebody's camera or screen, not ours. */
export async function showsVideo(page) {
  const looks = await Promise.all(page.frames().slice(0, 10).map(frame => frame.evaluate(() => {
    const incoming = new Set()
    for (const pc of window.__botConnections || []) {
      if (pc.connectionState === 'closed') continue
      for (const r of pc.getReceivers()) if (r.track?.kind === 'video' && r.track.readyState === 'live' && !r.track.muted) incoming.add(r.track.id)
    }
    return [...document.querySelectorAll('video')].some(v => v.videoWidth && v.getClientRects().length
      && v.srcObject?.getVideoTracks?.().some(t => incoming.has(t.id)))
  }).catch(() => false)))
  return looks.some(Boolean)
}

/** How many people the client's own People button counts, the bot included, or null if it does not say. */
export async function peopleCount(page) {
  return page.evaluate(() => {
    const button = document.querySelector('#roster-button, [data-tid="roster-button"], button[aria-label^="People" i], button[aria-label*="participants" i]')
    const count = /\d+/.exec(button?.innerText || '')?.[0]
    return count ? Number(count) : null
  }).catch(() => null)
}

async function inLobby(page) {
  try {
    const text = await page.locator('body').innerText({ timeout: 2000 })
    return LOBBY_TEXT.test(text)
  } catch {
    return false
  }
}

/**
 * Whether we appear to be in the call. Used to notice being admitted from a
 * waiting room, and later to notice being removed or the meeting ending.
 */
export async function isInCall(page) {
  if (await inLobby(page)) return false
  const inCallMarkers = [
    '[aria-label*="Leave call" i]',
    '[aria-label*="Hang up" i]',
    'button:has-text("Leave")',
    '[data-tid="hangup-button"]',
    '#hangup-button',
    '#footer__leave-btn',
  ]
  for (const selector of inCallMarkers) {
    try {
      if (await page.locator(selector).first().isVisible({ timeout: 1000 })) return true
    } catch { /* keep looking */ }
  }
  return false
}
