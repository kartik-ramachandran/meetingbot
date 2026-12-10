// Reading a web page in Buddy's own browser, in the background.
//
// Run as a process of its own by server/browser.js, which tells it what to
// read through the BROWSE variable and gets the answer over IPC:
//
//   BROWSE  {"profile","channel","pages":[url],"home":["calendar.google.com"]}
//   →       { pages: [{ url, text }] } | { signedOut: true } | { error }
//
// It opens the pages and reads their words. It never clicks, types, sends or
// downloads anything: there is no code here that could.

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

export async function read({ profile, channel, exe, pages, home }) {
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
    const out = []
    for (const url of pages) {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
      await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {})
      // Calendars draw themselves after loading: read until it stops changing.
      let words = ''
      for (let i = 0; i < 8; i++) {
        await page.waitForTimeout(1000)
        if (!atHome(page.url(), home)) { if (i < 4) continue; return { signedOut: true } }
        const now = await page.evaluate(pageWords).catch(() => '')
        if (now && now === words) break
        words = now
      }
      out.push({ url: page.url(), text: words })
    }
    return { pages: out }
  } finally { await context.close().catch(() => {}) }
}

if (process.env.BROWSE) {
  read(JSON.parse(process.env.BROWSE))
    .catch(e => ({ error: /existing browser session|already in use|ProcessSingleton|has been closed/i.test(e.message) ? 'in-use' : e.message.split('\n')[0].slice(0, 200) }))
    .then(answer => process.send?.(answer, () => process.exit(0)))
}
