// How Buddy looks alive: the moving backdrop, Buddy himself in 3D, and the way
// things arrive. The app works without any of it: where the graphics aren't
// available, app.css and look.css draw still versions instead.

(() => {
  const still = matchMedia('(prefers-reduced-motion: reduce)')
  const view = document.getElementById('view')
  const stage = document.getElementById('stage')
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x))
  const ease = (from, to, by) => from + (to - from) * by

  // -------------------------------------------------------------------------
  // Painting a canvas with a small program that runs on the graphics card

  function painter(canvas, program, names) {
    const gl = canvas.getContext('webgl', { alpha: true, antialias: false, depth: false, stencil: false, powerPreference: 'low-power' })
    if (!gl) return null
    const make = (type, text) => {
      const s = gl.createShader(type)
      gl.shaderSource(s, text)
      gl.compileShader(s)
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s))
      return s
    }
    let at
    const build = () => {
      const p = gl.createProgram()
      gl.attachShader(p, make(gl.VERTEX_SHADER, 'attribute vec2 a; void main() { gl_Position = vec4(a, 0., 1.); }'))
      gl.attachShader(p, make(gl.FRAGMENT_SHADER, program))
      gl.bindAttribLocation(p, 0, 'a')
      gl.linkProgram(p)
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p))
      gl.useProgram(p)
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer())
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
      gl.enableVertexAttribArray(0)
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
      at = Object.fromEntries(names.map(n => [n, gl.getUniformLocation(p, n)]))
    }
    try { build() } catch (e) { console.warn('[look]', e.message); return null }
    canvas.addEventListener('webglcontextlost', e => e.preventDefault())
    canvas.addEventListener('webglcontextrestored', () => { try { build() } catch { /* it stays as it was */ } })
    return {
      size(scale, most) {
        const k = Math.min(scale, most / Math.max(1, canvas.clientWidth))
        const w = Math.round(canvas.clientWidth * k), tall = Math.round(canvas.clientHeight * k)
        if (canvas.width !== w || canvas.height !== tall) { canvas.width = w; canvas.height = tall }
        gl.viewport(0, 0, w, tall)
        return [w, tall]
      },
      draw(values) {
        for (const [n, v] of Object.entries(values)) {
          if (!Array.isArray(v)) gl.uniform1f(at[n], v)
          else if (v.length === 2) gl.uniform2f(at[n], ...v)
        }
        gl.drawArrays(gl.TRIANGLES, 0, 3)
      },
    }
  }

  // -------------------------------------------------------------------------
  // The backdrop: deep green, drifting light, and a ribbon of sound

  const BACKDROP = `
    precision highp float;
    uniform vec2 R, M;        // its size; where the pointer is
    uniform float T, E, H, W; // time; how lively; how far down the stage goes; how warm
    float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
    float noise(vec2 p) {
      vec2 i = floor(p), f = fract(p);
      f = f * f * (3. - 2. * f);
      return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
    }
    void main() {
      vec2 px = vec2(gl_FragCoord.x, R.y - gl_FragCoord.y);
      float x = px.x / R.x, y = px.y / (R.y * H), wide = R.x / (R.y * H);
      vec3 c = mix(vec3(.018, .058, .042), vec3(.030, .135, .094), clamp(x * .85 + (1. - y) * .25, 0., 1.));

      // Light, drifting.
      vec2 q = vec2(x * wide, y) * .95 + vec2(T * .025, T * .018);
      float n = noise(q + 1.5 * noise(q * 1.6 - T * .04));
      c += vec3(.016, .125, .088) * smoothstep(.42, 1., n) * (.25 + x);
      vec3 sun = mix(vec3(.17, .34, .11), vec3(.50, .20, .10), W);
      c += sun * exp(-2.5 * length(vec2((x - .83) * wide * .6, y - .30))) * .62;
      c += vec3(.10, .20, .05) * exp(-3.4 * length(vec2((x - M.x) * wide, (px.y / R.y - M.y) / H))) * .55;

      // The sound of it: many fine lines, moving together.
      float edge = smoothstep(.12, .72, x);
      float lift = .25 + .75 * sin(clamp(x * 1.05, 0., 1.) * 3.1416);
      vec3 silk = vec3(0.);
      for (int i = 0; i < 20; i++) {
        float k = float(i) / 19.;
        float at = .76 + (k - .5) * .12 - .10 * x
          + sin(x * 4.4 + T * .34 + k * 2.1) * (.085 + .03 * E) * lift
          + sin(x * 9.5 - T * .52 - k * 2.7) * (.030 + .045 * E) * lift
          + sin(x * 30. + T * 2.6 + k * 5.) * .018 * E * lift;
        float off = abs(y - at) * R.y * H;
        float line = smoothstep(1.7, 0., off) * .55 + exp(-off * .11) * .035;
        vec3 tint = mix(vec3(.12, .78, .52), mix(vec3(.82, 1., .30), vec3(1., .55, .32), W), k);
        silk += tint * line * (.10 + .75 * k * k);
      }
      c += silk * edge * (.62 + .38 * E);
      c *= 1. - .30 * smoothstep(.75, 1.25, y);
      c += (hash(gl_FragCoord.xy + fract(T)) - .5) * .014;
      gl_FragColor = vec4(c, 1.);
    }`

  // -------------------------------------------------------------------------
  // Buddy: a ceramic head, a glass face and headphones, worked out from scratch
  // for every pixel (there is no model or picture of him anywhere)

  const BUDDY = `
    precision highp float;
    uniform vec2 R, L;              // its size; where he is looking
    uniform float T, B, J, S;       // time; blinking; happy; talking or listening
    const vec3 LIME = vec3(.60, 1., .075);

    mat2 turn(float a) { float c = cos(a), s = sin(a); return mat2(c, -s, s, c); }
    float box(vec3 p, vec3 b, float r) { vec3 q = abs(p) - b + r; return length(max(q, 0.)) + min(max(q.x, max(q.y, q.z)), 0.) - r; }
    float box2(vec2 p, vec2 b, float r) { vec2 q = abs(p) - b + r; return length(max(q, 0.)) + min(max(q.x, q.y), 0.) - r; }

    // Into his own space, where he faces forwards.
    vec3 own(vec3 p) {
      p.y -= sin(T * 1.25) * .035;
      p.xy *= turn(.05 + sin(T * .8) * .025 - L.x * .06);
      p.xz *= turn(L.x * .50);
      p.yz *= turn(L.y * .34);
      return p;
    }
    // Where his face is, on the front of his head.
    float face(vec2 p) { return box2(p - vec2(0., -.015), vec2(.565, .430), .30); }
    // How far it is to him, and to which part.
    vec2 him(vec3 w) {
      vec3 p = own(w), m = vec3(abs(p.x), p.yz);
      float head = box(p, vec3(.76, .70, .64), .50);
      // The glass is set in a little.
      if (p.z > 0.) head += .030 * smoothstep(.022, -.022, face(p.xy));
      vec2 d = vec2(head, 1.);
      // Headphones.
      float band = max(length(vec2(length(p.xy - vec2(0., .03)) - .835, p.z)) - .066, -p.y - .02);
      vec2 cup = abs(vec2(length(m.yz - vec2(-.02, 0.)), m.x - .80)) - vec2(.24, .07);
      float ear = length(max(cup, 0.)) + min(max(cup.x, cup.y), 0.) - .06;
      float dark = min(band, ear);
      if (dark < d.x) d = vec2(dark, 3.);
      float ring = length(vec2(length(m.yz - vec2(-.02, 0.)) - .165, m.x - .928)) - .022;
      if (ring < d.x) d = vec2(ring, 4.);
      return d;
    }
    vec3 facing(vec3 p) {
      vec2 e = vec2(.0025, -.0025);
      return normalize(e.xyy * him(p + e.xyy).x + e.yyx * him(p + e.yyx).x + e.yxy * him(p + e.yxy).x + e.xxx * him(p + e.xxx).x);
    }
    // The room around him, as it shows in anything shiny.
    vec3 room(vec3 r) {
      vec3 c = mix(vec3(.006, .030, .018), vec3(.22, .34, .26), smoothstep(-.5, 1., r.y));
      c += vec3(1., .99, .94) * 2.2 * smoothstep(.30, 0., box2(vec2(r.x + .46, r.y - .58), vec2(.20, .14), .05)) * step(0., r.z + .3);
      c += vec3(.75, 1., .50) * .9 * smoothstep(.14, 0., box2(vec2(r.x - .80, r.y - .10), vec2(.04, .40), .04));
      return c;
    }
    vec3 look(vec3 p, vec3 ray, float part) {
      vec3 n = facing(p), r = reflect(ray, n), key = normalize(vec3(-.50, .80, .62));
      float nv = clamp(dot(n, -ray), 0., 1.), f = pow(1. - nv, 5.);
      float ao = clamp(him(p + n * .12).x / .12, 0., 1.) * .5 + clamp(him(p + n * .30).x / .30, 0., 1.) * .5;
      vec3 rim = LIME * pow(1. - nv, 2.4) * smoothstep(-.1, .9, n.x * .8 - n.y * .2 + .15);
      if (part < 1.5) {
        // Ceramic.
        float lit = clamp(dot(n, key) * .60 + .40, 0., 1.);
        vec3 c = vec3(.93, .97, .90) * (mix(vec3(.030, .105, .070), vec3(.42, .46, .43), n.y * .5 + .5) * ao + vec3(1., .97, .91) * lit * lit * lit * 1.02);
        c += room(r) * (.030 + .7 * f) + vec3(1.) * pow(clamp(dot(r, key), 0., 1.), 46.) * .45 + rim * .75;
        // And the glass in it: his eyes follow you; his mouth is a smile, or the sound he's making.
        vec3 q = own(p);
        float g = face(q.xy), glass = smoothstep(.007, -.007, g) * step(0., q.z);
        if (glass > 0.) {
          vec3 k = vec3(.0012, .0050, .0036) + vec3(.0005, .012, .006) * smoothstep(.35, -.5, q.y);
          k += room(r) * (.010 + .8 * f);
          k += vec3(.10, .16, .13) * smoothstep(.25, .75, q.y * .9 - q.x * .75) * smoothstep(0., -.10, g) * .40;
          k += LIME * .05 * smoothstep(-.06, 0., g);
          vec2 e = q.xy - vec2(L.x * .085, .02 + L.y * .06), side = vec2(abs(e.x) - .235, e.y - .035);
          float tall = mix(.135, .016, B);
          float open = box2(side, vec2(.068, tall), min(.068, tall));
          float smile = max(abs(length(side + vec2(0., .045)) - .098) - .032, -(side.y + .035));
          float eye = mix(open, smile, J);
          vec2 m = e - vec2(0., -.195);
          float grin = max(abs(length(m - vec2(0., .075)) - .115) - .016, m.y + .005);
          float bars = 9.;
          for (int i = -2; i <= 2; i++) { float b = float(i); bars = min(bars, box2(m - vec2(b * .062, 0.), vec2(.016, .018 + .062 * abs(sin(T * (5.2 + b * .9) + b * 1.9))), .016)); }
          float on = min(eye, mix(grin, bars, S));
          k += LIME * (1.15 * smoothstep(.007, -.007, on) + .17 * exp(-max(on, 0.) * 15.) + .030 * exp(-max(on, 0.) * 4.));
          c = mix(c, k, glass);
        }
        return c;
      }
      if (part < 3.5) {
        vec3 c = vec3(.010, .040, .026) * (.35 + 1.2 * clamp(dot(n, key), 0., 1.)) * (.4 + .6 * ao);
        return c + room(r) * (.045 + .7 * f) + rim * .5;
      }
      return LIME * (.95 + .25 * sin(T * 2.2) + S * .4);
    }

    void main() {
      vec2 u = (gl_FragCoord.xy * 2. - R) / min(R.x, R.y) * 1.42;
      vec3 from = vec3(0., 0., 5.2), ray = normalize(vec3(u / 5.2, -1.));
      float size = 2.84 / min(R.x, R.y);
      vec4 o = vec4(0.);

      // What's behind him: a glow, and sound going out.
      float far = length(u);
      float glow = exp(-far * far * 1.15) * .34 * smoothstep(1.42, .85, far);
      o.rgb += vec3(.36, .80, .20) * glow * .55;
      o.a += glow * .22;
      for (int i = 0; i < 3; i++) {
        float k = fract(T * (.10 + .10 * S) + float(i) / 3.);
        float line = smoothstep(size * 1.6, 0., abs(far - mix(.80, 1.40, k)));
        o.rgb += vec3(.72, 1., .30) * line * (1. - k) * smoothstep(0., .25, k) * (.26 + .35 * S);
      }

      float b = dot(from, ray), c = dot(from, from) - 1.35, h = b * b - c;
      if (h > 0.) {
        float t = -b - sqrt(h), near = 1e3, best = t;
        for (int i = 0; i < 72; i++) {
          float d = him(from + ray * t).x;
          if (d < near) { near = d; best = t; }
          if (d < .0004 || t > 7.) break;
          t += d * .85;
        }
        float cover = 1. - smoothstep(0., size * 1.1, near);
        if (cover > 0.) {
          vec3 p = from + ray * best, col = look(p, ray, him(p).y);
          col = col / (1. + col * .10);
          col = pow(clamp(col, 0., 1.), vec3(.4545));
          o = mix(o, vec4(col, 1.), cover);
        }
      }
      gl_FragColor = o;
    }`

  // -------------------------------------------------------------------------
  // Running them

  const backCanvas = document.createElement('canvas')
  stage.append(backCanvas)
  const back = painter(backCanvas, BACKDROP, ['R', 'M', 'T', 'E', 'H', 'W'])
  if (!back) backCanvas.remove()

  const himCanvas = document.createElement('canvas')
  himCanvas.className = 'buddy-canvas'
  himCanvas.setAttribute('aria-hidden', 'true')
  const buddy = painter(himCanvas, BUDDY, ['R', 'L', 'T', 'B', 'J', 'S'])

  const pointer = { x: .7, y: .3, at: -1e9 }        // in the window, and when it last moved
  addEventListener('pointermove', e => { pointer.x = e.clientX / innerWidth; pointer.y = e.clientY / innerHeight; pointer.at = performance.now() }, { passive: true })

  const is = { mx: .7, my: .3, lively: 0, warm: 0, deep: .6, lx: 0, ly: 0, blink: 0, happy: 0, talk: 0 }
  let blinkAt = 2200, happyUntil = 0
  himCanvas.addEventListener('click', () => { happyUntil = performance.now() + 2200 })

  /** Where he looks: at you, at what you're typing in, or about the place. */
  function lookAt(now) {
    const box = himCanvas.getBoundingClientRect(), x = box.left + box.width / 2, y = box.top + box.height / 2
    const typing = document.activeElement?.matches?.('input[type=url], input[type=text], input[type=password], input[type=search], textarea') && document.activeElement.getBoundingClientRect()
    const to = now - pointer.at < 5000 ? [pointer.x * innerWidth, pointer.y * innerHeight]
      : typing ? [typing.left + typing.width * .4, typing.top + typing.height / 2] : null
    if (to) return [clamp((to[0] - x) / 620, -1, 1), clamp((y - to[1]) / 420, -1, 1)]
    const s = now / 1000
    return [Math.sin(s * .42) * .45 + Math.sin(s * .17) * .25, Math.sin(s * .31) * .22]
  }

  let last = 0, slow = 0, detail = 1, tired = false, seen = true, running = false
  const onScreen = new IntersectionObserver(all => { seen = all[all.length - 1].isIntersecting; wake() })
  onScreen.observe(stage)

  function frame(now) {
    if (document.hidden || !seen) { running = false; return }
    // Smooth while you're moving about in it, half that when you aren't, and
    // slower still behind another window: a meeting may need the power.
    const every = !document.hasFocus() ? 66 : now - pointer.at < 2500 ? 0 : 32
    if (now - last >= every - 2) {
      const gap = Math.min(now - last, 100), by = 1 - Math.exp(-gap / 160)
      last = now
      const began = performance.now()
      paint(now, by)
      // Too much for this computer: less detail, and if it still is, no movement.
      slow = performance.now() - began > 24 || (every === 0 && gap > 60) ? slow + 1 : Math.max(0, slow - 1)
      if (slow > 30) { slow = 0; if (detail > .6) detail -= .2; else { tired = true; running = false; return } }
    }
    requestAnimationFrame(frame)
  }
  function paint(now, by) {
    const t = still.matches ? 4 : now / 1000
    const live = Boolean(document.querySelector('.mh.live:not(.hb), .call.here'))
    if (back) {
      is.mx = ease(is.mx, pointer.x, by * .35); is.my = ease(is.my, pointer.y * innerHeight / Math.max(1, backCanvas.clientHeight), by * .35)
      is.lively = ease(is.lively, live ? 1 : .12, by * .3); is.warm = ease(is.warm, document.querySelector('.mh.hb') || live ? .55 : 0, by * .3)
      is.deep = ease(is.deep, clamp(stage.clientHeight / backCanvas.clientHeight, .2, 1), still.matches ? 1 : by * .6)
      back.draw({ R: back.size(Math.min(devicePixelRatio, 1.25) * detail, 1900), M: [is.mx, is.my], T: t, E: is.lively, H: is.deep, W: is.warm })
    }
    if (buddy && himCanvas.isConnected) {
      const mood = himCanvas.parentElement.dataset.buddy
      const [lx, ly] = still.matches ? [-.35, .1] : lookAt(now)
      is.lx = ease(is.lx, lx, by * .75); is.ly = ease(is.ly, ly, by * .75)
      if (now > blinkAt + 170) blinkAt = now + 1600 + Math.random() * 4200
      is.blink = still.matches ? 0 : now > blinkAt ? Math.sin(Math.PI * (now - blinkAt) / 170) : 0
      is.happy = ease(is.happy, now < happyUntil || mood === 'happy' ? 1 : 0, by * 1.2)
      is.talk = ease(is.talk, mood === 'live' ? 1 : 0, by)
      buddy.draw({ R: buddy.size(clamp(devicePixelRatio * 1.25, 1.5, 2) * detail, 900), L: [is.lx, is.ly], T: t, B: is.blink, J: is.happy, S: is.talk })
    }
  }
  function wake() {
    if (still.matches || tired) { requestAnimationFrame(now => paint(now, 1)); return }
    if (running || document.hidden || !seen || (!back && !buddy)) return
    running = true; last = performance.now(); requestAnimationFrame(frame)
  }
  document.addEventListener('visibilitychange', wake)
  addEventListener('focus', wake)

  // -------------------------------------------------------------------------
  // The stage grows and shrinks to fit the top of whichever page is showing

  const top = document.querySelector('.top')
  function fit() {
    const hero = view.querySelector('.hh, .mh, .ph')
    const deep = hero ? hero.getBoundingClientRect().bottom + scrollY + (hero.nextElementSibling ? 84 : 40) : top.offsetHeight + 190
    const tall = `${Math.round(deep)}px`
    if (stage.style.height !== tall) stage.style.height = tall
    const home = view.querySelector('[data-buddy]')
    if (buddy && home && himCanvas.parentElement !== home) { home.classList.add('alive'); home.append(himCanvas) }
    if (still.matches || tired) wake()
  }
  let due = 0
  const fitSoon = () => { cancelAnimationFrame(due); due = requestAnimationFrame(fit) }
  const sized = new ResizeObserver(fitSoon)
  for (const el of [view, top, document.getElementById('calls'), document.getElementById('notices')]) sized.observe(el)
  new MutationObserver(fitSoon).observe(view, { childList: true, subtree: true })
  addEventListener('resize', () => { fitSoon(); wake() })
  const scrolled = () => top.classList.toggle('scrolled', scrollY > 24)
  addEventListener('scroll', scrolled, { passive: true })
  scrolled(); fit(); wake()

  // -------------------------------------------------------------------------
  // Small pleasures

  // Cards catch the light under the pointer.
  addEventListener('pointermove', e => {
    const card = e.target.closest?.('.mt, .nt, .hb-item, .cn-tile, .hs > *, .la-notes li')
    if (!card) return
    const r = card.getBoundingClientRect()
    card.style.setProperty('--mx', `${e.clientX - r.left}px`)
    card.style.setProperty('--my', `${e.clientY - r.top}px`)
  }, { passive: true })

  let arriving = 0
  window.Look = {
    /** A page is being opened: what's on it comes in one thing after another. */
    arrive() {
      view.classList.remove('arriving')
      void view.offsetWidth
      view.classList.add('arriving')
      clearTimeout(arriving)
      arriving = setTimeout(() => view.classList.remove('arriving'), 1500)
      scrollTo(0, 0)
    },
    /** Something good happened. */
    smile(ms = 2200) { happyUntil = performance.now() + ms },
    /** A number, counted up to once. */
    count(el, to, say = n => String(n)) {
      if (still.matches || to < 2) { el.textContent = say(to); return el }
      const began = performance.now(), takes = 900
      const step = now => {
        const k = clamp((now - began) / takes, 0, 1)
        el.textContent = say(Math.round(to * (1 - (1 - k) ** 4)))
        if (k < 1) requestAnimationFrame(step)
      }
      el.textContent = say(0)
      requestAnimationFrame(step)
      return el
    },
    /** A burst of colour from something just ticked off. */
    burst(from, much = 14) {
      this.smile()
      if (still.matches) return
      const r = from.getBoundingClientRect()
      for (let i = 0; i < much; i++) {
        const bit = document.createElement('i'), a = Math.PI * 2 * (i + Math.random() * .6) / much, far = (much > 20 ? 130 : 46) + Math.random() * (much > 20 ? 170 : 40)
        bit.className = `spark s${i % 4}`
        bit.style.left = `${r.left + r.width / 2}px`
        bit.style.top = `${r.top + r.height / 2}px`
        document.body.append(bit)
        const x = Math.cos(a) * far, y = Math.sin(a) * far
        bit.animate([
          { transform: 'translate(-50%, -50%) scale(.2)', opacity: 1 },
          { transform: `translate(calc(-50% + ${x}px), calc(-50% + ${y}px)) rotate(${a * 200}deg) scale(1)`, opacity: 1, offset: .55, easing: 'cubic-bezier(.4, 0, .8, .6)' },
          { transform: `translate(calc(-50% + ${x * 1.15}px), calc(-50% + ${y + 70}px)) rotate(${a * 320}deg) scale(.4)`, opacity: 0 },
        ], { duration: 800 + Math.random() * 500, easing: 'cubic-bezier(.1, .8, .3, 1)' }).onfinish = () => bit.remove()
      }
    },
  }
})()
