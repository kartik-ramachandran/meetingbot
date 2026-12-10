import test from 'node:test'
import assert from 'node:assert/strict'
import { parseCalendar, calendarAddress, meetingLink, eventsFromAnswer, readClaude, cliArgs } from './calendar.js'

const from = new Date('2026-12-07T00:00:00Z'), to = new Date('2026-12-14T00:00:00Z')
const cal = (...events) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'X-WR-CALNAME:me@example.com',
  'BEGIN:VTIMEZONE', 'TZID:NZ', 'BEGIN:STANDARD', 'DTSTART:19700405T030000', 'RRULE:FREQ=YEARLY;BYMONTH=4;BYDAY=1SU', 'TZOFFSETFROM:+1300', 'TZOFFSETTO:+1200', 'END:STANDARD',
  'BEGIN:DAYLIGHT', 'DTSTART:19700927T020000', 'RRULE:FREQ=YEARLY;BYMONTH=9;BYDAY=-1SU', 'TZOFFSETFROM:+1200', 'TZOFFSETTO:+1300', 'END:DAYLIGHT', 'END:VTIMEZONE',
  ...events.flatMap(e => ['BEGIN:VEVENT', ...e, 'END:VEVENT']), 'END:VCALENDAR'].join('\r\n')
const read = (...events) => parseCalendar(cal(...events), from, to).events
const starts = list => list.map(e => e.start)

test('an event, its people, its time zone and its video link', () => {
  const [e] = read(['UID:1', 'SUMMARY:Review', 'DTSTART;TZID=NZ:20261208T100000', 'DTEND;TZID=NZ:20261208T110000', 'ORGANIZER;CN=Sam Lee:mailto:sam@example.com',
    'ATTENDEE;CN=Me;PARTSTAT=NEEDS-ACTION:mailto:ME@example.com', 'ATTENDEE;CN=Priya:mailto:priya@example.com', 'ATTENDEE;CUTYPE=ROOM;CN=Room 4:mailto:room@example.com',
    'DESCRIPTION:Join https://teams.microsoft.com/l/meetup-join/19%3ax/0?context=y now'])
  assert.equal(e.start, '2026-12-07T21:00:00.000Z', '10am in New Zealand’s summer')
  assert.equal(e.mine, false); assert.equal(e.reply, 'waiting'); assert.deepEqual(e.names, ['Sam Lee', 'Priya']); assert.equal(e.people, 2)
  assert.equal(e.link, 'https://teams.microsoft.com/l/meetup-join/19%3ax/0?context=y')
})

test('repeats are worked out, with one moved and two cancelled', () => {
  const list = read(['UID:2', 'SUMMARY:Stand-up', 'DTSTART:20260101T090000Z', 'DTEND:20260101T091500Z', 'RRULE:FREQ=DAILY', 'EXDATE:20261209T090000Z'],
    ['UID:2', 'SUMMARY:Stand-up (late)', 'RECURRENCE-ID:20261210T090000Z', 'DTSTART:20261210T150000Z', 'DTEND:20261210T151500Z'],
    ['UID:2', 'SUMMARY:Stand-up', 'STATUS:CANCELLED', 'RECURRENCE-ID:20261211T090000Z', 'DTSTART:20261211T090000Z', 'DTEND:20261211T091500Z'])
  assert.deepEqual(starts(list), ['2026-12-07T09:00:00.000Z', '2026-12-08T09:00:00.000Z', '2026-12-10T15:00:00.000Z', '2026-12-12T09:00:00.000Z', '2026-12-13T09:00:00.000Z'])
  assert.equal(list[2].title, 'Stand-up (late)'); assert.ok(list.every(e => e.recurring))
})

test('all-day, free, cancelled and out-of-range events', () => {
  const list = read(['UID:3', 'SUMMARY:Holiday', 'DTSTART;VALUE=DATE:20261209', 'DTEND;VALUE=DATE:20261210'],
    ['UID:4', 'SUMMARY:FYI', 'TRANSP:TRANSPARENT', 'DTSTART:20261209T010000Z', 'DTEND:20261209T020000Z'],
    ['UID:5', 'SUMMARY:Off', 'STATUS:CANCELLED', 'DTSTART:20261209T010000Z', 'DTEND:20261209T020000Z'],
    ['UID:6', 'SUMMARY:Last year', 'DTSTART:20251209T010000Z', 'DTEND:20251209T020000Z'])
  assert.deepEqual(list.map(e => [e.title, e.allDay, e.busy]), [['Holiday', true, true], ['FYI', false, false]])
})

test('something that is not a calendar says so, and one bad event does not lose the rest', () => {
  for (const bad of ['', '<html>Sign in</html>', 'BEGIN:VEVENT\r\nEND:VEVENT']) assert.throws(() => parseCalendar(bad, from, to), /isn’t a calendar/)
  assert.equal(read(['UID:7', 'SUMMARY:No dates'], ['UID:8', 'SUMMARY:Fine', 'DTSTART:20261209T010000Z', 'DTEND:20261209T020000Z']).length, 1)
})

test('only public, secure calendar links are fetched', () => {
  assert.equal(calendarAddress('webcal://p01-caldav.icloud.com/x.ics').protocol, 'https:')
  for (const bad of ['', 'http://example.com/a.ics', 'https://localhost/a.ics', 'https://192.168.1.1/a.ics', 'https://169.254.169.254/latest', 'file:///c:/secrets.txt']) assert.throws(() => calendarAddress(bad), /calendar link/, bad)
  assert.throws(() => calendarAddress('https://calendar.google.com/calendar/u/0/r'), /Secret address/)
})

test('meeting links are found, and nothing that only looks like one', () => {
  assert.equal(meetingLink(null, 'x https://meet.google.com/abc-defg-hij y'), 'https://meet.google.com/abc-defg-hij')
  assert.equal(meetingLink('https://us02web.zoom.us/j/123?pwd=a&amp;b'), 'https://us02web.zoom.us/j/123?pwd=a&b')
  for (const no of ['https://evil.example/teams.microsoft.com/meet/1', 'https://zoom.us.evil.example/j/1', 'http://meet.google.com/abc-defg-hij']) assert.equal(meetingLink(no), null, no)
})

test('the CLI may only read the calendar', () => {
  const args = cliArgs()
  assert.equal(args[args.indexOf('--tools') + 1], '', 'no tools of its own')
  assert.equal(args[args.indexOf('--permission-prompts') + 1], 'none')
  const may = args[args.indexOf('--allowedTools') + 1].split(',')
  assert.ok(may.every(t => /^mcp__claude_ai_Google_Calendar__(list|get)_/.test(t)))
  assert.match(args[args.indexOf('--disallowedTools') + 1], /create_event.*update_event.*delete_event/)
})

test('the CLI’s answer is checked before it is believed', async () => {
  const answer = JSON.stringify({ events: [{ id: 'a', title: 'Good', start: '2026-12-08T10:00:00+13:00', end: '2026-12-08T11:00:00+13:00', others: ['Priya', { name: 'Sam' }], mine: true, reply: 'accepted', url: 'javascript:alert(1)', link: 'https://evil.example' },
    { title: 'Backwards', start: '2026-12-08T11:00:00Z', end: '2026-12-08T10:00:00Z' }, { title: 'No time' }, null, { title: 'Day off', start: '2026-12-09', end: '2026-12-09' }] })
  const list = eventsFromAnswer('Here you are:\n```json\n' + answer + '\n```', from, to)
  assert.deepEqual(list.map(e => e.title), ['Good', 'Day off'])
  assert.equal(list[0].url, null); assert.equal(list[0].link, null); assert.deepEqual(list[0].names, ['Priya', 'Sam']); assert.equal(list[1].allDay, true)
  assert.throws(() => eventsFromAnswer('I could not find any tools', from, to), /wasn’t a list/)
  assert.equal((await readClaude(from, to, { run: async () => answer })).events.length, 2)
})
