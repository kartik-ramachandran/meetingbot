import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'
import { virtualMediaScript } from './virtual-camera.js'
import { characterMotion } from './renderer.js'


// What Teams did to the old file-based camera: open it on the join screen,
// stop it, open it again for the call asking for a particular device, and
// send it over a peer connection. The avatar has to survive all of that.
for (const avatarStyle of ['robot', 'eve', 'walle', 'spongebob', 'alexa']) test(`${avatarStyle} camera survives being stopped and reopened, and arrives over WebRTC`, { timeout: 60000 }, async () => {
  const launchOptions = process.env.CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } : {}
  const browser = await chromium.launch({
    ...launchOptions,
    args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  })
  try {
    const context = await browser.newContext({ permissions: ['camera', 'microphone'] })
    await context.addInitScript(await virtualMediaScript('Test Companion', { avatarStyle }))
    const page = await context.newPage()
    await page.route('https://meet.test/', r => r.fulfill({
      contentType: 'text/html',
      body: '<video id=remote autoplay muted playsinline></video><canvas width=640 height=360></canvas>',
    }))
    await page.goto('https://meet.test/')

    const result = await page.evaluate(async () => {
      // Join screen: preview, then the client stops it.
      const preview = await navigator.mediaDevices.getUserMedia({ video: true, audio: true })
      const previewAudio = preview.getAudioTracks().length
      preview.getTracks().forEach(t => t.stop())

      // In the call: reopen, naming a device, and send it to a second peer.
      const devices = await navigator.mediaDevices.enumerateDevices()
      const cam = devices.find(d => d.kind === 'videoinput')
      const call = await navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: cam?.deviceId } } })
      const a = new RTCPeerConnection(); const b = new RTCPeerConnection()
      a.onicecandidate = e => e.candidate && b.addIceCandidate(e.candidate)
      b.onicecandidate = e => e.candidate && a.addIceCandidate(e.candidate)
      const received = new Promise(resolve => { b.ontrack = e => resolve(e.streams[0] || new MediaStream([e.track])) })
      a.addTrack(call.getVideoTracks()[0], call)
      await a.setLocalDescription(await a.createOffer()); await b.setRemoteDescription(a.localDescription)
      await b.setLocalDescription(await b.createAnswer()); await a.setRemoteDescription(b.localDescription)

      const video = document.getElementById('remote')
      video.srcObject = await received
      await new Promise(r => { video.onloadeddata = r })
      const canvas = document.querySelector('canvas')
      const frame = () => { canvas.getContext('2d').drawImage(video, 0, 0, 640, 360); return canvas.toDataURL() }
      const pixel = () => { const d = canvas.getContext('2d').getImageData(320, 180, 1, 1).data; return d[0] + d[1] + d[2] }
      await new Promise(r => setTimeout(r, 1000))
      const first = frame(); const brightness = pixel()
      window.__botListening({ listening: true })
      await new Promise(r => setTimeout(r, 1000))
      window.__botListening({ listening: false, acknowledge: true })
      return {
        previewAudio,
        callTrack: call.getVideoTracks()[0].readyState,
        width: video.videoWidth,
        animates: frame() !== first,
        notBlack: brightness > 30,
      }
    })

    assert.equal(result.previewAudio, 1, 'audio must still come from the real (fake) microphone')
    assert.equal(result.callTrack, 'live', 'reopened camera must be live after the preview was stopped')
    // WebRTC starts small and scales up as bandwidth allows; any real size will do.
    assert.ok(result.width >= 160, `far end must get a picture (got ${result.width}px wide)`)
    assert.ok(result.notBlack, 'the far end must receive a picture, not black')
    assert.ok(result.animates, 'the avatar must keep moving at the far end')
  } finally {
    await browser.close()
  }
})

for (const style of ['robot', 'eve', 'walle', 'spongebob', 'alexa']) test(`${style}: listening and nodding visibly change the face, and reduced motion suppresses the nod`, async () => {
  const launchOptions = process.env.CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } : {}
  const browser = await chromium.launch({ ...launchOptions, args: ['--no-sandbox'] })
  try {
    const page = await browser.newPage()
    await page.setContent('<canvas width="960" height="540"></canvas>')
    const renderer = await readFile(new URL('./renderer.js', import.meta.url), 'utf8')
    await page.addScriptTag({ content: renderer.replaceAll('export ', '') })
    const frames = await page.evaluate(style => {
      const canvas = document.querySelector('canvas')
      const render = (pose, reduced = false) => {
        drawAvatar(canvas, 1, 'Notetaker', reduced, pose, { style })
        return canvas.toDataURL()
      }
      return { idle: render({}), listening: render({ listening: true }), nod: render({ nod: .5 }),
        reduced: render({}, true), reducedNod: render({ nod: .5 }, true) }
    }, style)
    assert.notEqual(frames.idle, frames.listening)
    assert.notEqual(frames.idle, frames.nod)
    assert.equal(frames.reduced, frames.reducedNod)
  } finally { await browser.close() }
})

/** A one-second 440 Hz tone as a WAV file, so the test needs no fixtures. */
function toneWav(seconds = 1, rate = 24000) {
  const samples = Math.round(seconds * rate)
  const buf = Buffer.alloc(44 + samples * 2)
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + samples * 2, 4); buf.write('WAVE', 8)
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34)
  buf.write('data', 36); buf.writeUInt32LE(samples * 2, 40)
  for (let i = 0; i < samples; i++) buf.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * i / rate) * 12000), 44 + i * 2)
  return buf.toString('base64')
}

// The bot's voice: silent until it has something to say, then the reply must
// reach the far end of a call, audibly.
test('bot voice is silent between replies and a spoken reply arrives over WebRTC', { timeout: 60000 }, async () => {
  const launchOptions = process.env.CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } : {}
  const browser = await chromium.launch({
    ...launchOptions,
    args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  })
  try {
    const context = await browser.newContext({ permissions: ['camera', 'microphone'] })
    await context.addInitScript(await virtualMediaScript('Test Companion', { voice: true }))
    const page = await context.newPage()
    await page.route('https://meet.test/', r => r.fulfill({ contentType: 'text/html', body: '<p>call</p>' }))
    await page.goto('https://meet.test/')

    const levels = await page.evaluate(async (wav) => {
      const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true }, video: false })
      const a = new RTCPeerConnection(); const b = new RTCPeerConnection()
      a.onicecandidate = e => e.candidate && b.addIceCandidate(e.candidate)
      b.onicecandidate = e => e.candidate && a.addIceCandidate(e.candidate)
      const received = new Promise(resolve => { b.ontrack = e => resolve(new MediaStream([e.track])) })
      a.addTrack(mic.getAudioTracks()[0], mic)
      await a.setLocalDescription(await a.createOffer()); await b.setRemoteDescription(a.localDescription)
      await b.setLocalDescription(await b.createAnswer()); await a.setRemoteDescription(b.localDescription)

      // Listen at the far end. (Chrome only pulls remote audio when it is played.)
      const remote = await received
      const sink = new Audio(); sink.srcObject = remote; sink.muted = true; sink.play().catch(() => {})
      const ctx = new AudioContext(); await ctx.resume()
      const analyser = ctx.createAnalyser(); analyser.fftSize = 2048
      ctx.createMediaStreamSource(remote).connect(analyser)
      const level = () => { const d = new Float32Array(2048); analyser.getFloatTimeDomainData(d); return Math.max(...d.map(Math.abs)) }
      const peak = async ms => { let p = 0; const end = Date.now() + ms; while (Date.now() < end) { p = Math.max(p, level()); await new Promise(r => setTimeout(r, 20)) } return p }

      await new Promise(r => setTimeout(r, 1500))
      const quiet = await peak(700)
      const saying = window.__botSay(wav)
      const loud = await peak(900)
      const seconds = await saying
      return { track: mic.getAudioTracks()[0].readyState, quiet, loud, seconds }
    }, toneWav())

    assert.equal(levels.track, 'live')
    assert.ok(levels.quiet < 0.01, `must be silent between replies (peak ${levels.quiet})`)
    assert.ok(levels.loud > 0.05, `the reply must be heard at the far end (peak ${levels.loud})`)
    assert.ok(levels.seconds > 0.9, 'the whole reply must play')
  } finally {
    await browser.close()
  }
})


test('character personality blinks, waves, turns only when idle, and respects reduced motion', () => {
  assert.equal(characterMotion(4.8, 4.8).blink, 0)
  assert.equal(characterMotion(4, 4).blink, 1)
  assert.ok(characterMotion(6.5, 6.5).wave > .5)
  assert.ok(characterMotion(15, 15).curious > .1)
  assert.equal(characterMotion(23, 23).spin, 0)
  assert.equal(characterMotion(25, 25).spin, Math.PI)
  assert.equal(characterMotion(27, 27).spin, 0)
  for (const state of ['listening', 'speaking', 'thinking', 'moving']) {
    const pose = characterMotion(25, 25, false, { [state]: true })
    assert.equal(pose.spin, 0, state)
    assert.equal(pose.wave, 0, state)
  }
  assert.deepEqual(characterMotion(25, 25, true), characterMotion(4.8, 4.8, true))
})


test('activity resets the rendered idle turn and reduced motion freezes all characters', async () => {
  const browser = await chromium.launch(process.env.CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } : {})
  try {
    const page = await browser.newPage()
    await page.addScriptTag({ content: (await readFile(new URL('./renderer.js', import.meta.url), 'utf8')).replaceAll('export ', '') })
    for (const style of ['eve', 'walle', 'spongebob', 'alexa']) {
      const frames = await page.evaluate(style => {
        const canvas = document.createElement('canvas'); canvas.width = 480; canvas.height = 270
        const render = (seconds, expression = {}, reduced = false) => {
          drawAvatar(canvas, seconds, '', reduced, expression, { style })
          return canvas.toDataURL()
        }
        render(0)
        const turn = render(25)
        const interrupted = render(25, { listening: true })
        const resumed = render(26)
        render(0)
        // A fresh idle clock at the same absolute time must show the same front pose.
        render(26, { listening: true })
        const reset = render(26)
        const frozenA = render(4.8, {}, true), frozenB = render(25, {}, true)
        return { turn, interrupted, resumed, reset, frozenA, frozenB }
      }, style)
      assert.notEqual(frames.turn, frames.interrupted)
      assert.equal(frames.resumed, frames.reset, `${style}: speech must restart the idle timer`)
      assert.equal(frames.frozenA, frames.frozenB, `${style}: reduced motion must freeze the entire character`)
    }
  } finally { await browser.close() }
})

test('2D characters animate each companion activity inside the desktop crop', async () => {
  const browser = await chromium.launch(process.env.CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } : {})
  try {
    const page = await browser.newPage()
    await page.addScriptTag({ content: (await readFile(new URL('./renderer.js', import.meta.url), 'utf8')).replaceAll('export ', '') })
    for (const style of ['eve', 'walle', 'spongebob', 'alexa']) {
      const frames = await page.evaluate(style => {
        function render(seconds, expression = {}, reduced = false) {
          const canvas = document.createElement('canvas'); canvas.width = 960; canvas.height = 540
          drawAvatar(canvas, seconds, '', reduced, expression, { style, transparent: true })
          const pixels = canvas.getContext('2d').getImageData(0, 0, 960, 540).data
          let outside = 0
          for (let y = 0; y < 540; y++) for (let x = 0; x < 960; x++) {
            if ((x < 270 || x >= 690 || y < 70 || y >= 530) && pixels[(y * 960 + x) * 4 + 3]) outside++
          }
          return { image: canvas.toDataURL(), outside }
        }
        return {
          idle: render(1), blink: render(4.8),
          activities: ['moving', 'greeting', 'listening', 'thinking', 'speaking'].map(state => render(1, { [state]: true })),
          walk: render(1.2, { moving: true }),
          frozen: [render(1, { moving: true, speaking: true, flying: 1 }, true), render(9, { moving: true, speaking: true, flying: 1 }, true)],
        }
      }, style)
      for (const frame of [frames.blink, ...frames.activities]) {
        assert.notEqual(frame.image, frames.idle.image, `${style}: activity must be visible`)
        assert.equal(frame.outside, 0, `${style}: character must fit desktop crop`)
      }
      assert.notEqual(frames.walk.image, frames.activities[0].image)
      assert.equal(frames.frozen[0].image, frames.frozen[1].image)
    }
  } finally { await browser.close() }
})
