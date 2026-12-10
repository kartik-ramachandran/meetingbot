// Talking to Buddy, in the robot's window: listening, the conversation bubble,
// hands-free "Hey Buddy", and recording the screen. Loaded after
// companion-renderer.js and uses its root, bridge, say() and hush().
//
// Listening is done here, in the page, with the microphone at 16 kHz. A
// sentence ends when the speaker has been quiet for about a second; it is sent
// as a WAV to the app, which transcribes it and asks the configured AI what to
// say and do (see the server's assistant.js).

const RATE = 16000
const FRAME = RATE / 50                   // 20 ms
const talk = { state: 'idle', handsFree: false, onScreen: false, speakingUntil: 0, utter: null, waitTimer: null }
let mic = null

const $ = id => document.getElementById(id)

function setBubble(title, text, mode) {
  reminder = { kind: 'assistant' }
  $('title').textContent = title
  $('message').textContent = text || ''
  $('primary').textContent = 'Done ✓'
  $('snooze').hidden = true
  $('notes').hidden = true
  $('again').hidden = mode !== 'answer'
  root.dataset.prop = 'none'
  root.classList.toggle('listening', mode === 'listening')
  root.classList.toggle('thinking', mode === 'thinking')
  root.classList.add('chatting')
  document.querySelector('.bubble').setAttribute('aria-label', 'Talking to Buddy')
}

/** Walk on, if not already here, and show the bubble. */
function appear(corner) {
  if (talk.onScreen && !leaving) return
  leaving = false
  clearTimeout(arrival); clearTimeout(wave); clearTimeout(exit)
  root.className = corner === 'left' ? 'left' : ''
  void root.offsetWidth
  root.classList.add('entering')
  arrival = setTimeout(() => { root.classList.remove('entering') }, 1800)
  talk.onScreen = true
}

// --- The microphone, and telling speech from silence -------------------------

async function startMic() {
  if (mic) return mic.ready
  mic = { frames: [] }
  mic.ready = (async () => {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
    const ctx = new AudioContext({ sampleRate: RATE })
    const source = ctx.createMediaStreamSource(stream)
    const node = ctx.createScriptProcessor(2048, 1, 1)
    let pending = new Float32Array(0)
    node.onaudioprocess = ev => {
      const input = ev.inputBuffer.getChannelData(0)
      const joined = new Float32Array(pending.length + input.length)
      joined.set(pending); joined.set(input, pending.length)
      let i = 0
      for (; i + FRAME <= joined.length; i += FRAME) onFrame(joined.slice(i, i + FRAME))
      pending = joined.slice(i)
    }
    source.connect(node)
    node.connect(ctx.destination)          // a processor only runs while connected; it outputs silence
    Object.assign(mic, { stream, ctx, source, node, noise: 0.004 })
  })()
  try { await mic.ready } catch (error) { mic = null; throw error }
  return mic.ready
}

function stopMicIfIdle() {
  if (!mic || talk.handsFree || talk.state === 'listening') return
  try { mic.node.disconnect(); mic.source.disconnect(); mic.stream.getTracks().forEach(t => t.stop()); mic.ctx.close() } catch { /* already gone */ }
  mic = null
}

function rms(frame) {
  let sum = 0
  for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i]
  return Math.sqrt(sum / frame.length)
}

/**
 * Every 20 ms of microphone audio. One sentence at a time is collected:
 * "direct" after the hotkey or a click (it is for Buddy), or "wake" when
 * hands-free (only what starts with its name is).
 */
function onFrame(frame) {
  const level = rms(frame)
  const u = talk.utter
  const loud = level > Math.max(mic.noise * 3, 0.012)
  if (!u?.speaking && !loud) mic.noise = mic.noise * 0.995 + level * 0.005

  // Hands-free: start a sentence when someone starts talking, unless Buddy is
  // busy or speaking itself (it must not hear its own voice).
  if (!u) {
    if (!talk.handsFree || talk.state !== 'idle' || Date.now() < talk.speakingUntil) return
    talk.preroll = [...(talk.preroll || []).slice(-15), frame]
    talk.loudRun = loud ? (talk.loudRun || 0) + 1 : 0
    if (talk.loudRun >= 4) { talk.utter = { mode: 'wake', frames: [...talk.preroll], speaking: true, quietMs: 0 }; talk.preroll = [] }
    return
  }
  if (!u.speaking) {
    u.pre = [...(u.pre || []).slice(-15), frame]
    u.loudRun = loud ? (u.loudRun || 0) + 1 : 0
    if (u.loudRun >= 3) { u.speaking = true; u.frames = [...u.pre]; u.quietMs = 0 }
    return
  }
  u.frames.push(frame)
  u.quietMs = loud ? 0 : u.quietMs + 20
  const ms = u.frames.length * 20
  const endAfter = u.mode === 'wake' ? 800 : 1100
  if (u.quietMs >= endAfter || ms >= (u.mode === 'wake' ? 8000 : 15000)) finishUtterance()
}

function finishUtterance() {
  const u = talk.utter
  talk.utter = null
  clearTimeout(talk.waitTimer)
  if (!u) return
  const spokenMs = u.frames.length * 20 - (u.quietMs || 0)
  if (!u.speaking || spokenMs < 400) {
    if (u.mode === 'direct') answer({ say: 'I didn’t catch that. Press Ctrl+Alt+B or click me to try again.' })
    return
  }
  send(u.mode, wav(u.frames))
}

function wav(frames) {
  const n = frames.reduce((s, f) => s + f.length, 0)
  const out = new DataView(new ArrayBuffer(44 + n * 2))
  const text = (o, s) => { for (let i = 0; i < s.length; i++) out.setUint8(o + i, s.charCodeAt(i)) }
  text(0, 'RIFF'); out.setUint32(4, 36 + n * 2, true); text(8, 'WAVE'); text(12, 'fmt ')
  out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, 1, true)
  out.setUint32(24, RATE, true); out.setUint32(28, RATE * 2, true); out.setUint16(32, 2, true); out.setUint16(34, 16, true)
  text(36, 'data'); out.setUint32(40, n * 2, true)
  let o = 44
  for (const f of frames) for (let i = 0; i < f.length; i++, o += 2) out.setInt16(o, Math.max(-32768, Math.min(32767, Math.round(f[i] * 32767))), true)
  const bytes = new Uint8Array(out.buffer)
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000))
  return btoa(bin)
}

// --- A conversation ------------------------------------------------------------

/** Start listening for one sentence that is for Buddy. */
async function listen(corner) {
  hush()
  appear(corner)
  setBubble('Listening…', 'Go ahead, I’m listening. Press Ctrl+Alt+B again when you’re done.', 'listening')
  talk.state = 'listening'
  try { await startMic() } catch {
    talk.state = 'idle'
    return answer({ say: 'I can’t use the microphone. In Windows Settings, under Privacy, allow desktop apps to use it.' })
  }
  talk.utter = { mode: 'direct', speaking: false }
  // Nobody started talking: give up after a while rather than listen forever.
  clearTimeout(talk.waitTimer)
  talk.waitTimer = setTimeout(() => { if (talk.utter?.mode === 'direct' && !talk.utter.speaking) finishUtterance() }, 7000)
}

async function send(mode, audio) {
  if (mode === 'direct') {
    talk.state = 'thinking'
    setBubble('Thinking…', '', 'thinking')
  } else talk.state = 'thinking'
  let reply = null
  try { reply = await bridge.heard({ audio, wake: mode === 'wake' }) } catch { reply = { say: 'Sorry, something went wrong.' } }
  if (mode === 'wake' && reply?.ignored) { talk.state = 'idle'; return }
  if (mode === 'wake') appear(talk.corner)
  answer(reply || {})
}

function answer(reply) {
  talk.state = 'answering'
  const heard = (reply.heard || '').trim()
  const words = reply.say || 'Okay.'
  // `show`, when there is one, is what to read on screen (a list of files); `say` is spoken.
  setBubble(heard ? `“${heard.length > 70 ? `${heard.slice(0, 67)}…` : heard}”` : 'Buddy', reply.show || words, 'answer')
  // Roughly how long the answer takes to say, so hands-free does not hear it.
  const speaking = 1500 + words.length * 70
  talk.speakingUntil = Date.now() + speaking
  say(words)
  stopMicIfIdle()
  if (reply.listen) setTimeout(() => { if (talk.state === 'answering' && !leaving) listen() }, Math.min(speaking, 2500))
  else talk.state = 'idle'
}

// --- Wiring --------------------------------------------------------------------

if (bridge?.onListen) {
  bridge.onListen(({ corner, avatarStyle } = {}) => { window.setCompanionCharacter(avatarStyle || 'robot'); talk.corner = corner; listen(corner) })
  // The hotkey while it is on screen: finish the sentence, or ask again.
  bridge.onHotkey(() => {
    if (talk.state === 'listening' && talk.utter?.speaking) finishUtterance()
    else if (talk.state === 'listening') { talk.utter = null; clearTimeout(talk.waitTimer); answer({ say: 'Okay, never mind.' }) }
    else listen()
  })
  bridge.onHandsFree(async ({ on, corner, avatarStyle }) => {
    window.setCompanionCharacter(avatarStyle || 'robot')
    talk.handsFree = Boolean(on)
    talk.corner = corner
    if (on) { try { await startMic() } catch { talk.handsFree = false } }
    else stopMicIfIdle()
  })
}

// The robot itself: click it to talk (for a meeting reminder it still opens the meeting).
const openFromRobot = $('robot').onclick
$('robot').onclick = () => {
  if (!reminder || reminder.demo || ['assistant', 'wellbeing', 'personal'].includes(reminder.kind)) bridge?.listen()
  else openFromRobot?.()
}
$('again').onclick = () => bridge?.listen()

// Leaving ends the conversation and lets go of the microphone.
const leaveObserver = new MutationObserver(() => {
  if (root.classList.contains('leaving')) {
    talk.onScreen = false
    talk.state = 'idle'
    talk.utter = null
    clearTimeout(talk.waitTimer)
    stopMicIfIdle()
  }
})
leaveObserver.observe(root, { attributes: true, attributeFilter: ['class'] })

// --- Recording the screen --------------------------------------------------------

let screenRecorder = null
bridge?.onRecord?.(async ({ start, stop, sourceId }) => {
  if (start && !screenRecorder) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: sourceId, maxFrameRate: 30 } },
      })
      const type = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find(t => MediaRecorder.isTypeSupported(t))
      const recorder = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 4_000_000 })
      let writing = Promise.resolve()
      recorder.ondataavailable = event => {
        if (!event.data?.size) return
        writing = writing.then(async () => bridge.recordChunk(new Uint8Array(await event.data.arrayBuffer())))
      }
      recorder.onstop = async () => {
        await writing
        stream.getTracks().forEach(t => t.stop())
        bridge.recordDone(true)
      }
      // Every 4 s a piece goes to be written to disk, so a long recording never sits in memory.
      recorder.start(4000)
      screenRecorder = recorder
    } catch {
      bridge.recordDone(false)
    }
  }
  if (stop) {
    if (screenRecorder) { screenRecorder.stop(); screenRecorder = null }
    else bridge.recordDone(false)
  }
})

// --- Typing to Buddy, in the bubble's chat box ------------------------------------

const chatInput = $('chat-input')
// Clicking in takes the keyboard (the robot's window does not have it otherwise).
chatInput.addEventListener('focus', () => bridge?.focus?.())
chatInput.addEventListener('mousedown', () => bridge?.focus?.())
$('chat').addEventListener('submit', async event => {
  event.preventDefault()
  const text = chatInput.value.trim()
  if (!text || talk.state === 'thinking') return
  chatInput.value = ''
  hush()
  talk.utter = null
  clearTimeout(talk.waitTimer)
  talk.state = 'thinking'
  setBubble(`“${text.length > 70 ? `${text.slice(0, 67)}…` : text}”`, 'Thinking…', 'thinking')
  let reply
  try { reply = await bridge.ask(text) } catch { reply = { say: 'Sorry, something went wrong.' } }
  answer({ ...reply, heard: reply?.heard || text })
  chatInput.focus()
})
