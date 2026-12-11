// The window nobody sees, that hears a call for desktop/listen.js: the
// microphone, and what the computer plays. It opens only when asked to, and
// closes when told to.

const SEGMENT_MS = 25_000
let sound = null, streams = [], context = null, timer = null

async function listen() {
  // What the computer plays. Windows gives it along with a picture of the
  // screen, which is thrown away at once.
  const computer = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } })
  streams.push(computer)
  for (const t of computer.getVideoTracks()) { t.stop(); computer.removeTrack(t) }
  if (!computer.getAudioTracks().length) throw new Error('no-sound')
  // The microphone Windows uses for calls, if it has one for that.
  const inputs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput')
  const mic = await navigator.mediaDevices.getUserMedia({ audio: { ...(inputs.some(d => d.deviceId === 'communications') ? { deviceId: 'communications' } : {}), echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
  streams.push(mic)

  context = new AudioContext()
  await context.resume()
  sound = new CallSound(context.sampleRate)
  // Side by side, so that who said what can be told apart: left, you; right, them.
  const both = context.createChannelMerger(2), one = () => { const g = context.createGain(); g.channelCount = 1; g.channelCountMode = 'explicit'; return g }
  const left = one(), right = one()
  context.createMediaStreamSource(mic).connect(left); left.connect(both, 0, 0)
  context.createMediaStreamSource(computer).connect(right); right.connect(both, 0, 1)
  const ear = context.createScriptProcessor(4096, 2, 1)
  ear.onaudioprocess = e => sound.add(e.inputBuffer.getChannelData(0), e.inputBuffer.getChannelData(1))
  both.connect(ear)
  ear.connect(context.destination)          // it only runs when connected; it plays silence
  timer = setInterval(() => { void send() }, SEGMENT_MS)
  // Unplugged, or stopped by Windows.
  for (const s of streams) for (const t of s.getTracks()) t.addEventListener('ended', () => window.listener.lost())
  setInterval(() => sound && window.listener.level({ heard: sound.heard, quietMs: sound.nowMs - sound.lastLoudMs, othersQuietMs: sound.nowMs - sound.lastOthersMs }), 5000)
  return true
}

async function send() {
  const part = sound?.take()
  if (part) await window.listener.segment(part)
}

async function finish() {
  clearInterval(timer)
  await send()
  sound = null
  for (const s of streams) for (const t of s.getTracks()) t.stop()
  await context?.close().catch(() => {})
  return true
}
