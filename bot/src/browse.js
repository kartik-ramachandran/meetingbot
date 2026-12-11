// Reading a web page in Buddy's own browser, in the background.
//
// Run as a process of its own by server/browser.js, which tells it what to
// read through the BROWSE variable and gets the answer over IPC:
//
//   BROWSE  {"profile","channel","pages":[url],"home":["calendar.google.com"]}
//           and, for Outlook, "outlook": true to bring back the events it was
//           sent as well, "months": how many more to look at, or "find":
//           "title" for the link of the one event whose page it is
//   →       { pages: [{ url, text }], items, ahead } | { link } | { signedOut: true } | { error }
//
// It opens the pages and reads their words. The one thing it ever presses is
// the calendar's own "next month" arrow, to see further ahead. It never types,
// sends or downloads anything: there is no code here that could.

import { chromium } from 'playwright-core'

/**
 * Runs in the page: its words, and what it tells screen readers, which is
 * where calendars put an event's full details ("10am to 11am, Review, …").
 */
export function pageWords() {
  const tidy = s => String(s || '').replace(/\s+/g, ' ').trim()
  const lines = new Set()
  for (const el of document.querySelectorAll('[data-eventid], [data-eventchip], [aria-label]')) {
    const label = tidy(el.getAttribute('aria-label'))
    const text = el.hasAttribute('data-eventid') || el.hasAttribute('data-eventchip') ? tidy(el.textContent) : ''
    for (const t of [label, text]) if (t.length > 12 && t.length < 600 && /\d/.test(t)) lines.add(t)
  }
  return `Title: ${tidy(document.title).slice(0, 120)}\nDetails of what is on the page:\n${[...lines].slice(0, 300).join('\n')}\n\nThe page as it reads:\n${String(document.body?.innerText || '').replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n')}`.slice(0, 40_000)
}

/** Whether this address is one of the site's own, rather than somewhere to sign in. */
export const atHome = (address, home) => {
  try { const u = new URL(address); return u.protocol.startsWith('http') && home.includes(u.hostname) && !/\/(about|signin|login)\b/i.test(u.pathname) } catch { return false }
}

const LINK = /https:\/\/(?:teams\.(?:microsoft|live)\.com\/(?:meet|l\/meetup-join)\/|(?:[\w-]+\.)?zoom\.us\/j\/|meet\.google\.com\/)[^\s<>"'\\]+/i

/** The whole meeting link in some text. Outlook cuts previews short: one that runs to the end may be missing its last part. */
export const wholeLink = text => {
  const m = LINK.exec(text || '')
  return m && m.index + m[0].length < text.length ? m[0].replace(/&amp;/g, '&').replace(/[.,;)\]]+$/, '') : null
}

/** The events in what Outlook's page was sent: every object that looks like one. */
export function outlookItems(data) {
  const out = []
  const walk = o => {
    if (Array.isArray(o)) { o.forEach(walk); return }
    if (!o || typeof o !== 'object') return
    if (typeof o.Subject === 'string' && typeof o.Start === 'string' && typeof o.End === 'string' && o.ItemId?.Id) {
      // One of a series has no page of its own, but the series has, and the same link.
      const id = o.SeriesMasterItemId?.Id || o.ItemId.Id
      out.push({ title: o.Subject, start: o.Start, end: o.End, allDay: o.IsAllDayEvent === true, cancelled: o.IsCancelled === true, meeting: o.IsMeeting === true, mine: o.IsOrganizer === true,
        organiser: o.Organizer?.Mailbox?.Name || '', shows: o.FreeBusyType || '', answer: o.ResponseType || '', recurring: Boolean(o.CalendarItemType) && o.CalendarItemType !== 'Single',
        where: o.Location?.DisplayName || o.Locations?.[0]?.DisplayName || '', id: id.replace(/\//g, '-').replace(/\+/g, '_'),
        link: wholeLink(o.OnlineMeetingJoinUrl ? `${o.OnlineMeetingJoinUrl} ` : '') || wholeLink(o.Preview) || wholeLink(o.Body?.Value) })
    }
    Object.values(o).forEach(walk)
  }
  walk(data)
  return out
}

// Outlook's arrow to the next month. Outlook forgets any other month it is
// given in an address, so this is the only way to see one.
const NEXT_MONTH = 'button[aria-label^="Go to next month" i]'

export async function read({ profile, channel, exe, pages, home, outlook, find, months = 0 }) {
  const context = await chromium.launchPersistentContext(profile, {
    ...(channel ? { channel } : { executablePath: exe }), headless: true, acceptDownloads: false, viewport: { width: 1600, height: 4000 }, timeout: 30_000,
    // As an ordinary window would introduce itself: sites turn "headless" away.
    ignoreDefaultArgs: ['--enable-automation'], args: ['--disable-blink-features=AutomationControlled', '--mute-audio',
      // Edge would sign itself in to Windows' own account (see server/browser.js).
      '--disable-sync', '--disable-features=msImplicitSignin,msEdgeSyncConsent,msEdgeFirstRunExperience'],
  })
  try {
    const page = context.pages()[0] || await context.newPage()
    page.on('dialog', d => d.dismiss().catch(() => {}))
    // What the page is sent, as it is sent it: nothing is asked for that it did not ask for itself.
    const items = new Map(), arriving = new Set()
    if (outlook || find) page.on('response', response => {
      let u
      try { u = new URL(response.url()) } catch { return }
      if (!home.includes(u.hostname) || !/\/(startupdata\.ashx|service\.svc)$/.test(u.pathname)) return
      const reading = response.json().then(data => { for (const i of outlookItems(data)) { const key = `${i.title}|${i.start}`; items.set(key, { ...items.get(key), ...i, link: i.link || items.get(key)?.link || null }) } }).catch(() => {}).finally(() => arriving.delete(reading))
      arriving.add(reading)
    })
    const same = s => String(s).replace(/\s+/g, ' ').trim().slice(0, 140)
    if (find) {
      await page.goto(pages[0], { waitUntil: 'domcontentloaded', timeout: 30_000 })
      for (let i = 0; i < 28; i++) {
        await page.waitForTimeout(500)
        // Outlook also fetches whatever is on next: only the one asked for will do.
        const found = [...items.values()].find(x => same(x.title) === same(find) && x.link)
        if (found) return { link: found.link }
        if (i > 10 && !atHome(page.url(), home)) return { signedOut: true }
      }
      return { link: null }
    }
    const out = []
    // Calendars draw themselves after loading: read until it stops changing. Null if it has gone off to sign in.
    const drawn = async () => {
      let words = ''
      for (let i = 0; i < 8; i++) {
        await page.waitForTimeout(1000)
        if (!atHome(page.url(), home)) { if (i < 4) continue; return null }
        const now = await page.evaluate(pageWords).catch(() => '')
        if (now && now === words) break
        words = now
      }
      return words
    }
    for (const url of pages) {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
      await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {})
      const words = await drawn()
      if (words === null) return { signedOut: true }
      out.push({ url: page.url(), text: words })
    }
    // From the month it is on, the ones after it.
    let ahead = 0
    for (; outlook && ahead < months; ahead++) {
      const arrow = page.locator(NEXT_MONTH).first(), says = () => arrow.getAttribute('aria-label', { timeout: 3000 }).catch(() => null)
      const was = await says()
      if (!was || !await arrow.click({ timeout: 3000 }).then(() => true, () => false)) break
      const words = await drawn()
      if (!words || await says() === was) break        // it did not turn the page
      out.push({ url: page.url(), text: words })
    }
    await Promise.race([Promise.all(arriving), new Promise(r => setTimeout(r, 4000))])
    return { pages: out, items: [...items.values()], ahead }
  } finally { await context.close().catch(() => {}) }
}

if (process.env.BROWSE) {
  read(JSON.parse(process.env.BROWSE))
    .catch(e => ({ error: /existing browser session|already in use|ProcessSingleton|has been closed/i.test(e.message) ? 'in-use' : e.message.split('\n')[0].slice(0, 200) }))
    .then(answer => process.send?.(answer, () => process.exit(0)))
}
