// Shared by the live preview and the camera clip renderer. No network assets.
export const LOOP_SECONDS = 12
// Quiet time is tracked per canvas, so talking resets boredom instead of merely hiding it.
const characterActivity = new WeakMap()
export function characterMotion(seconds, idleSeconds, reducedMotion = false, expression = {}) {
  if (reducedMotion) return { blink: 1, wave: 0, sway: 0, gaze: 0, curious: 0, spin: 0 }
  const t = seconds % 12
  const blink = [4.8, 5.1, 9.2].reduce((v, b) => Math.min(v, Math.min(1, Math.abs(t - b) / .11)), 1)
  const busy = expression.listening || expression.speaking || expression.thinking || expression.moving || expression.nod > 0
  const phase = idleSeconds % 40
  const envelope = (start, duration) => phase > start && phase < start + duration ? Math.sin((phase - start) / duration * Math.PI) ** 2 : 0
  const spinProgress = Math.max(0, Math.min(1, (phase - 23) / 4))
  const spin = !busy && phase > 23 && phase < 27 ? (spinProgress * spinProgress * (3 - 2 * spinProgress)) * Math.PI * 2 : 0
  return {
    blink,
    wave: (expression.greeting ? 1 : busy ? 0 : envelope(5, 3)) * (.8 + .2 * Math.sin(seconds * 13)),
    sway: busy ? 0 : Math.sin(seconds * 1.6) * .025,
    gaze: busy ? 0 : Math.sin(seconds * .6) * 4,
    curious: busy ? 0 : envelope(13, 4) * .16,
    spin,
  }
}
export function drawAvatar(canvas, seconds, name = 'Buddy', reducedMotion = false, expression = {}, avatar = {}) {
  const c = canvas.getContext('2d')
  const t = reducedMotion ? 0 : seconds % LOOP_SECONDS
  let activity = characterActivity.get(canvas)
  if (!activity || seconds < activity.time) activity = { time: seconds, lastBusy: seconds }
  if (expression.listening || expression.speaking || expression.thinking || expression.moving || expression.nod > 0 || (avatar.entrance && seconds < 3)) activity.lastBusy = seconds
  activity.time = seconds
  characterActivity.set(canvas, activity)
  const motion = characterMotion(seconds, seconds - activity.lastBusy, reducedMotion, expression)
  const front = Math.cos(motion.spin) >= 0
  const attentive = expression.listening ? 1 : 0
  const nod = reducedMotion ? 0 : Math.max(0, Math.min(1, expression.nod || 0))
  c.save()
  c.scale(canvas.width / 960, canvas.height / 540)
  const ellipse = (x, y, rx, ry, fill) => {
    c.beginPath(); c.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2); c.fillStyle = fill; c.fill()
  }
  const round = (x, y, w, h, r, fill) => {
    c.beginPath(); c.roundRect(x, y, w, h, r); c.fillStyle = fill; c.fill()
  }
  const line = (points, color, width) => {
    c.beginPath(); c.moveTo(...points[0]); points.slice(1).forEach(p => c.lineTo(...p))
    c.strokeStyle = color; c.lineWidth = width; c.lineCap = 'round'; c.lineJoin = 'round'; c.stroke()
  }
  c.clearRect(0, 0, 960, 540)
  if (!avatar.transparent) {
  const bg = c.createLinearGradient(0, 0, 960, 540)
  bg.addColorStop(0, '#101c32'); bg.addColorStop(1, '#080d1b')
  c.fillStyle = bg; c.fillRect(0, 0, 960, 540)
  const halo = c.createRadialGradient(480, 260, 10, 480, 260, 320)
  halo.addColorStop(0, '#24434a'); halo.addColorStop(1, '#10182900')
  c.fillStyle = halo; c.fillRect(0, 0, 960, 540)
  c.strokeStyle = '#9cddda12'; c.lineWidth = 1
  for (const r of [175, 220, 270]) { c.beginPath(); c.arc(480, 267, r, 0, Math.PI * 2); c.stroke() }
  for (let i = 0; i < 18; i++) {
    const a = i * 2.399 + t * Math.PI / 6
    ellipse(480 + Math.cos(a) * (225 + i % 3 * 17), 260 + Math.sin(a) * (150 + i % 4 * 12), 1.5, 1.5, '#b0eee64d')
  }
  }
  const breath = Math.sin(t * Math.PI / 3) * 3
  const blink = motion.blink
  const entrance = !reducedMotion && avatar.entrance ? Math.min(1, Math.max(0, seconds / 3)) : 1
  const travel = 1 - Math.pow(1 - entrance, 3)
  ellipse(480, 472, 142, 17, '#00000040')
  const rolling = !reducedMotion && (entrance < 1 || expression.moving || motion.spin !== 0)
  c.save()
  if (entrance < 1) {
    c.translate(-650 * (1 - travel), -Math.sin(travel * Math.PI) * 24)
  }
  // Buddy's own robot: the only character, drawn the same everywhere.
  {
  c.save(); c.translate(480, 315 + breath)
  // Tailored shoulders and articulated neck give the figure a human silhouette.
  const suit = c.createLinearGradient(-130, 0, 100, 155)
  suit.addColorStop(0, '#66858f'); suit.addColorStop(.45, '#2c465a'); suit.addColorStop(1, '#132538')
  c.beginPath(); c.moveTo(-45, 9); c.bezierCurveTo(-135, 15, -143, 75, -145, 142)
  c.quadraticCurveTo(0, 184, 145, 142); c.bezierCurveTo(143, 75, 135, 15, 45, 9); c.closePath(); c.fillStyle = suit; c.fill()
  round(-29, -18, 58, 52, 18, '#8aa2ac')
  line([[-50, 20], [-22, 64], [0, 46], [22, 64], [50, 20]], '#b5ced144', 3)
  round(-32, 99, 64, 21, 10, '#162f40')
  ellipse(-17, 109, 3, 3, '#83efc6')
  c.font = '10px sans-serif'; c.fillStyle = '#b9d9dc'; c.fillText('AI', -6, 113)
  c.save(); c.translate(Math.sin(t * Math.PI / 6) * (attentive ? 1.5 : 5), -95 + nod * 19)
  c.rotate(Math.sin(t * Math.PI / 6) * (attentive ? .012 : .035))
  c.scale(1 + nod * .015, 1 - nod * .085)
  ellipse(-88, -4, 15, 28, '#526f82'); ellipse(88, -4, 15, 28, '#526f82')
  const shell = c.createLinearGradient(-85, -110, 85, 90)
  shell.addColorStop(0, '#f0f3ed'); shell.addColorStop(.4, '#b6ccd1'); shell.addColorStop(1, '#59798b')
  round(-88, -111, 176, 201, 75, shell)
  round(-77, -62, 154, 108, 42, '#0b1e2d')
  const glass = c.createLinearGradient(0, -60, 0, 46)
  glass.addColorStop(0, '#244454'); glass.addColorStop(1, '#10232e')
  round(-72, -57, 144, 97, 38, glass)
  const blink = [4.8, 5.1, 9.2].reduce((v, b) => Math.min(v, Math.min(1, Math.abs(t - b) / .09)), 1)
  const gaze = Math.sin(t * Math.PI / 6) * (attentive ? 1 : 4)
  for (const x of [-32, 32]) {
    c.shadowColor = '#7ff4dd'; c.shadowBlur = 15
    ellipse(x + gaze, -17 + nod * 4, 12, Math.max(1.2, (15 + attentive * 2) * blink), '#9ff9e7')
    c.shadowBlur = 0
    if (blink > .6) ellipse(x + gaze + 3, -22 + nod * 4, 3, 4, '#f4fffb')
    line([[x - 12, -40 - attentive * 3], [x + 10, -42 - attentive * 3]], '#729da6', 3)
  }
  c.beginPath(); c.moveTo(-15, 13); c.quadraticCurveTo(0, 24, 15, 13)
  c.strokeStyle = '#8ee8d7'; c.lineWidth = 3; c.lineCap = 'round'; c.stroke()
  line([[-30, -91], [13, -96]], '#ffffff77', 3)
  ellipse(0, 65, 4, 4, '#b8fff0')
  c.restore(); c.restore()
  }
  c.restore()
  if (!avatar.transparent) {
  // Always identify the participant as an AI assistant.
  round(28, 26, 120, 29, 14, '#9effd513')
  ellipse(43, 40, 3, 3, '#9befcc')
  c.font = '11px sans-serif'; c.fillStyle = '#b8e9da'; c.fillText('AI COMPANION', 54, 44)
  const shade = c.createLinearGradient(0, 432, 0, 540)
  shade.addColorStop(0, '#080d1b00'); shade.addColorStop(1, '#080d1bf5')
  c.fillStyle = shade; c.fillRect(0, 432, 960, 108)
  c.font = '500 23px sans-serif'; c.fillStyle = '#edf6f5'
  let label = String(name).slice(0, 80)
  while (c.measureText(label).width > 560) label = label.slice(0, -2) + '…'
  c.fillText(label, 32, 482)
  c.font = '14px sans-serif'; c.fillStyle = '#96aebb'; c.fillText('Your AI meeting notetaker', 33, 508)
  }
  c.restore()
}
