const root = document.querySelector('main')
/** A Phosphor icon (companion-icons.js, from the server's scripts/build-icons.mjs). */
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  for (const [k, v] of Object.entries({ viewBox: '0 0 256 256', fill: 'currentColor', 'aria-hidden': 'true', class: 'icon' })) svg.setAttribute(k, v)
  svg.innerHTML = BUBBLE_ICONS[name] || ''
  return svg
}
for (const el of document.querySelectorAll('[data-icon]')) el.replaceWith(icon(el.dataset.icon))
const setPrimary = (text, sign) => document.getElementById('primary').replaceChildren(text, icon(sign))
const bridge = window.companion
let reminder, leaving = false, arrival, wave, exit
function action(kind) {
  if (leaving) return
  hush()
  leaving = true
  clearTimeout(arrival)
  clearTimeout(wave)
  root.classList.remove('entering', 'waving')
  root.classList.add('leaving')
  exit = setTimeout(() => bridge?.act(kind), matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 1200)
}
// Wellbeing reminders are said aloud too: in the notetaker's own natural voice
// (Azure Speech, made by the app), or Windows' voice if that is not set up.
let audio = null, playing = null
function hush() {
  window.speechSynthesis?.cancel()
  try { playing?.stop() } catch { /* already stopped */ }
  playing = null
}
// `ready`: the voice, already being fetched while the robot walks on.
async function say(text, ready) {
  hush()
  if (!text) return
  try {
    const bytes = await (ready || bridge?.voice?.(text))
    if (bytes?.length && !leaving) {
      audio ||= new AudioContext()
      const buffer = await audio.decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
      if (leaving) return
      playing = audio.createBufferSource()
      playing.buffer = buffer
      playing.connect(audio.destination)
      const speakingSource = playing
      speakingSource.onended = () => { if (playing === speakingSource) playing = null }
      playing.start()
      return
    }
  } catch { /* fall back to Windows' voice */ }
  if (!leaving) sayWithWindows(text)
}
function sayWithWindows(text) {
  const synth = window.speechSynthesis
  if (!synth || !text) return
  try {
    synth.cancel()
    const voices = synth.getVoices().filter(v => /^en/i.test(v.lang))
    const voice = voices.find(v => /natural|online/i.test(v.name) && /en-(NZ|AU|GB)/i.test(v.lang))
      || voices.find(v => /natural|online/i.test(v.name)) || voices.find(v => /en-(NZ|AU|GB)/i.test(v.lang)) || voices[0]
    const line = new SpeechSynthesisUtterance(text)
    if (voice) line.voice = voice
    synth.speak(line)
  } catch { /* the bubble still says it */ }
}
window.speechSynthesis?.getVoices()
function show(value) {
  reminder = value
  hovered = false
  leaving = false
  clearTimeout(arrival); clearTimeout(wave); clearTimeout(exit)
  // Fetch the voice now, so it is ready the moment the robot arrives.
  const spoken = `${value.title}. ${value.text}`
  const voice = value.speak ? Promise.resolve(bridge?.voice?.(spoken)).catch(() => null) : null
  document.getElementById('title').textContent = value.title
  document.getElementById('message').textContent = value.text
  const care = value.kind === 'wellbeing'
  const prop = care && value.care === 'water' ? 'water' : value.kind === 'meeting' ? 'notebook' : 'none'
  window.setCompanionCharacter(value.avatarStyle || 'robot')
  root.dataset.prop = prop
  document.querySelector('.robot svg').setAttribute('aria-label', prop === 'water'
    ? 'Buddy holding a glass of water' : prop === 'notebook' ? 'Buddy holding a notebook' : 'Buddy, your robot companion')
  setPrimary(...(value.kind === 'meeting' ? ['Join meeting', 'open'] : value.kind === 'heartbeat' ? ['Open Heartbeat', 'open'] : value.demo ? ['Got it', 'done'] : care ? ['Done', 'done'] : ['Open notes', 'open']))
  document.getElementById('snooze').hidden = !!value.demo
  document.getElementById('snooze').value = ''
  document.querySelector('.bubble').setAttribute('aria-label', care ? 'Wellbeing reminder' : 'Meeting reminder')
  document.getElementById('notes').hidden = value.kind !== 'meeting' || !!value.demo
  // Left over from a conversation (companion-talk.js).
  document.getElementById('again').hidden = true
  root.classList.remove('listening', 'thinking', 'chatting')
  root.className = value.corner === 'left' ? 'left' : ''
  void root.offsetWidth
  root.classList.add('entering')
  arrival = setTimeout(() => {
    root.classList.remove('entering'); root.classList.add('waving'); wave = setTimeout(() => root.classList.remove('waving'), 3100)
    // It speaks as it arrives and waves.
    if (value.speak) say(spoken, voice)
  }, 1800)
}
const doneOnly = () => reminder?.demo || reminder?.kind === 'wellbeing'
document.getElementById('primary').onclick = () => action(doneOnly() ? 'dismiss' : reminder?.kind === 'meeting' ? 'join' : 'open')
document.getElementById('robot').onclick = () => action(doneOnly() ? 'dismiss' : 'open')
document.getElementById('notes').onclick = () => action('open')
document.getElementById('snooze').onchange = event => { if (event.target.value) action(`snooze:${event.target.value}`) }
document.getElementById('dismiss').onclick = () => action('dismiss')
document.getElementById('pause').onclick = () => action('pause')
document.addEventListener('keydown', e => { if (e.key === 'Escape') action('snooze') })
let hovered = false
document.addEventListener('mousemove', event => {
  const interactive = !!event.target.closest('.interactive')
  if (interactive !== hovered) { hovered = interactive; bridge?.hover(interactive) }
})
document.addEventListener('mouseleave', () => { hovered = false; bridge?.hover(false) })
if (bridge) { bridge.onReminder(show); bridge.onLeave(() => action('snooze')); bridge.ready() }
else show({ demo: true, title: 'A little help, right on time.', text: 'Your next meeting starts in 5 minutes. I’ve kept your notes close by.', kind: 'meeting' })
