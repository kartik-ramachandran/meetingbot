import { app, BrowserWindow, globalShortcut, ipcMain, powerMonitor, screen, session, shell } from 'electron'
import { appPost, meetingLinkFromClipboard, takeScreenshot, captureScreen, recordingSource, recordingFile, showFile } from './desk-actions.js'
import { findFiles, readFound, openFound } from './desk-files.js'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { candidates, finishReminder } from './reminders.js'
import { nextAlert, itemsOf, tell } from './alerts.js'
import { KINDS, INTERVALS, wellbeingState, wellbeingCandidate, wellbeingShown, finishWellbeing, noteActivity } from './wellbeing.js'

const here = path.dirname(fileURLToPath(import.meta.url))
export function createCompanion({ home, prefs, savePrefs, openMeeting, openApp = () => {}, openPage = () => openApp(), notify = () => {}, menuIcon = () => undefined, changed }) {
  const state = prefs.companion ||= { enabled: true, corner: 'right', notes: [] }
  if (['tom', 'jerry', 'thomas', 'ironman'].includes(state.avatarStyle)) { state.avatarStyle = 'robot'; savePrefs() }
  let overlay, ready = false, current = null, busy = false, acting = false, expiry, lastShown = 0, closed = false
  const greeting = { demo: true, title: 'A little help, right on time.', text: 'I’ll walk over before your meetings and when your notes are ready. Set a reminder from any meeting’s Notes tab.', kind: 'demo' }
  // Saved settings may switch hands-free on or off (a pause, the tray checkbox).
  const save = () => { savePrefs(); changed(); tellHandsFree() }
  const paused = () => state.enabled === false || state.pauseUntil > Date.now()
  // Email and calendar alerts are Windows notifications, not the robot, with
  // their own switches: they carry on when the other reminders are off, and stop for "Quiet for 1 hour" like everything.
  const alerts = state.alerts ||= {}
  for (const was of ['robot', 'speak', 'toast']) delete alerts[was]      // the robot used to say them
  const alerting = () => alerts.on !== false && !(state.pauseUntil > Date.now())
  const request = async resource => {
    const response = await session.defaultSession.fetch(`${home}${resource}`, { signal: AbortSignal.timeout(8000) })
    if (!response.ok) throw new Error(`Reminder request: ${response.status}`)
    return response.json()
  }
  const meetings = () => request('api/app/meetings')

  // Heartbeat (server/heartbeat.js): anything due today brings the robot over.
  // Checked every five minutes; Open marks it seen, a snooze brings it back.
  let heartbeatChecked = 0, heartbeatItems = []
  async function heartbeatAlert() {
    if (Date.now() - heartbeatChecked > 5 * 60_000) {
      heartbeatChecked = Date.now()
      try { heartbeatItems = (await request('api/app/heartbeat')).inbox || [] } catch { heartbeatItems = [] }
    }
    const snoozed = state.heartbeatSnooze || {}
    const item = heartbeatItems.find(i => i.priority === 'P0' && !i.announcedAt && !(snoozed[i.id] > Date.now()))
    return item ? { key: `heartbeat:${item.id}`, kind: 'heartbeat', heartbeatId: item.id, title: 'Heads up', text: [item.title, item.nextStep].filter(Boolean).join('. '), speak: true } : null
  }

  /** Weekday mornings, once: what the day holds, in numbers and times (the server's /api/app/brief). */
  let briefChecked = 0
  async function morningBrief(now = new Date()) {
    const today = now.toDateString()
    if (state.briefed === today || [0, 6].includes(now.getDay()) || now.getHours() < 8 || now.getHours() >= 11 || Date.now() - briefChecked < 5 * 60_000) return null
    briefChecked = Date.now()
    try {
      const brief = await request('api/app/brief')
      return brief.ready ? { title: 'Good morning', text: brief.text } : null
    } catch { return null }
  }

  /** What there is to speak up about: the server's /api/app/alerts, looked at once a minute. */
  let news = null, newsAt = 0
  async function latestNews(records) {
    if (Date.now() - newsAt > 60_000) {
      newsAt = Date.now()
      try { news = await request('api/app/alerts') } catch { news = null }
    }
    // Buddy's own reminder, when those are on, covers a meeting it is going to.
    const going = paused() ? [] : records.filter(m => ['scheduled', 'starting', 'joining', 'recording'].includes(m.status)).map(m => Date.parse(m.joinAt)).filter(Number.isFinite)
    return news && { ...news, soon: (news.soon || []).filter(s => Date.parse(s.start) > Date.now() && !going.some(t => Math.abs(t - Date.parse(s.start)) < 600_000)) }
  }

  /** Tell them: the morning brief first, then whatever is new. One at a time. */
  async function speakUp(records) {
    const now = await latestNews(records)
    if (!now || closed || !alerting()) return
    const busyNow = now.busy || records.some(m => ['joining', 'recording'].includes(m.status))
    const tellThem = a => notify({ title: a.title, text: a.text, silent: busyNow || alerts.sound === false, click: () => openPage(a.page || '#/day') })
    const brief = busyNow ? null : await morningBrief()
    if (closed || !alerting()) return
    if (brief) {
      state.briefed = new Date().toDateString()
      // It has the numbers in it already.
      tell(state, itemsOf(now).filter(i => i.kind === 'email' || (i.kind === 'clash' && new Date(i.start).toDateString() === state.briefed)).map(i => i.id))
      tellThem(brief)
      savePrefs()
      return
    }
    const next = nextAlert({ ...now, busy: busyNow }, state)
    if (next) { tellThem(next); tell(state, next.ids); savePrefs() }
  }

  /** After "check my stuff": wait for the check (a few minutes at most), then say what it found. */
  async function reportHeartbeat() {
    for (let i = 0; i < 20; i++) {
      await new Promise(r => setTimeout(r, 15_000))
      let hb
      try { hb = await request('api/app/heartbeat') } catch { return }
      if (hb.running) continue
      heartbeatItems = hb.inbox || []
      heartbeatChecked = Date.now()
      const failed = hb.checkpoints?.[0]?.error
      const urgent = heartbeatItems.filter(item => item.priority === 'P0')
      const text = failed ? `I couldn’t finish the check: ${failed}`
        : !heartbeatItems.length ? 'Nothing needs you right now.'
          : `${heartbeatItems.length === 1 ? 'One thing needs' : `${heartbeatItems.length} things need`} you${urgent.length ? `, ${urgent.length} of them today` : ''}. Top of the list: ${heartbeatItems[0].title}.`
      // Shown like a reminder, once nothing else is on screen.
      for (let wait = 0; wait < 40 && (current || paused()); wait++) await new Promise(r => setTimeout(r, 15_000))
      if (!paused()) show({ demo: true, kind: 'demo', title: 'Heartbeat checked', text, speak: true })
      return
    }
  }
  function onTop() {
    if (!overlay || overlay.isDestroyed()) return
    overlay.setAlwaysOnTop(true, 'screen-saver')
    overlay.moveTop()
  }
  function position() {
    if (!overlay || overlay.isDestroyed()) return
    // A screen chosen in the tray menu; otherwise the screen you are working
    // on (where the mouse is) as it walks on.
    const display = screen.getAllDisplays().find(d => d.id === state.display)
      || screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    const { x, y, width, height } = display.workArea
    // Tall enough for the bubble with its chat box above the robot.
    overlay.setBounds({ x: state.corner === 'left' ? x : x + width - 420, y: y + height - 560, width: 420, height: 560 })
  }
  function hide() {
    clearTimeout(expiry)
    current = null
    overlay?.hide()
    overlay?.setIgnoreMouseEvents(true, { forward: true })
  }
  // `force`: asked for from the tray, so it comes out even when paused.
  function show(reminder, force = false) {
    if (!ready || (!force && (current || paused()))) return
    current = reminder
    lastShown = Date.now()
    position()
    overlay.setIgnoreMouseEvents(true, { forward: true })
    overlay.webContents.send('companion:show', { ...reminder, corner: state.corner, avatarStyle: state.avatarStyle || 'robot' })
    onTop()
    overlay.showInactive()
    // Unanswered reminders return in five minutes instead of being silently lost.
    expiry = setTimeout(() => {
      overlay.webContents.send('companion:leave')
      // An unanswered wellbeing reminder was still seen: its timer restarts.
      expiry = setTimeout(() => act(reminder.kind === 'wellbeing' ? 'dismiss' : 'snooze'), 2000)
    }, 45_000)
  }
  async function act(action) {
    // 'snooze:15' and the like: snoozed for that many minutes (from the bubble's menu).
    const minutes = /^snooze:(5|10|15|30|60|120)$/.exec(action)?.[1]
    if (minutes) action = 'snooze'
    if (!current || acting || !['open', 'join', 'snooze', 'dismiss', 'pause'].includes(action)) return
    // A conversation just ends; there is nothing to snooze or mark done.
    if (current.kind === 'assistant') { talking = false; hide(); return }
    const reminder = current
    const snooze = action === 'snooze' && (minutes ? Number(minutes) : true)
    if (action === 'pause') { state.pauseUntil = Date.now() + 3_600_000; hide(); save(); return }
    if (reminder.kind === 'wellbeing') {
      finishWellbeing(state, reminder, snooze)
      hide(); save(); return
    }
    if (reminder.kind === 'heartbeat') {
      hide()
      if (action === 'open' || action === 'dismiss') {
        heartbeatItems = heartbeatItems.filter(i => i.id !== reminder.heartbeatId)
        appPost(home, `api/app/heartbeat/items/${reminder.heartbeatId}`, { announced: true }).catch(e => console.warn('[companion] heartbeat:', e.message))
        if (action === 'open') openPage('#/heartbeat')
      } else {
        state.heartbeatSnooze = { ...state.heartbeatSnooze, [reminder.heartbeatId]: Date.now() + (snooze === true ? 30 : snooze || 30) * 60_000 }
        save()
      }
      return
    }
    acting = true
    try {
      if (['join', 'open'].includes(action) && reminder.id) {
        // Recheck authorization and existence on every action, including after sign-out.
        const record = await request(`api/app/meetings/${encodeURIComponent(reminder.id)}`)
        if (current !== reminder) return
        if (action === 'join') {
          // Public links may mask meeting passcodes. Open the meeting page in that case.
          if (/^https:\/\//i.test(record.url || '') && !record.url.includes('••••')) await shell.openExternal(record.url)
          else openMeeting(reminder.id)
        } else openMeeting(reminder.id)
      }
      if (!reminder.demo) finishReminder(state, reminder, snooze)
      save()
    } catch (error) {
      console.warn('[companion]', error.message)
      if (reminder.id) openMeeting(reminder.id)
    } finally {
      acting = false
      if (current === reminder) hide()
    }
  }
  async function tick() {
    if (busy || closed || !ready || (paused() && !alerting())) return
    busy = true
    try {
      // Away from the computer counts as a break for the wellbeing timers.
      const idleSeconds = powerMonitor.getSystemIdleTime()
      const wasAway = wellbeingState(state).away
      if (!paused()) noteActivity(state, idleSeconds)
      if (wasAway !== state.wellbeing.away) savePrefs()
      let records = null
      try { records = await meetings() }
      catch { if (current?.id) hide() /* Offline or signed out: never surface cached private content. */ }
      if (closed || (paused() && !alerting())) return
      if (records && current?.id && !candidates(records, state).some(r => r.key === current.key)) hide()
      // Nobody there to tell? Then it waits until they are back.
      if (records && alerting() && idleSeconds < 300 && powerMonitor.getSystemIdleState(300) !== 'locked') await speakUp(records)
      if (!current && Date.now() - lastShown > 15_000) {
        const off = paused()
        const next = records && !off ? candidates(records, state)[0] : null
        // Wellbeing reminders wait for a moment with no meeting reminder, and
        // never interrupt a meeting the notetaker is in.
        const inMeeting = (records || []).some(m => ['joining', 'recording'].includes(m.status))
        if (records && inMeeting !== inMeetingNow) { inMeetingNow = inMeeting; tellHandsFree() }
        if (off) return
        const urgent = next || inMeeting ? null : await heartbeatAlert()
        const care = next || urgent ? null : wellbeingCandidate(state, { inMeeting, idleSeconds })
        if (next) show(next)
        else if (urgent) show(urgent)
        else if (care) { show(care); if (current === care) { wellbeingShown(state); save() } }
        else if (!state.introduced && records) show(greeting)
        if (!state.introduced && records) { state.introduced = true; save() }
      }
    } finally { busy = false }
  }
  /** Tray → Show the robot: walk out now and say what is coming up. */
  async function summon() {
    if (!ready || closed) return
    hide()
    let records = []
    try { records = await meetings() } catch { /* signed out or offline: no meetings to mention */ }
    const now = Date.now()
    const clock = t => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    const nextMeeting = records.filter(m => m.status === 'scheduled' && Date.parse(m.joinAt) > now)
      .sort((a, b) => Date.parse(a.joinAt) - Date.parse(b.joinAt))[0]
    const w = wellbeingState(state)
    const nextCare = w.enabled === false ? null : Object.entries(KINDS)
      .filter(([kind]) => w.kinds[kind].on)
      .map(([kind, k]) => ({ label: k.label.toLowerCase(), at: Math.max(w.last[kind] + w.kinds[kind].every * 60_000, w.snoozed[kind] || 0) }))
      .sort((a, b) => a.at - b.at)[0]
    const lines = []
    if (nextMeeting) {
      const sameDay = new Date(nextMeeting.joinAt).toDateString() === new Date().toDateString()
      lines.push(`I’ll join your next meeting ${sameDay ? 'at' : 'on'} ${sameDay ? clock(nextMeeting.joinAt) : new Date(nextMeeting.joinAt).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}.`)
    } else lines.push('No meetings booked for me yet.')
    if (nextCare) {
      const mins = Math.round((nextCare.at - now) / 60_000)
      lines.push(mins <= 0 ? `Time to ${nextCare.label} soon.` : `I’ll remind you to ${nextCare.label} in ${mins} min.`)
    }
    if (paused()) lines.push('Reminders are paused for now.')
    show({ demo: true, kind: 'hello', title: 'Hi, I’m here!', text: lines.join(' '), speak: w.speak !== false }, true)
  }

  // ---------------------------------------------------------------------
  // Talking to Buddy: Ctrl+Alt+B, a click on the robot, or "Hey Buddy" when
  // hands-free is on. The robot's window records what is said; the app works
  // out the reply and an action with the configured AI (assistant.js in the
  // server); the action is carried out here, on this computer.

  const HOTKEY = 'CommandOrControl+Alt+B'
  let talking = false            // a conversation is on screen
  let history = []               // the last few exchanges, for follow-ups
  let recording = null           // { file, stream, done } while the screen is being recorded
  let lastFiles = []             // the files last found, numbered for "read the second one"
  let inMeetingNow = false

  const handsFreeOn = () => state.handsFree === true && !paused() && !inMeetingNow
  function tellHandsFree() {
    if (ready && overlay && !overlay.isDestroyed()) overlay.webContents.send('companion:handsfree', { on: handsFreeOn(), corner: state.corner, avatarStyle: state.avatarStyle || 'robot' })
  }

  /** The robot comes on screen for a conversation (instead of any reminder). */
  function showTalk() {
    clearTimeout(expiry)
    current = { kind: 'assistant', key: `assistant:${Date.now()}` }
    talking = true
    lastShown = Date.now()
    position()
    onTop()
    overlay.showInactive()
  }

  /** It leaves a minute after its last answer, unless spoken to again. */
  function armExpiry() {
    clearTimeout(expiry)
    expiry = setTimeout(() => {
      overlay.webContents.send('companion:leave')
      expiry = setTimeout(() => { if (current?.kind === 'assistant') { talking = false; hide() } }, 2000)
    }, 60_000)
  }

  function listen() {
    if (!ready || closed) return
    showTalk()
    overlay.webContents.send('companion:listen', { corner: state.corner, avatarStyle: state.avatarStyle || 'robot' })
  }

  const clamp = (n, lo, hi, fallback) => (Number.isFinite(Number(n)) ? Math.min(hi, Math.max(lo, Number(n))) : fallback)

  /** Carry out what was asked for. Returns what to say instead, or undefined to keep the model's words. */
  async function perform(action, said) {
    switch (action.type) {
      case 'screenshot': {
        await takeScreenshot()
        return 'Done. It’s in your Pictures folder, under Buddy, and copied so you can paste it.'
      }
      case 'start_recording': {
        if (recording) return 'I’m already recording your screen. Say stop recording when you’re done.'
        const sourceId = await recordingSource()
        const { file, stream } = recordingFile()
        let finish
        recording = { file, stream, done: new Promise(r => { finish = r }), finish }
        // An hour at most: a recording nobody stops would fill the disk.
        recording.limit = setTimeout(() => stopRecording(), 60 * 60_000)
        overlay.webContents.send('companion:record', { start: true, sourceId })
        changed()
        return said || 'Recording your screen. Say stop recording when you’re done.'
      }
      case 'stop_recording': {
        if (!recording) return 'I’m not recording the screen right now.'
        const file = await stopRecording()
        return file ? 'Stopped. The recording is in your Videos folder, under Buddy.' : 'Stopped, but the recording didn’t save properly.'
      }
      case 'look_at_screen': {
        let image = await captureScreen()
        if (image.getSize().width > 1920) image = image.resize({ width: 1920 })
        const reply = await appPost(home, 'api/app/assistant/look', { image: image.toJPEG(80).toString('base64'), question: action.question || 'What is on my screen?' }, 90_000)
        return reply?.say
      }
      case 'send_buddy': {
        const url = !action.link || action.link === 'clipboard' ? meetingLinkFromClipboard() : action.link
        if (!url) return 'I couldn’t find a meeting link. Copy the meeting’s link first, then ask me again.'
        const joinAt = action.join_at && Date.parse(action.join_at) > Date.now() + 60_000 ? new Date(action.join_at).toISOString() : undefined
        const rec = await appPost(home, 'api/app/meetings', { url, joinAt, talk: action.talk !== false, botName: 'Buddy', avatar: true, avatarStyle: state.avatarStyle || 'robot' })
        if (rec?.shared) return 'I’m already in that meeting.'
        return said || (joinAt ? 'Done, I’ll join at that time.' : 'On my way. Let me in from the lobby.')
      }
      case 'stop_buddy': {
        if (!/^[\w-]{1,64}$/.test(action.meeting_id || '')) return 'I’m not sure which meeting you mean.'
        await appPost(home, `api/app/meetings/${action.meeting_id}/stop`, {})
        return said || 'Okay, I’m leaving that meeting and writing the notes.'
      }
      case 'remind': {
        const minutes = clamp(action.minutes, 1, 24 * 60, null)
        if (!minutes) return 'When should I remind you?'
        state.personal ||= []
        state.personal.push({ key: `personal:${Date.now()}`, at: Date.now() + minutes * 60_000, text: String(action.text || '').trim().slice(0, 240) })
        save()
        return said
      }
      case 'pause_wellbeing': {
        const minutes = clamp(action.minutes, 5, 8 * 60, 60)
        const w = wellbeingState(state)
        const kinds = KINDS[action.kind] ? [action.kind] : Object.keys(KINDS)
        for (const kind of kinds) w.snoozed[kind] = Date.now() + minutes * 60_000
        save()
        return said
      }
      case 'open_meeting': {
        if (/^[\w-]{1,64}$/.test(action.meeting_id || '')) openMeeting(action.meeting_id)
        return said
      }
      case 'open_app': {
        openApp()
        return said
      }
      case 'open_url': {
        // Only web pages, opened in the person's own browser.
        if (/^https?:\/\//i.test(action.url || '')) await shell.openExternal(action.url)
        return said
      }
      case 'heartbeat_started': {
        reportHeartbeat()
        return said
      }
      case 'find_files': {
        const { files, total, why } = await findFiles({ query: action.query, kind: action.kind, sinceDays: action.since_days, place: action.place })
        if (why) return 'What should I look for? Tell me a word in the file’s name or in what it says.'
        if (!files.length) return 'I couldn’t find any files like that.'
        lastFiles = files
        const when = iso => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: '2-digit' })
        const show = files.map((f, i) => `${i + 1}. ${f.name.length > 36 ? `${f.name.slice(0, 33)}…` : f.name}  ·  ${when(f.modified)}`).join('\n')
        const more = total > files.length ? ` (${total} in all; these are the best matches)` : ''
        return {
          say: `I found ${files.length === 1 ? 'one file' : `${files.length} files`}${more}. ${files.length === 1 ? 'It’s' : 'The top one is'} ${files[0].name.replace(/\.[^.]+$/, '')}. Ask me to read or open one by its number.`,
          show: `${files.length === 1 ? 'One file' : `${files.length} files`}${more}:\n${show}`,
        }
      }
      case 'read_files': {
        const picked = [...new Set((Array.isArray(action.files) ? action.files : [action.files]).map(Number))]
          .filter(n => Number.isInteger(n) && n >= 1 && n <= lastFiles.length).slice(0, 3).map(n => lastFiles[n - 1])
        if (!picked.length) return lastFiles.length ? `Which one? Say a number from 1 to ${lastFiles.length}.` : 'Which file? Ask me to find it first.'
        const read = await Promise.all(picked.map(readFound))
        const question = action.question || 'Summarise it.'
        // Documents are read as text; a picture goes to the model that can see (one at a time).
        const documents = read.filter(f => !f.image)
        if (!documents.length) {
          return (await appPost(home, 'api/app/assistant/look', { image: read[0].data, name: read[0].name, question }, 90_000))?.say
        }
        const reply = await appPost(home, 'api/app/assistant/read', { files: documents, question }, 180_000)
        return reply?.say
      }
      case 'open_file': {
        const n = Number(action.file)
        const file = Number.isInteger(n) && n >= 1 && n <= lastFiles.length ? lastFiles[n - 1] : null
        if (!file) return lastFiles.length ? `Which one? Say a number from 1 to ${lastFiles.length}.` : 'Which file? Ask me to find it first.'
        const how = await openFound(file, action.in_folder === true)
        return how === 'folder' ? `Here it is in its folder: ${file.folder}.` : `Opening ${file.name.replace(/\.[^.]+$/, '')}.`
      }
    }
    return said
  }

  async function stopRecording() {
    const rec = recording
    if (!rec) return null
    clearTimeout(rec.limit)
    overlay.webContents.send('companion:record', { stop: true })
    // The last piece arrives after stop; give it a few seconds at most.
    const ok = await Promise.race([rec.done, new Promise(r => setTimeout(() => r(false), 8000))])
    await new Promise(r => rec.stream.end(r))
    recording = null
    changed()
    if (ok !== false) showFile(rec.file)
    return ok === false ? null : rec.file
  }

  /** What was said, from the robot's window: the reply to show and say. */
  async function respond({ audio, text, wake }) {
    let reply
    try {
      reply = await appPost(home, 'api/app/assistant', { audio, text, wake: Boolean(wake), history, clipboardLink: meetingLinkFromClipboard(),
        files: lastFiles.map(({ name, folder, modified }) => ({ name, folder, modified })) })
    } catch (error) {
      console.warn('[companion] assistant:', error.message)
      if (wake) return { ignored: true }
      armExpiry()
      return { heard: '', say: 'Sorry, I couldn’t reach the app just now.' }
    }
    if (reply.ignored || (wake && !reply.say)) return { ignored: true }
    if (wake && !talking) showTalk()
    let say = reply.say, show
    if (reply.action) {
      try {
        // An action returns what to say, or { say, show } to put more on screen than is said.
        const done = await perform(reply.action, reply.say)
        if (done && typeof done === 'object') ({ say, show } = done)
        else say = done || reply.say
      } catch (error) { console.warn('[companion] action:', error.message); say = `Sorry, that didn’t work: ${error.message}.` }
    }
    if (reply.heard) history = [...history, { you: reply.heard, buddy: say }].slice(-6)
    armExpiry()
    return { heard: reply.heard, say, show, listen: Boolean(reply.listen) }
  }

  // Tray menu: how it tells them about email and the calendar.
  function alertsMenu() {
    const item = (key, label) => ({ label, type: 'checkbox', checked: alerts[key] !== false, click: i => { alerts[key] = i.checked; save(); tick() } })
    return { label: 'Alerts', icon: menuIcon('alerts'), submenu: [item('on', 'Notify me'), item('sound', 'With a sound'), { type: 'separator' }, item('soon', 'Before meetings in my calendar too'), item('calls', 'Ask to join when I’m on a call')] }
  }

  // Tray menu: which wellbeing reminders, how often, and whether it speaks.
  function wellbeingMenu() {
    const w = wellbeingState(state)
    const on = w.enabled !== false
    return { label: 'Wellbeing reminders', icon: menuIcon('heart'), submenu: [
      { label: 'Remind me to look after myself', type: 'checkbox', checked: on, click: item => { w.enabled = item.checked; save(); tick() } },
      { label: 'Say them out loud', type: 'checkbox', checked: w.speak !== false, enabled: on, click: item => { w.speak = item.checked; save() } },
      { type: 'separator' },
      ...Object.entries(KINDS).map(([kind, k]) => ({ label: k.label, icon: menuIcon(`care-${kind}`), enabled: on, submenu: [
        { label: 'On', type: 'checkbox', checked: w.kinds[kind].on, click: item => { w.kinds[kind].on = item.checked; w.last[kind] = Date.now(); save() } },
        { type: 'separator' },
        ...INTERVALS.map(n => ({ label: `Every ${n} minutes`, type: 'radio', checked: w.kinds[kind].every === n, click: () => { w.kinds[kind].every = n; save() } })),
      ] })),
      { type: 'separator' },
      { label: 'Show one now', icon: menuIcon('show'), enabled: on && !paused(), click: () => {
        hide()
        const kinds = Object.keys(KINDS).filter(k => w.kinds[k].on)
        const kind = kinds[Math.floor(Math.random() * kinds.length)] || 'water'
        const [title, text] = KINDS[kind].lines[0]
        show({ key: `wellbeing:${kind}:${Date.now()}`, kind: 'wellbeing', care: kind, title, text, speak: w.speak !== false })
      } },
    ] }
  }

  overlay = new BrowserWindow({ width: 420, height: 560, transparent: true, frame: false,
    show: false, resizable: false, skipTaskbar: true, alwaysOnTop: true, hasShadow: false,
    // Not throttled while hidden: hands-free listening runs with the robot off screen.
    webPreferences: { preload: path.join(here, 'companion-preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false },
  })
  // Above every app and page, full-screen ones included. Windows can drop the
  // flag when the window is hidden between reminders, so it is set again each
  // time the robot comes on (onTop), and checked while it is on screen. Not
  // onTop here: raising a hidden window shows it, and the robot walks on.
  overlay.setAlwaysOnTop(true, 'screen-saver')
  setInterval(() => { if (overlay && !overlay.isDestroyed() && overlay.isVisible()) onTop() }, 3000).unref?.()
  overlay.setContentProtection(true)
  overlay.setIgnoreMouseEvents(true, { forward: true })
  overlay.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  overlay.webContents.on('will-navigate', event => event.preventDefault())
  const trusted = event => event.sender === overlay.webContents && event.senderFrame === overlay.webContents.mainFrame
  ipcMain.on('companion:ready', event => { if (trusted(event)) { ready = true; tick(); tellHandsFree() } })
  ipcMain.on('companion:listen-request', event => { if (trusted(event)) listen() })
  ipcMain.handle('companion:heard', async (event, input) => {
    if (!trusted(event) || typeof input !== 'object' || !input) return { ignored: true }
    const audio = typeof input.audio === 'string' && input.audio.length < 8_000_000 ? input.audio : undefined
    const text = typeof input.text === 'string' ? input.text.trim().slice(0, 2000) : ''
    // Typed in the bubble's chat box: whatever was on screen becomes a conversation.
    if (text && !talking) { clearTimeout(expiry); current = { kind: 'assistant', key: `assistant:${Date.now()}` }; talking = true }
    return respond({ audio, text: text || undefined, wake: input.wake === true })
  })
  // Clicking into the chat box: take the keyboard, and stay while someone types.
  ipcMain.on('companion:focus', event => { if (trusted(event)) { clearTimeout(expiry); overlay.focus() } })
  ipcMain.on('companion:rec-chunk', (event, chunk) => {
    if (trusted(event) && recording && chunk?.byteLength) recording.stream.write(Buffer.from(chunk))
  })
  ipcMain.on('companion:rec-done', (event, ok) => { if (trusted(event)) recording?.finish(ok !== false) })
  ipcMain.on('companion:hover', (event, interactive) => { if (trusted(event)) overlay.setIgnoreMouseEvents(!interactive, { forward: true }) })
  ipcMain.on('companion:action', (event, action) => { if (trusted(event)) void act(action) })
  // The robot's voice: the natural voice the notetaker uses in meetings, made
  // by the app (Azure Speech). null if none is set up; it then uses Windows'.
  ipcMain.handle('companion:voice', async (event, text) => {
    if (!trusted(event) || typeof text !== 'string' || !text.trim()) return null
    try {
      // Node's own fetch, not the window session's: the app turns away POSTs
      // that look like they came from another site, which the session's do.
      // The sign-in cookie is passed on by hand when sign-in is set up.
      const cookies = await session.defaultSession.cookies.get({ url: home })
      const response = await fetch(`${home}api/app/say`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(cookies.length ? { Cookie: cookies.map(c => `${c.name}=${c.value}`).join('; ') } : {}) },
        body: JSON.stringify({ text: text.slice(0, 300) }), signal: AbortSignal.timeout(15000),
      })
      if (response.status !== 200) console.warn(`[companion] voice: the app answered ${response.status}`)
      if (response.status !== 200) return null
      return new Uint8Array(await response.arrayBuffer())
    } catch (error) {
      console.warn('[companion] voice:', error.message)
      return null
    }
  })
  ipcMain.handle('companion:remind', async (event, input) => {
    if (event.senderFrame !== event.sender.mainFrame || !event.senderFrame.url.startsWith(home)) throw new Error('Not available here.')
    const at = Date.parse(input?.at)
    if (!/^[\w-]{1,64}$/.test(input?.id || '') || !Number.isFinite(at) || at <= Date.now()) throw new Error('Choose a future reminder time.')
    const record = await request(`api/app/meetings/${input.id}`)
    state.notes ||= []
    if (state.notes.length >= 200) throw new Error('You already have 200 pending reminders.')
    state.notes.push({ key: `note:${randomUUID()}`, id: record.id, at, text: String(input.text || '').trim().slice(0, 240) })
    save()
    return { paused: paused() }
  })
  const avatarRenderer = path.join(app.isPackaged ? process.resourcesPath : path.join(here, '..'), 'bot', 'src', 'avatar', 'renderer.js')
  overlay.loadFile(path.join(here, 'assets', 'companion.html'), { query: { renderer: pathToFileURL(avatarRenderer).href } })
  screen.on('display-metrics-changed', position)
  screen.on('display-removed', position)
  const timer = setInterval(tick, 15_000)
  if (!globalShortcut.register(HOTKEY, () => (talking ? overlay.webContents.send('companion:hotkey') : listen()))) {
    console.warn(`[companion] ${HOTKEY} is taken by another app; use the tray menu to talk to Buddy`)
  }
  return {
    /** Whether to ask about a call: not when alerts are off or paused. */
    askingAboutCalls: () => alerting() && alerts.calls !== false,
    talk: () => listen(),
    recording: () => Boolean(recording),
    stopRecording: () => void stopRecording(),
    characterMenu: () => ({
      label: 'Choose character', icon: menuIcon('character'),
      submenu: [['robot', 'Robot'], ['eve', 'EVE'], ['walle', 'WALL-E'], ['spongebob', 'SpongeBob'], ['alexa', 'Alexa-inspired']].map(([value, label]) => ({
        label, type: 'radio', checked: (state.avatarStyle || 'robot') === value,
        click: () => { state.avatarStyle = value; hide(); save(); show(greeting, true) },
      })),
    }),
    menu: () => ({ label: 'Robot companion', icon: menuIcon('companion'), submenu: [
      { label: 'Talk to Buddy', icon: menuIcon('talk'), accelerator: HOTKEY, click: () => listen() },
      { label: 'Listen for “Hey Buddy”', type: 'checkbox', checked: state.handsFree === true, click: item => { state.handsFree = item.checked; save(); tellHandsFree() } },
      ...(recording ? [{ label: 'Stop screen recording', icon: menuIcon('stop'), click: () => void stopRecording() }] : []),
      { type: 'separator' },
      { label: 'Enable reminders', type: 'checkbox', checked: state.enabled !== false, click: item => { state.enabled = item.checked; if (!item.checked) hide(); save(); tick() } },
      { label: 'Meet your robot', icon: menuIcon('meet'), enabled: !paused(), click: () => { hide(); show(greeting) } },
      { label: state.pauseUntil > Date.now() ? 'Resume reminders' : 'Pause for one hour', icon: menuIcon('pause'), click: () => { state.pauseUntil = state.pauseUntil > Date.now() ? 0 : Date.now() + 3_600_000; hide(); save(); tick() } },
      { label: 'Hide for now', icon: menuIcon('hide'), click: () => act('snooze') },
      alertsMenu(),
      wellbeingMenu(),
      { label: 'Position', icon: menuIcon('position'), submenu: ['left', 'right'].map(corner => ({ label: `Bottom ${corner}`, type: 'radio', checked: state.corner === corner, click: () => { state.corner = corner; hide(); save() } })) },
      { label: 'Screen', icon: menuIcon('screen'), submenu: [
        { label: 'The one I’m working on', type: 'radio', checked: !screen.getAllDisplays().some(d => d.id === state.display), click: () => { delete state.display; position(); save() } },
        { type: 'separator' },
        ...screen.getAllDisplays().map((d, i) => ({
          label: `${d.label || `Screen ${i + 1}`} (${d.size.width}×${d.size.height}${d.id === screen.getPrimaryDisplay().id ? ', main' : ''})`,
          type: 'radio', checked: d.id === state.display, click: () => { state.display = d.id; position(); save() },
        })),
      ] },
    ] }),
    summon: () => void summon(),
    stop: () => { closed = true; clearInterval(timer); globalShortcut.unregister(HOTKEY); recording?.stream.end(); hide(); overlay.destroy() },
  }
}
