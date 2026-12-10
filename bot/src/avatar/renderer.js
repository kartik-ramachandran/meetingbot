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
    c.translate(-650 * (1 - travel), avatar.style === 'eve' ? -130 * (1 - travel) + Math.sin(travel * Math.PI * 2) * 34 : -Math.sin(travel * Math.PI) * 24)
  }
  if (['eve', 'walle', 'spongebob', 'alexa'].includes(avatar.style)) {
    c.translate(480 + Math.sin(motion.spin) * 17, 400)
    c.scale(Math.max(.16, Math.abs(Math.cos(motion.spin))), 1)
    c.translate(-480, -400)
  }
  if (avatar.style === 'alexa') {
    // An Echo-inspired companion. The light ring shows listening, thinking and speech.
    c.save(); c.translate(480, 344 + breath + nod * 9)
    c.rotate(motion.sway + motion.curious * .25)
    const shell = c.createLinearGradient(-108, 0, 108, 0)
    shell.addColorStop(0, '#161e29'); shell.addColorStop(.45, '#344252'); shell.addColorStop(1, '#111923')
    round(-108, -95, 216, 213, 49, shell)
    c.save(); c.beginPath(); c.roundRect(-103, -72, 206, 183, 43); c.clip()
    for (let y = -67; y < 112; y += 6) for (let x = -101; x < 103; x += 6) {
      ellipse(x + (y % 12 ? 3 : 0), y, .8, 1.2, '#8191a13a')
    }
    c.restore()
    ellipse(0, -83, 108, 35, '#121b28')
    const color = expression.thinking ? '#b699ff' : expression.speaking ? '#58e0e7' : attentive ? '#00d9fa' : '#347eff'
    const pulse = reducedMotion ? 1 : .8 + Math.sin(seconds * (expression.speaking ? 13 : 3)) * .2
    c.save(); c.shadowColor = color; c.shadowBlur = 14 * pulse
    c.strokeStyle = color; c.lineWidth = 7
    c.beginPath(); c.ellipse(0, -83, 104, 32, 0, 0, Math.PI * 2); c.stroke()
    c.strokeStyle = '#a3f8ff'; c.lineWidth = 5
    const turn = expression.thinking && !reducedMotion ? seconds * 3 : Math.PI * .15 + motion.wave
    c.beginPath(); c.ellipse(0, -83, 104, 32, 0, turn, turn + Math.PI * .65); c.stroke()
    c.restore()
    ellipse(-20, -85, 7, 4, '#465769'); ellipse(20, -85, 7, 4, '#465769')

    c.restore()
  } else if (avatar.style === 'eve') {
    c.save(); c.translate(480, 285 + breath * 2)
    // Blue exhaust tapers beneath the floating shell, with a white-hot core.
    const flameLength = reducedMotion ? 39 : 43 + Math.sin(seconds * 29) * 7 + (entrance < 1 ? 20 : 0)
    const plume = c.createLinearGradient(0, 146, 0, 146 + flameLength)
    plume.addColorStop(0, '#c5f8ff'); plume.addColorStop(.3, '#25baffcc'); plume.addColorStop(1, '#1165ff00')
    c.shadowColor = '#168fff'; c.shadowBlur = 24
    c.beginPath(); c.moveTo(-16, 145); c.quadraticCurveTo(-20, 163, 0, 146 + flameLength)
    c.quadraticCurveTo(20, 163, 16, 145); c.closePath(); c.fillStyle = plume; c.fill(); c.shadowBlur = 0
    const porcelain = c.createLinearGradient(-100, -50, 105, 130)
    porcelain.addColorStop(0, '#a7becb'); porcelain.addColorStop(.3, '#ffffff'); porcelain.addColorStop(.7, '#edf5fa'); porcelain.addColorStop(1, '#7896ac')
    // EVE's tapered, floating shell and separate leaf-shaped arms.
    c.beginPath(); c.moveTo(-76, -22); c.bezierCurveTo(-103, 30, -62, 148, 0, 155)
    c.bezierCurveTo(62, 148, 103, 30, 76, -22); c.quadraticCurveTo(0, -45, -76, -22); c.fillStyle = porcelain; c.fill()
    for (const side of [-1, 1]) {
      c.save(); c.scale(side, 1)
      c.translate(87, -19); c.rotate(-.08 - attentive * .03 + motion.sway - (side === 1 ? motion.wave * 1.55 : 0)); c.translate(-87, 19)
      c.beginPath(); c.moveTo(87, -19); c.bezierCurveTo(117, -5, 124, 60, 94, 99)
      c.bezierCurveTo(84, 105, 78, 57, 87, -19); c.fillStyle = porcelain; c.fill(); c.restore()
    }
    if (front) { ellipse(0, 17, 9, 6, '#d5e4e8'); ellipse(0, 17, 3, 3, '#74caa3') }
    c.save(); c.translate(Math.sin(t * Math.PI / 6) * (attentive ? 1 : 4), -101 + nod * 15)
    c.rotate(Math.sin(t * Math.PI / 6) * .025 + motion.curious); c.scale(1, 1 - nod * .06)
    ellipse(0, 0, 107, 78, porcelain)
    if (front) {
    const visor = c.createLinearGradient(0, -50, 0, 55)
    visor.addColorStop(0, '#152a3b'); visor.addColorStop(.5, '#020b16'); visor.addColorStop(1, '#112435')
    ellipse(0, 6, 91, 56, visor)
    c.save(); c.beginPath(); c.ellipse(0, 6, 90, 55, 0, 0, Math.PI * 2); c.clip()
    for (const x of [-37, 37]) {
      c.shadowColor = '#008aff'; c.shadowBlur = 18
      ellipse(x + motion.gaze, 6, 23, Math.max(2, (17 + attentive * 3) * blink), '#31bdff'); c.shadowBlur = 0
      c.save(); c.beginPath(); c.ellipse(x + motion.gaze, 6, 23, Math.max(2, (17 + attentive * 3) * blink), 0, 0, Math.PI * 2); c.clip()
      for (let y = -15; y < 29; y += 4) line([[x - 24, y], [x + 24, y]], '#0a559f', .8)
      c.restore()
    }
    c.restore()
    }
    c.restore(); c.restore()
  } else if (avatar.style === 'walle') {
    c.save(); c.translate(480, 305 + breath * .3)
    // Broad tracked undercarriage, weathered compactor body and binocular eyes.
    for (const x of [-103, 103]) {
      round(x - 39, 51, 78, 107, 25, '#202629')
      round(x - 30, 62, 60, 85, 23, '#5b605b')
      for (const y of [84, 126]) { ellipse(x, y, 20, 20, '#292e2c'); ellipse(x, y, 10, 10, '#797d70') }
      for (let y = 58 + (rolling ? (motion.spin && x < 0 ? 12 - seconds * 80 % 12 : seconds * 80 % 12) : 0); y < 152; y += 12) line([[x - 36, y], [x - 24, y + 2]], '#979989', 4)
      for (let y = 58 + (rolling ? (motion.spin && x < 0 ? 12 - seconds * 80 % 12 : seconds * 80 % 12) : 0); y < 152; y += 12) line([[x + 24, y + 2], [x + 36, y]], '#979989', 4)
    }
    const yellow = c.createLinearGradient(-80, -40, 90, 100)
    yellow.addColorStop(0, '#f3c85a'); yellow.addColorStop(.45, '#c59128'); yellow.addColorStop(1, '#76521f')
    round(-85, -34, 170, 143, 9, yellow)
    round(-75, -26, 150, 39, 3, '#454b44'); round(-69, -20, 78, 27, 2, '#242d2e')
    for (let x = -61; x < 4; x += 10) round(x, -15, 5, 17, 1, '#849890')
    round(22, -19, 42, 20, 2, '#9eaf94'); ellipse(55, -9, 4, 4, '#dd442b')
    round(-72, 24, 144, 76, 3, '#ae7a24'); line([[-68, 28], [68, 28], [68, 95]], '#efc866', 3)
    c.font = 'bold 17px sans-serif'; c.fillStyle = '#352e25'; c.fillText('WALL', -9, 83)
    ellipse(53, 77, 10, 10, '#9e372c'); c.fillStyle = '#f3dcc4'; c.font = 'bold 13px sans-serif'; c.fillText('E', 49, 82)
    for (let i = 0; i < 34; i++) {
      const x = -70 + (i * 47 % 137), y = 31 + (i * 29 % 62)
      line([[x, y], [x + 3 + i % 7, y - 2]], i % 2 ? '#604d3370' : '#f5d68e60', 1)
    }
    if (!front) {
      round(-76, -25, 152, 124, 4, yellow)
      for (let y = 7; y < 70; y += 12) line([[-48, y], [48, y]], '#574a2d', 5)
    }
    for (const side of [-1, 1]) {
      c.save(); c.scale(side, 1)
      c.translate(87, -10); c.rotate(motion.sway - (side === 1 ? motion.wave * 1.9 : motion.curious)); c.translate(-87, 10)
      line([[87, -10], [117, 9], [125, 40 - attentive * 6]], '#797a68', 17)
      round(110, 30 - attentive * 6, 37, 21, 3, '#a3a68f')
      line([[123, 32 - attentive * 6], [123, 49 - attentive * 6]], '#454b43', 3); c.restore()
    }
    line([[0, -32], [0, -87], [15, -111]], '#777d68', 22)
    line([[-6, -37], [-6, -85], [11, -107]], '#b6b7a0', 6)
    c.save(); c.translate(Math.sin(t * Math.PI / 6) * (attentive ? 1 : 4), -127 + nod * 17)
    c.rotate(Math.sin(t * Math.PI / 6) * .035 + attentive * .035 + motion.curious); c.scale(1, 1 - nod * .08)
    for (const side of [-1, 1]) {
      c.save(); c.scale(side, 1)
      c.beginPath(); c.moveTo(5, -25); c.lineTo(67, -42); c.quadraticCurveTo(93, -43, 98, -16)
      c.lineTo(99, 14); c.quadraticCurveTo(94, 37, 69, 37); c.lineTo(20, 25); c.quadraticCurveTo(4, 20, 5, -25)
      c.fillStyle = '#a7a998'; c.fill(); c.strokeStyle = '#53594e'; c.lineWidth = 5; c.stroke()
      if (front) {
      ellipse(55, -2, 33, 32, '#383f39'); ellipse(55, -2, 27, 27, '#6a7771'); ellipse(55, -2, 22, 23, '#142733')
      ellipse(55 + motion.gaze * side, -2, 15, 17, '#0b1721'); ellipse(50, -9, 7, 8, '#acc7cd'); ellipse(64, 8, 3, 4, '#e0eae6')
      // Mechanical eyelids slide over the lenses for a proper blink.
      c.save(); c.beginPath(); c.ellipse(55, -2, 27, 27, 0, 0, Math.PI * 2); c.clip()
      const lid = 27 * (1 - blink)
      c.fillStyle = '#8c9384'; c.fillRect(27, -30, 56, lid); c.fillRect(27, 26 - lid, 56, lid + 2)
      c.restore()
      }
      c.restore()
    }
    c.restore(); c.restore()
  } else if (avatar.style === 'spongebob') {
    c.save(); c.translate(480, 298 + breath)
    const step = rolling ? Math.sin(seconds * 12) * 10 : 0
    // White socks, black shoes and the familiar square brown trousers.
    for (const side of [-1, 1]) {
      const x = side * 41, lift = Math.min(0, side * step), swing = side * step * .35
      line([[x, 108], [x + swing * .5, 126 + lift], [x + swing, 142 + lift]], '#f5d72d', 8)
      round(x + swing - 6, 133 + lift, 12, 24, 4, '#ffffff')
      line([[x + swing - 5, 138 + lift], [x + swing + 5, 138 + lift]], '#dc4444', 1.8)
      line([[x + swing - 5, 143 + lift], [x + swing + 5, 143 + lift]], '#479be4', 1.8)
      ellipse(x + swing + side * 7, 160 + lift, 21, 10, '#151e28')
      line([[x + swing - 13, 167 + lift], [x + swing + 15, 167 + lift]], '#35404a', 2)
    }
    round(-91, 66, 182, 48, 5, '#96612f')
    round(-91, 53, 182, 24, 3, '#fffdf3')
    for (let x = -72; x < 80; x += 42) round(x, 81, 22, 5, 1, '#35291f')
    c.save(); c.translate(0, nod * 9); c.rotate(motion.curious * .35)
    const sponge = c.createLinearGradient(-90, -130, 90, 60)
    sponge.addColorStop(0, '#fff45b'); sponge.addColorStop(1, '#e9bb21')
    c.beginPath(); c.moveTo(-92, -126)
    c.bezierCurveTo(-60, -139, -41, -122, -15, -130); c.bezierCurveTo(22, -140, 55, -121, 91, -130)
    c.bezierCurveTo(103, -80, 86, -45, 98, -7); c.lineTo(93, 56)
    c.quadraticCurveTo(45, 67, 0, 58); c.quadraticCurveTo(-50, 65, -96, 55)
    c.bezierCurveTo(-88, -12, -107, -60, -92, -126); c.closePath(); c.fillStyle = sponge; c.fill()
    for (const [x,y,rx,ry] of [[-76,-108,8,11],[70,-103,12,7],[-81,-49,6,10],[79,12,9,12],[-69,37,10,7],[52,44,6,8],[-6,-115,7,5]]) {
      ellipse(x,y,rx,ry,'#bca12a'); ellipse(x+2,y+2,rx*.65,ry*.6,'#d5b92e')
    }
    if (front) {
      for (const x of [-37, 37]) {
        ellipse(x, -63, 36, 40, '#fffef7')
        c.save(); c.beginPath(); c.ellipse(x, -63, 35, 39, 0, 0, Math.PI * 2); c.clip()
        ellipse(x + motion.gaze, -60 + nod * 2, 17, 20, '#56bcea')
        ellipse(x + motion.gaze, -60 + nod * 2, 9, 13, '#102635'); ellipse(x - 4 + motion.gaze, -66, 4, 5, '#ffffff')
        c.fillStyle = '#efd338'; c.fillRect(x-36, -104, 72, 80*(1-blink)); c.restore()
        for (const dx of [-18, 0, 18]) line([[x+dx, -99], [x+dx*1.2, -109]], '#473b20', 3)
      }
      ellipse(0, -32, 12, 26, '#f5d332')
      ellipse(-65, -10, 17, 10, '#f1a557'); ellipse(65, -10, 17, 10, '#f1a557')
      for (const side of [-1,1]) for (const [x,y] of [[57,-12],[67,-15],[65,-5]]) ellipse(side*x,y,2,2,'#c75735')
      c.beginPath(); c.moveTo(-60,-5); c.quadraticCurveTo(0,39,60,-5); c.strokeStyle='#8d4c22'; c.lineWidth=3; c.stroke()
      round(-18, 9, 15, 21, 2, '#fff'); round(3, 9, 15, 21, 2, '#fff')
      c.beginPath(); c.moveTo(-10, 67); c.lineTo(0, 78); c.lineTo(10, 67); c.lineTo(0, 63); c.closePath(); c.fillStyle='#d53d2d'; c.fill()
      c.beginPath(); c.moveTo(0,78); c.lineTo(-9,98); c.lineTo(0,106); c.lineTo(9,98); c.closePath(); c.fill()
    }
    c.restore()
    for (const side of [-1, 1]) {
      c.save(); c.scale(side,1); c.translate(96,12); c.rotate(motion.sway - (side === 1 ? motion.wave * 2 : 0))
      ellipse(0,0,12,14,'#fffdf3')
      line([[3,10],[7,32],[9,51]],'#f5d535',6)
      c.save(); c.translate(9,54); c.rotate(side === 1 ? -motion.wave*.35 : 0)
      ellipse(0,0,7,8,'#f5d535')
      // Three fingers and a thumb grow from one small palm.
      for(const [x,y] of [[-4,12],[1,14],[6,11]]) line([[x*.6,3],[x,y]],'#f5d535',4)
      line([[-4,0],[-10,5]],'#f5d535',4)
      c.restore()
      c.restore()
    }
    c.restore()
  } else {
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
