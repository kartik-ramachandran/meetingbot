import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { chromium } from 'playwright-core'
import { createAvatarVideo } from './camera.js'
import { configureMedia } from '../join/index.js'

test('avatar renders and streams through Chromium camera, including loop rollover', { timeout: 90000 }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'avatar-test-'))
  let browser
  const launchOptions = process.env.CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } : {}
  try {
    const video = await createAvatarVideo(chromium, directory, 'Meeting companion', launchOptions)
    const header = (await readFile(video)).subarray(0, 100).toString()
    assert.match(header, /^YUV4MPEG2 W640 H360 F24:1/)
    browser = await chromium.launch({ ...launchOptions, args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${video}`] })
    const page = await browser.newPage({ permissions: ['camera', 'microphone'] })
    await page.route('https://avatar.test/', route => route.fulfill({ contentType: 'text/html', body: '<video autoplay muted></video><canvas width="640" height="360"></canvas>' }))
    await page.goto('https://avatar.test/')
    const settings = await page.evaluate(async () => {
      const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false })
      const video = document.querySelector('video')
      video.srcObject = stream; await video.play()
      return stream.getVideoTracks()[0].getSettings()
    })
    assert.equal(settings.width, 640); assert.equal(settings.height, 360)
    const snapshot = () => page.evaluate(() => {
      const canvas = document.querySelector('canvas')
      canvas.getContext('2d').drawImage(document.querySelector('video'), 0, 0)
      return canvas.toDataURL()
    })
    const first = await snapshot()
    await page.waitForTimeout(1000)
    assert.notEqual(await snapshot(), first, 'camera frames must animate')
    await page.waitForTimeout(12000)
    assert.equal(await page.evaluate(() => document.querySelector('video').srcObject.getVideoTracks()[0].readyState), 'live')
    const looped = await snapshot()
    await page.waitForTimeout(300)
    assert.notEqual(await snapshot(), looped, 'camera must keep animating after the file ends')

    await page.setContent(`<button aria-label="Unmute microphone">Mic</button><button aria-label="Turn on camera">Camera</button><script>
      window.micClicks = 0; document.querySelectorAll('button')[0].onclick = () => window.micClicks++;
      document.querySelectorAll('button')[1].onclick = event => event.target.setAttribute('aria-label', event.target.getAttribute('aria-label') === 'Turn on camera' ? 'Turn off camera' : 'Turn on camera');
    </script>`)
    await configureMedia(page, { avatar: true })
    assert.equal(await page.evaluate(() => window.micClicks), 0, 'must never unmute the mic')
    assert.equal(await page.locator('button').nth(1).getAttribute('aria-label'), 'Turn off camera')
    await configureMedia(page, { avatar: false })
    assert.equal(await page.locator('button').nth(1).getAttribute('aria-label'), 'Turn on camera')
  } finally {
    await browser?.close()
    await rm(directory, { recursive: true, force: true })
  }
})
