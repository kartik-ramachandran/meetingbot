// Use the same character art in the desktop overlay and meeting camera.
(() => {
  const root = document.querySelector('main')
  const canvas = document.getElementById('character-canvas')
  const original = document.querySelector('.robot svg')
  const source = document.createElement('canvas')
  source.width = 960; source.height = 540
  const motion = matchMedia('(prefers-reduced-motion: reduce)')
  let style = 'robot', draw, started = performance.now(), lastFrame = 0
  window.setCompanionCharacter = value => {
    style = ['eve', 'walle', 'spongebob', 'alexa'].includes(value) ? value : 'robot'
    root.dataset.character = style
    canvas.hidden = style === 'robot'
    original.style.display = style === 'robot' ? '' : 'none'
    canvas.setAttribute('aria-label', { alexa: 'Alexa-inspired speaker with an animated light ring', eve: 'EVE flying with a blue thruster flame', walle: 'WALL-E rolling on tank treads', spongebob: 'SpongeBob waving and blinking' }[style] || 'Robot companion')
    started = performance.now()
  }
  const renderer = new URLSearchParams(location.search).get('renderer') || '../../bot/src/avatar/renderer.js'
  import(renderer).then(module => {
    draw = module.drawAvatar
  }).catch(error => {
    console.error('Could not load companion characters', error)
    canvas.hidden = true; original.style.display = ''
  })
  function frame(now) {
    if (draw && style !== 'robot' && now - lastFrame >= 1000 / 24 && !document.hidden) {
      lastFrame = now
      draw(source, (now - started) / 1000, '', motion.matches, {
        listening: root.classList.contains('listening'),
        thinking: root.classList.contains('thinking'),
        speaking: typeof playing !== 'undefined' && Boolean(playing) || window.speechSynthesis?.speaking,
        greeting: root.classList.contains('waving'),
        moving: root.classList.contains('entering') || root.classList.contains('leaving'),
        nod: root.classList.contains('waving') ? Math.max(0, Math.sin((now - started) / 250)) * .3 : 0,
      }, { style, transparent: true, prop: root.dataset.prop })
      const context = canvas.getContext('2d')
      context.clearRect(0, 0, canvas.width, canvas.height)
      context.drawImage(source, 270, 70, 420, 460, 0, 0, 400, 500)
    }
    requestAnimationFrame(frame)
  }
  requestAnimationFrame(frame)
})()
