// Read explicit participant labels and active-speaker markers, never whole tile text.
// Platform DOMs change; absence of evidence must produce an empty speaker list.
export function extractRoom({ botName = '' } = {}) {
  // "Priya (Guest)", "Buddy (Unverified)", "Sam (Host, me)": the same person
  // with a note from the client. Off it comes, or the bot looks like someone else.
  const note = /\s*\((?:unverified|guest|external|host|co-host|me|you|organi[sz]er|presenter)\b[^)]*\)\s*$/i
  const clean = value => {
    let text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
    while (note.test(text)) text = text.replace(note, '')
    return text.slice(0, 120)
  }
  const valid = value => value && /\p{L}/u.test(value) && !/^(mute|unmute|camera|microphone|participants|you)$/i.test(value)
  const isBot = name => Boolean(botName) && name.toLowerCase() === clean(botName).toLowerCase()
  const visible = node => node.getClientRects().length && getComputedStyle(node).visibility !== 'hidden'
  const labels = '[data-self-name], [data-participant-name], [data-tid="displayName"], [data-tid="roster-participant-name"], [data-tid="participant-name"], .participants-item__display-name, .video-avatar__avatar-name, .video-avatar__avatar-footer'
  const tiles = '[data-participant-id], [data-tid="participant-tile"], [data-tid="participant-item"], .participants-item, .video-avatar__avatar, .video-container__video-frame'
  const active = '[data-is-speaking="true"], [data-speaking="true"], [aria-label*="is speaking" i], [data-tid="participant-speaking"], .speaker-active, .active-speaker, [data-tid="voice-level-stream-outline"].vdi-frame-occlusion'
  // Zoom's big picture is whoever is talking; its small ones carry "--active".
  // The frame's name drifts between releases, but not its ending.
  const zoomActive = '.speaker-active-container__video-frame, [class*="single-"][class*="-container__video-frame"], [class*="__video-frame--active"]'
  // Meet's classes for how loud someone is, which change as they talk.
  const meetActive = '.Oaajhc, .HX2H7, .wEsLMd, .OgVli'
  const found = new Map()
  for (const label of document.querySelectorAll(labels)) {
    if (!visible(label)) continue
    const name = clean(label.getAttribute('data-self-name') || label.getAttribute('data-participant-name') || label.textContent)
    if (!valid(name)) continue
    const tile = label.closest(tiles) || label
    const id = tile.getAttribute('data-participant-id') || name
    const speaking = tile.matches(active) || [...tile.querySelectorAll(active)].some(visible) || Boolean(label.closest(zoomActive))
    const old = found.get(id)
    found.set(id, { id, name, speaking: speaking || !!old?.speaking })
  }
  // Google Meet names only the bot itself with data-self-name. Everyone else's
  // name is plain text in their tile, marked "do not translate".
  for (const tile of document.querySelectorAll('[data-participant-id]')) {
    if (!visible(tile)) continue
    const id = tile.getAttribute('data-participant-id')
    const label = [...tile.querySelectorAll('span.notranslate')].find(el => valid(clean(el.textContent))
      && !/^[a-z]+(_[a-z]+)+$/.test(el.textContent.trim()) && !/icon|symbol/i.test(el.className))
    const name = clean(label?.textContent || (tile.getAttribute('role') === 'listitem' ? tile.getAttribute('aria-label') : ''))
    const old = found.get(id)
    if (!old && !valid(name)) continue
    const speaking = Boolean(old?.speaking) || tile.matches(meetActive) || [...tile.querySelectorAll(meetActive)].some(visible) || flickering(tile)
    found.set(id, { id, name: old?.name || name, speaking })
  }
  // Teams wraps each person's picture in an element named after them.
  for (const tile of document.querySelectorAll('[data-stream-type][data-tid]')) {
    if (!visible(tile)) continue
    const name = clean(tile.getAttribute('data-tid'))
    // Its own names for things look like "video-stream-2" or "videoTile".
    if (!valid(name) || /^[a-z0-9]+([-_][a-z0-9]+)+$/.test(name) || /^[a-z]+([A-Z][a-z0-9]*)+$/.test(name)
      || /^(video|stage|participant|calling|voice)-/i.test(name)) continue
    const old = [...found.values()].find(p => p.name === name)
    if (old) old.speaking ||= framed(tile)
    else found.set(name, { id: name, name, speaking: framed(tile) })
  }
  for (const marker of document.querySelectorAll('[aria-label*="is speaking" i]')) {
    if (!visible(marker)) continue
    const name = clean(marker.getAttribute('aria-label')?.match(/^(.+?)\s+is speaking(?:[.,]|$)/i)?.[1])
    if (!valid(name)) continue
    const matches = [...found.values()].filter(p => p.name === name)
    if (matches.length === 1) matches[0].speaking = true
    else if (!matches.length) found.set(name, { id: name, name, speaking: true })
  }
  // These pages mark their tiles differently from release to release, so also
  // find each video tile's name label by where it is: a short line of text in
  // the bottom-left corner of a tile-sized box. Its names count only when
  // nobody but the bot was found above; its coloured frames always do.
  const alone = ![...found.values()].some(p => !isBot(p.name))
  const UI = /^(chat|people|raise|react|view|more|camera|mic|share|leave|apps|notes|rooms|controls|you|me|live|recording|transcribing|unmute|mute|pin|spotlight)$/i
  const nameLike = t => t.length >= 2 && t.length <= 60 && /\p{L}/u.test(t) && !/\d{1,2}:\d{2}/.test(t) && !UI.test(t) && !/[|•@]/.test(t)
  const seen = new Set()
  const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(), n = 0; node && n < 5000; node = walker.nextNode(), n++) {
    const name = clean(node.textContent)
    const label = node.parentElement
    if (!label || !nameLike(name) || seen.has(name) || !visible(label)) continue
    // Not a link, a button or a pop-up's text (Teams' recording notice has a
    // "Privacy policy" link in just the place a name would be).
    if (label.closest('a, button, [role="dialog"], [role="alertdialog"], [role="alert"], [role="status"], [role="tooltip"], [aria-live]')) continue
    const lr = label.getBoundingClientRect()
    let tile = label.parentElement
    for (let i = 0; tile && i < 10; i++, tile = tile.parentElement) {
      const tr = tile.getBoundingClientRect()
      if (tr.width >= 160 && tr.height >= 90) {
        const bottom = lr.bottom >= tr.top + tr.height * 0.7 && lr.bottom <= tr.bottom + 2
        const left = lr.left <= tr.left + tr.width * 0.5
        if (bottom && left && tr.height < innerHeight * 0.98) {
          seen.add(name)
          const known = [...found.values()].filter(p => p.name === name)
          if (known.length === 1) known[0].speaking ||= framed(tile)
          else if (!known.length && alone) found.set(name, { id: name, name, speaking: framed(tile) })
        }
        break
      }
    }
  }
  return [...found.values()].slice(0, 100)

  function saturated(c) {
    const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/.exec(c || '')
    if (!m || m[4] === '0') return false
    const v = [+m[1], +m[2], +m[3]]
    return Math.max(...v) - Math.min(...v) > 60
  }
  // The speaking frame: Teams' voice-level outline, or any coloured frame of 2px or more over the tile.
  function framed(el) {
    return [el, ...el.querySelectorAll('*')].slice(0, 400).some(n => {
      if (n.matches?.('[data-tid="voice-level-stream-outline"]') && n.classList.contains('vdi-frame-occlusion')) return true
      if (/(^|[-_\s])(is-?)?speaking($|[-_\s])|active-?speaker/i.test(typeof n.className === 'string' ? n.className : '') && !/not-?speaking/i.test(n.className)) return true
      const st = getComputedStyle(n)
      const r = n.getBoundingClientRect(), t = el.getBoundingClientRect()
      if (r.width < t.width * 0.9 || r.height < t.height * 0.9) return false
      return (parseFloat(st.borderTopWidth) >= 2 && saturated(st.borderTopColor) && st.borderTopStyle !== 'none')
        || (parseFloat(st.outlineWidth) >= 2 && saturated(st.outlineColor) && st.outlineStyle !== 'none')
        || (/inset|0px 0px 0px [2-9]/.test(st.boxShadow) && saturated(st.boxShadow))
    })
  }
  // Meet scrambles its class names, but while someone talks the little sound
  // bars on their tile change class many times a second, and nothing else that
  // small does. Three changes in just over a second is someone talking.
  function flickering(tile) {
    if (!window.__botFlicker) {
      const changes = window.__botFlicker = new WeakMap()
      new MutationObserver(list => {
        const now = performance.now()
        for (const { target } of list) {
          const of = target.closest('[data-participant-id]')
          if (!of || target.textContent.trim()) continue
          const r = target.getBoundingClientRect()
          if (!r.width || r.width > 64 || r.height > 64) continue
          const times = changes.get(of) || []
          // Several at the same instant are one change: a redraw, not a voice.
          if (now - (times.at(-1) ?? -1e9) > 50) changes.set(of, [...times.filter(t => now - t < 1200), now])
        }
      }).observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ['class'] })
    }
    return (window.__botFlicker.get(tile) || []).filter(t => performance.now() - t < 1200).length >= 3
  }
}

/**
 * What the page offers for telling who is there and who is talking, for the
 * bot's log: the markers Teams (and the others) put on tiles, names and
 * speaking outlines. When a release changes them, this says what to look for.
 */
export function pageClues() {
  const interesting = /tile|name|speak|voice|participant|roster|stage|avatar|video/i
  const tids = new Map(), classes = new Map()
  for (const el of document.querySelectorAll('[data-tid], [class]')) {
    const tid = el.getAttribute('data-tid')
    if (tid && interesting.test(tid)) tids.set(tid, (tids.get(tid) || 0) + 1)
    for (const c of (typeof el.className === 'string' ? el.className.split(/\s+/) : [])) if (/speak|voice|active|outline|occlusion|__video-frame|avatar-footer|notranslate/i.test(c)) classes.set(c, (classes.get(c) || 0) + 1)
  }
  const top = m => [...m].sort((a, b) => b[1] - a[1]).slice(0, 40).map(([k, n]) => `${k}×${n}`).join(' ')
  return `data-tid: ${top(tids) || '(none)'} | classes: ${top(classes) || '(none)'}`
}

export async function readRoom(page, { botName = '' } = {}) {
  const results = await Promise.all(page.frames().slice(0, 20).map(async frame => {
    let timer
    try {
      return await Promise.race([frame.evaluate(extractRoom, { botName }), new Promise(resolve => { timer = setTimeout(() => resolve([]), 800) })])
    } catch { return [] } finally { clearTimeout(timer) }
  }))
  const found = new Map()
  for (const person of results.flat()) {
    const key = person.id || person.name
    const previous = found.get(key)
    found.set(key, { ...person, speaking: person.speaking || !!previous?.speaking })
  }
  return [...found.values()]
}

export class SpeakerTracker {
  constructor(page, { botName = '', now = () => performance.now(), onLook = null } = {}) {
    this.page = page; this.botName = botName; this.now = now; this.onLook = onLook
    this.samples = []; this.people = new Map(); this.stopped = true
  }
  start(origin = this.now()) {
    this.origin = origin; this.stopped = false
    const poll = async () => {
      const before = this.now()
      const people = await readRoom(this.page, { botName: this.botName })
      if (this.stopped) return
      const atMs = Math.round(this.now() - this.origin)
      people.forEach(p => this.people.set(p.name, p))
      const speakers = people.filter(p => p.speaking && p.name.toLowerCase() !== this.botName.toLowerCase()).map(p => p.name)
      // A busy laptop reads a big meeting page slowly; up to 2.5 s is still a fair look.
      this.samples.push({ atMs, speakers, present: people.map(p => p.name), available: people.length > 0 && this.now() - before < 2500 })
      const room = this.room(atMs)
      if (room) this.onLook?.(room)
      // Bound memory; delayed uploads without retained observations stay unknown.
      this.samples = this.samples.filter(s => s.atMs > atMs - 600000)
      this.timer = setTimeout(poll, 400)
    }
    this.pending = poll()
  }
  context(timing) {
    if (!timing || !Number.isFinite(timing.startMs) || !Number.isFinite(timing.endMs)) return null
    return { ...timing, timeline: this.samples.filter(s => s.atMs >= timing.startMs - 2000 && s.atMs <= timing.endMs + 2000)
      .map(({ atMs, speakers, available }) => ({ atMs, speakers, available })),
      participantNames: [...this.people.keys()].slice(0, 100) }
  }
  /**
   * The meeting as it is now, without the bot: names seen at least twice in
   * the last 10 s (not a pop-up that flashed past), and who is shown talking.
   * Null when the page has told nothing lately, which is not an empty room.
   */
  room(atMs) {
    const recent = this.samples.filter(s => s.available && s.atMs > atMs - 10_000)
    if (!recent.length) return null
    const counts = new Map()
    for (const look of recent) for (const name of new Set(look.present)) counts.set(name, (counts.get(name) || 0) + 1)
    const bot = this.botName.toLowerCase()
    const people = [...counts].filter(([name, n]) => n >= 2 && name.toLowerCase() !== bot).map(([name]) => name).sort()
    const last = recent.at(-1)
    return { people, talking: last.atMs === atMs ? last.speakers.filter(n => people.includes(n)).sort() : [] }
  }
  /**
   * Who was there while this audio was recorded: names on the page in at least
   * a third of the looks. One look as the audio is sent is not enough: by the
   * last piece of a meeting, everyone has gone.
   */
  attendance(timing) {
    const looks = this.samples.filter(s => s.available && s.atMs >= timing?.startMs && s.atMs <= timing?.endMs)
    const counts = new Map()
    for (const look of looks) for (const name of new Set(look.present)) counts.set(name, (counts.get(name) || 0) + 1)
    return [...counts].filter(([, n]) => n >= looks.length / 3).map(([name]) => ({ name }))
  }
  stop() { this.stopped = true; clearTimeout(this.timer) }
}
