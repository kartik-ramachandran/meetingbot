// The bot's camera and microphone, made inside the meeting page.
//
// Camera: the first version rendered a clip to a file and had Chromium
// pretend it was a webcam. That showed on the join screen and then vanished
// in the call: clients reopen the camera when you are admitted, and the
// reopened fake device sent nothing while the client still showed the camera
// as on. This draws the avatar onto a canvas in the page and answers every
// camera request with that canvas's stream. There is no device to reopen or
// lose, whatever the client asks for, on any platform.
//
// Microphone: when the bot talks, every microphone request gets a live line
// from a Web Audio graph that is silent until the bot has something to say.
// window.__botSay(base64 WAV) plays a reply into it. Without talking, the
// microphone is left to Chromium's fake device and kept muted.

import { readFile } from 'node:fs/promises'

const FPS = 24

/**
 * A script for context.addInitScript: runs in every frame before the meeting
 * client loads, and replaces getUserMedia's camera (and, when talking, its
 * microphone) with the bot's own.
 */
export async function virtualMediaScript(name, { voice = false, avatarStyle = 'robot' } = {}) {
  const style = 'robot'   // Buddy's own robot is the only character
  const renderer = (await readFile(new URL('./renderer.js', import.meta.url), 'utf8'))
    .replaceAll('export ', '')
  const expressions = (await readFile(new URL('./expression.js', import.meta.url), 'utf8')).replaceAll('export ', '')

  return `(() => {
  if (window.__botCamera || typeof MediaDevices === 'undefined' || !MediaDevices.prototype.getUserMedia) return
  ${renderer}
  ${expressions}
  const expression = createExpressionController()
  let saying = false
  window.__botListening = activity => {
    if (!saying && !streaming.size) expression.update(activity)
  }
  const NAME = ${JSON.stringify(String(name))}
  const VOICE = ${voice ? 'true' : 'false'}
  const sources = new Map()
  const avatar = { style: ${JSON.stringify(style)}, entrance: true }


  // What size the client asked for. Clients ask for exact sizes (Teams wants
  // 1280x720, min and max) and may refuse to send a smaller picture, which a
  // real webcam could never have returned. So draw at the size asked for.
  function sizeFor(video) {
    const pick = (c, fallback) => {
      if (typeof c === 'number') return c
      if (c && typeof c === 'object') return c.exact || c.ideal || c.max || c.min || fallback
      return fallback
    }
    const w = Math.min(1920, Math.max(320, Math.round(pick(video && video.width, 1280))))
    const h = Math.min(1080, Math.max(180, Math.round(pick(video && video.height, w * 9 / 16))))
    return [w, h]
  }

  // One canvas and one stream per size, started on first use. Every request
  // gets a clone, so a client stopping its copy cannot stop the avatar.
  function avatarStream(video) {
    const [w, h] = sizeFor(video)
    const key = w + 'x' + h
    if (!sources.has(key)) {
      const canvas = document.createElement('canvas')
      canvas.width = w
      canvas.height = h
      const start = performance.now()
      const draw = () => drawAvatar(canvas, (performance.now() - start) / 1000, NAME, false, { ...expression.pose(saying || streaming.size > 0), speaking: saying || streaming.size > 0 }, avatar)
      draw()
      setInterval(draw, ${Math.round(1000 / FPS)})
      sources.set(key, canvas.captureStream(${FPS}))
    }
    return sources.get(key)
  }

  // The voice: one audio context whose output is a stream, not the speakers,
  // so the bot never hears itself in its own recording.
  let voiceCtx = null, voiceOut = null, speaking = Promise.resolve()
  function voiceStream() {
    if (!voiceOut) {
      voiceCtx = new AudioContext({ sampleRate: 48000 })
      voiceOut = voiceCtx.createMediaStreamDestination()
      // A constant, inaudible source keeps the line alive between replies;
      // some clients treat a track that never carries samples as dead.
      const hum = voiceCtx.createConstantSource()
      hum.offset.value = 0
      hum.connect(voiceOut)
      hum.start()
    }
    return voiceOut.stream
  }

  // Replies wait their turn; talking over the bot drops them (see __botHush).
  let said = null, hushedAt = 0
  window.__botSay = (base64) => {
    const asked = hushedAt
    speaking = speaking.then(async () => {
      if (asked !== hushedAt) return 0
      voiceStream()
      if (voiceCtx.state !== 'running') await voiceCtx.resume()
      const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0))
      const buffer = await voiceCtx.decodeAudioData(bytes.buffer)
      const src = voiceCtx.createBufferSource()
      src.buffer = buffer
      src.connect(voiceOut)
      saying = true
      said = src
      try { await new Promise(done => { src.onended = done; src.start() }) }
      finally { saying = false; said = null }
      return buffer.duration
    })
    return speaking
  }

  // Streamed speech: raw 24 kHz PCM16 pieces, played back to back as they
  // arrive, so the first word goes out before the reply is finished.
  let streamAt = 0
  const streaming = new Set()
  window.__botStream = (base64) => {
    voiceStream()
    if (voiceCtx.state !== 'running') voiceCtx.resume()
    const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0))
    const samples = new Int16Array(bytes.buffer, 0, bytes.byteLength >> 1)
    const buffer = voiceCtx.createBuffer(1, samples.length, 24000)
    const channel = buffer.getChannelData(0)
    for (let i = 0; i < samples.length; i++) channel[i] = samples[i] / 32768
    const src = voiceCtx.createBufferSource()
    src.buffer = buffer
    src.connect(voiceOut)
    // A small cushion on the first piece so network jitter does not stutter.
    streamAt = Math.max(streamAt, voiceCtx.currentTime + 0.05)
    src.start(streamAt)
    streamAt += buffer.duration
    streaming.add(src)
    src.onended = () => streaming.delete(src)
  }
  // Someone started talking over the bot: stop mid-word.
  window.__botHush = () => {
    hushedAt++
    try { said?.stop() } catch {}
    for (const src of streaming) { try { src.stop() } catch {} }
    streaming.clear()
    streamAt = 0
  }

  // Patch the shared prototype, not navigator.mediaDevices itself: clients
  // like Teams keep their own reference to the function and never look at
  // the instance property again.
  const proto = MediaDevices.prototype
  const native = proto.getUserMedia
  proto.getUserMedia = async function (constraints = {}) {
    if (!constraints) return native.call(this, constraints)
    const tracks = []
    if (constraints.audio) {
      if (VOICE) tracks.push(voiceStream().getAudioTracks()[0].clone())
      else tracks.push(...(await native.call(this, { audio: constraints.audio })).getAudioTracks())
    }
    if (constraints.video) {
      tracks.push(avatarStream(constraints.video).getVideoTracks()[0].clone())
      console.log('[bot-media] camera request answered with the avatar')
    }
    if (VOICE && constraints.audio) console.log('[bot-media] microphone request answered with the bot voice')
    return new MediaStream(tracks)
  }
  window.__botCamera = true
})()`
}

/** The camera alone, as before: no voice. */
export const virtualCameraScript = name => virtualMediaScript(name)
