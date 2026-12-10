// Pure reminder selection, shared by the desktop controller and its tests.
export function candidates(meetings, state, now = Date.now()) {
  const result = []
  for (const m of meetings) {
    const at = Date.parse(m.joinAt)
    if (['scheduled', 'starting', 'joining', 'recording'].includes(m.status) && at > now - 60_000 && at <= now + 300_000) {
      result.push({ key: `meeting:${m.id}:${m.joinAt}`, id: m.id, kind: 'meeting', at,
        title: at > now ? `Meeting in ${Math.max(1, Math.ceil((at - now) / 60_000))} min` : 'Your meeting is starting',
        text: `${m.platform || 'Your'} meeting · Ready when you are.` })
    }
    if (m.status === 'done' && m.summaryProvider && !m.summaryError && Date.parse(m.endedAt) > now - 86_400_000) {
      result.push({ key: `notes:${m.id}`, id: m.id, kind: 'notes', title: 'Your notes are ready',
        text: 'A little recap, so nothing gets forgotten. Take a look when you have a moment.' })
    }
  }
  for (const r of state.notes || []) {
    if (r.at <= now && meetings.some(m => m.id === r.id)) result.push({ ...r, kind: 'note', title: 'A little reminder', text: r.text || 'Take another look at your meeting notes.' })
  }
  // Said out loud: "Buddy, remind me in 20 minutes to call Alex".
  for (const r of state.personal || []) {
    if (r.at <= now) result.push({ ...r, kind: 'personal', title: 'You asked me to remind you', text: r.text || 'This is your reminder.' })
  }
  return result.filter(r => !state.delivered?.[r.key] && !(state.snoozed?.[r.key] > now))
    .sort((a, b) => (a.kind === 'meeting' ? 0 : 1) - (b.kind === 'meeting' ? 0 : 1))
}

export function finishReminder(state, reminder, snooze, now = Date.now()) {
  state.delivered ||= {}
  state.snoozed ||= {}
  // `snooze`: true for the usual five minutes, or how many minutes.
  if (snooze) state.snoozed[reminder.key] = now + (typeof snooze === 'number' ? snooze : 5) * 60_000
  else {
    state.delivered[reminder.key] = now
    delete state.snoozed[reminder.key]
    state.notes = (state.notes || []).filter(r => r.key !== reminder.key)
    state.personal = (state.personal || []).filter(r => r.key !== reminder.key)
  }
  // Automatic candidates expire within a day. Keep a week of acknowledgements.
  for (const [key, at] of Object.entries(state.delivered)) if (at < now - 7 * 86_400_000) delete state.delivered[key]
}
