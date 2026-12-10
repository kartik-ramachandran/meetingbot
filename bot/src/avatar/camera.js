import { readFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import path from 'node:path'
import { LOOP_SECONDS } from './renderer.js'

/** Render a local, looping camera source before launching the meeting browser. */
export async function createAvatarVideo(browserType, workDir, name, launchOptions = {}) {
  const output = path.join(workDir, 'avatar.y4m')
  const browser = await browserType.launch({ headless: true, args: ['--no-sandbox'], ...launchOptions })
  let encoder
  try {
    const page = await browser.newPage()
    await page.setContent('<canvas width="640" height="360"></canvas>')
    const renderer = await readFile(new URL('./renderer.js', import.meta.url), 'utf8')
    await page.addScriptTag({ content: renderer.replaceAll('export ', '') + '\nwindow.drawAvatar = drawAvatar;' })
    encoder = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'image2pipe', '-framerate', '24', '-i', 'pipe:0', '-pix_fmt', 'yuv420p', '-f', 'yuv4mpegpipe', output], { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] })
    let errorText = '', encoderError
    encoder.stderr.on('data', data => { errorText = (errorText + data).slice(-4000) })
    encoder.stdin.on('error', error => { encoderError = error })
    const finished = new Promise((resolve, reject) => {
      encoder.on('error', reject)
      encoder.on('close', code => code === 0 ? resolve() : reject(new Error(`Avatar encoder exited ${code}: ${errorText}`)))
    })
    // Attach a handler immediately, including when ffmpeg is missing.
    finished.catch(error => { encoderError = error })
    for (let frame = 0; frame < LOOP_SECONDS * 24; frame++) {
      if (encoderError) throw encoderError
      const png = await page.evaluate(({ time, name }) => {
        const canvas = document.querySelector('canvas')
        window.drawAvatar(canvas, time, name)
        return canvas.toDataURL('image/png').split(',')[1]
      }, { time: frame / 24, name })
      if (!encoder.stdin.write(Buffer.from(png, 'base64'))) await once(encoder.stdin, 'drain')
    }
    encoder.stdin.end()
    await finished
    return output
  } finally {
    if (encoder && encoder.exitCode === null) encoder.kill()
    await browser.close()
  }
}
