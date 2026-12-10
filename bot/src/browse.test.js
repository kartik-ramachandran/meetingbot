import test from 'node:test'
import assert from 'node:assert/strict'
import { wholeLink, outlookItems, atHome } from './browse.js'

test('a meeting link is used only when all of it is there', () => {
  const link = 'https://teams.microsoft.com/meet/12345678901234?p=AbC123'
  assert.equal(wholeLink(`Join: ${link}\nMeeting ID: 123`), link)
  assert.equal(wholeLink(`Join: ${link}`), null, 'it runs to the end, so it may be cut short')
  assert.equal(wholeLink('<a href="https://us02web.zoom.us/j/99?pwd=a&amp;b=c">'), 'https://us02web.zoom.us/j/99?pwd=a&b=c')
  for (const none of ['', null, 'https://evil.example/teams.microsoft.com/meet/1 ', 'http://teams.microsoft.com/meet/1 ']) assert.equal(wholeLink(none), null)
})

test('events are found wherever they are in what Outlook sends', () => {
  const ev = { Subject: 'Review', Start: '2026-12-14T10:00:00+00:00', End: '2026-12-14T11:00:00+00:00', ItemId: { Id: 'AA/B+C=' }, IsMeeting: true, IsOrganizer: false, Organizer: { Mailbox: { Name: 'Sam Lee' } }, FreeBusyType: 'Busy', ResponseType: 'Accept', CalendarItemType: 'Single', Preview: 'Join https://teams.microsoft.com/meet/1?p=x now' }
  const [one, two] = outlookItems({ Body: { ResponseMessages: [{ Items: [ev, { ...ev, CalendarItemType: 'Occurrence', SeriesMasterItemId: { Id: 'MASTER' }, Preview: 'hi', OnlineMeetingJoinUrl: 'https://teams.microsoft.com/l/meetup-join/19%3a/0?context=%7b%7d' }] }] }, Other: [{ Subject: 'not an event' }, null] })
  assert.deepEqual([one.id, one.link, one.organiser, one.recurring], ['AA-B_C=', 'https://teams.microsoft.com/meet/1?p=x', 'Sam Lee', false])
  assert.deepEqual([two.id, two.link, two.recurring], ['MASTER', 'https://teams.microsoft.com/l/meetup-join/19%3a/0?context=%7b%7d', true])
})

test('somewhere to sign in is not home', () => {
  const home = ['outlook.office.com']
  assert.ok(atHome('https://outlook.office.com/calendar/view/week', home))
  for (const not of ['https://login.microsoftonline.com/x', 'https://outlook.office.com.evil.example/', 'https://outlook.office.com/login', 'nonsense']) assert.ok(!atHome(not, home), not)
})
