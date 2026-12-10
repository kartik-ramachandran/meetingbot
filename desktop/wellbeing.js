// Wellbeing reminders for the robot companion: drink some water, stand up and
// stretch, rest your eyes, check your posture. Pure, like reminders.js, so the
// timing can be tested without a screen.
//
// Timers count time at the computer, not time of day. Being away for five
// minutes or more (the screen idle or locked) counts as a break: the movement,
// eye and posture timers start again when you are back. Water keeps counting.
// Nothing is shown during a meeting the notetaker is in, nor within ten
// minutes of the last wellbeing reminder, so they never pile up.

export const KINDS = {
  water: {
    label: 'Drink water', every: 45,
    lines: [
      ['Time for some water', 'A few sips now keeps the afternoon slump away.'],
      ['Water break', 'Your brain is mostly water. Top it up.'],
      ['Stay hydrated', 'Grab a glass of water before the next thing.'],
    ],
  },
  move: {
    label: 'Stand up and stretch', every: 50,
    lines: [
      ['Time to stand up', 'You’ve been sitting a while. Stand, roll your shoulders and stretch for a minute.'],
      ['Stretch break', 'Reach up high, then touch your toes. Your back will thank you.'],
      ['Take a short walk', 'Two minutes on your feet: refill your water, or just walk around the room.'],
    ],
  },
  eyes: {
    label: 'Rest your eyes', every: 30,
    lines: [
      ['Rest your eyes', 'Look at something about 6 metres away for 20 seconds.'],
      ['Eye break', 'Look away from the screen and blink slowly a few times.'],
    ],
  },
  posture: {
    label: 'Check your posture', every: 60,
    lines: [
      ['Posture check', 'Feet flat, shoulders down and back, screen at eye level.'],
      ['Sit tall', 'Unclench your jaw, drop your shoulders, and sit back in your chair.'],
    ],
  },
}

export const INTERVALS = [20, 30, 45, 60, 90]
export const BREAK_SECONDS = 300
const GAP_MS = 10 * 60_000

/** The wellbeing settings and timers, created with their defaults. */
export function wellbeingState(state, now = Date.now()) {
  const w = state.wellbeing ||= { enabled: true, speak: true }
  w.kinds ||= {}
  for (const [kind, k] of Object.entries(KINDS)) w.kinds[kind] ||= { on: true, every: k.every }
  w.last ||= {}
  w.snoozed ||= {}
  for (const kind of Object.keys(KINDS)) w.last[kind] ??= now
  return w
}

/**
 * Called on every check with how long the computer has been idle. Coming back
 * from a break of five minutes or more restarts the movement timers.
 */
export function noteActivity(state, idleSeconds, now = Date.now()) {
  const w = wellbeingState(state, now)
  if (idleSeconds >= BREAK_SECONDS) { w.away = true; return }
  if (w.away) {
    w.away = false
    for (const kind of ['move', 'eyes', 'posture']) w.last[kind] = now
  }
}

/** The wellbeing reminder that is due now, or null. */
export function wellbeingCandidate(state, { now = Date.now(), inMeeting = false, idleSeconds = 0 } = {}) {
  const w = wellbeingState(state, now)
  if (!w.enabled || inMeeting || idleSeconds >= BREAK_SECONDS || now - (w.shownAt || 0) < GAP_MS) return null
  let due = null
  for (const [kind, k] of Object.entries(KINDS)) {
    const setting = w.kinds[kind]
    if (!setting?.on || w.snoozed[kind] > now) continue
    const overdue = now - w.last[kind] - setting.every * 60_000
    if (overdue >= 0 && (!due || overdue > due.overdue)) due = { kind, overdue }
  }
  if (!due) return null
  const lines = KINDS[due.kind].lines
  const [title, text] = lines[Math.floor(now / 60_000) % lines.length]
  return { key: `wellbeing:${due.kind}:${now}`, kind: 'wellbeing', care: due.kind, title, text, speak: w.speak !== false }
}

/** Shown: no other wellbeing reminder for ten minutes. */
export function wellbeingShown(state, now = Date.now()) {
  wellbeingState(state, now).shownAt = now
}

/** Done (start this timer again), or snoozed: true for ten minutes, or how many minutes. */
export function finishWellbeing(state, reminder, snooze, now = Date.now()) {
  const w = wellbeingState(state, now)
  if (snooze) w.snoozed[reminder.care] = now + (typeof snooze === 'number' ? snooze : 10) * 60_000
  else { w.last[reminder.care] = now; delete w.snoozed[reminder.care] }
}
