// The meeting's chat: reading what people write there as the meeting goes,
// and posting the notes in it just before the bot leaves.
//
// Done the way a person would: open the chat, type, send. Each client words
// its buttons differently and changes them without notice, so each step tries
// a short list of the usual ones, like the join flows do. When nothing
// matches, it says so in the log and the bot leaves as it would have anyway.

const STEPS = {
  microsoft: {
    open: ['[data-tid="chat-button"]', '#chat-button', 'button[aria-label="Chat"]', 'button[aria-label^="Chat" i]', 'button[title^="Chat" i]'],
    box: ['[data-tid="ckeditor"] [contenteditable="true"]', '[data-tid="ckeditor"]', 'div[contenteditable="true"][role="textbox"]',
      '[contenteditable="true"][aria-label*="message" i]', '[contenteditable="true"][placeholder*="message" i]'],
  },
  google: {
    open: ['button[aria-label^="Chat with everyone" i]', 'button[aria-label*="chat" i]'],
    box: ['textarea[aria-label*="Send a message" i]', 'textarea[placeholder*="message" i]', 'textarea'],
  },
  zoom: {
    open: ['button[aria-label*="open the chat" i]', 'button[aria-label*="chat" i]', '.footer-button__chat-icon'],
    box: ['textarea[aria-label*="chat" i]', '.chat-box__chat-textarea', '[contenteditable="true"]', 'textarea'],
  },
}

/** Whether a chat message tells the bot to go ("Buddy, leave", "Buddy, you can leave the meeting"). */
export function toldToLeave(text, botName) {
  const name = botName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (!new RegExp(`\\b(${name}|notetaker)\\b`, 'i').test(text) || /\b(don['’]?t|do not|not|never)\b/i.test(text)) return false
  // A notetaker, this one or somebody else's, saying what to say: "If not, say “Buddy, please leave the meeting”".
  if (new RegExp(`\\b(say|saying|type)\\b[^.?!]{0,12}\\b(${name}|notetaker)\\b`, 'i').test(text)) return false
  return /\b(leave|exit)( (the|this|our) (meeting|call)\b|( now| please)*[.!\s]*$)|\bstop recording\b/i.test(text)
}

/** The first of these that is on screen, in any frame, or null. */
async function first(page, selectors, timeout) {
  const until = Date.now() + timeout
  while (Date.now() < until) {
    for (const frame of page.frames()) {
      for (const sel of selectors) {
        const el = frame.locator(sel).first()
        if (await el.isVisible().catch(() => false)) return el
      }
    }
    await page.waitForTimeout(300)
  }
  return null
}

// One thing at a time: two at once both find the chat closed, and the second
// click closes what the first one opened.
let line = Promise.resolve()
const inTurn = work => { const next = line.then(work); line = next.catch(() => {}); return next }

/** Open the meeting's chat if it is closed; the box to type in, or null. */
export const openChat = (page, platform) => inTurn(() => open(page, platform))

async function open(page, platform) {
  const steps = STEPS[platform]
  if (!steps) return null
  let box = await first(page, steps.box, 500)
  if (box) return box
  // Closed: open it. Clicking an open one would close it again.
  const button = await first(page, steps.open, 3000)
  if (!button) { console.log('[chat] could not find the chat button'); return null }
  await button.click({ timeout: 5000 }).catch(() => {})
  box = await first(page, steps.box, 8000)
  if (!box) console.log('[chat] the chat opened, but there was nowhere to type')
  return box
}

/** Post text in the meeting's chat. True if it went. */
export const postToChat = (page, platform, text, what = 'the notes') => inTurn(() => post(page, platform, text, what))

async function post(page, platform, text, what) {
  if (!text) return false
  const box = await open(page, platform)
  if (!box) return false
  await box.click()
  // Line by line, with Shift+Enter between, so the message keeps its shape
  // and Enter only sends it at the end.
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]) await page.keyboard.insertText(lines[i])
    if (i < lines.length - 1) await page.keyboard.press('Shift+Enter')
  }
  await page.keyboard.press('Enter')
  await page.waitForTimeout(1500)
  console.log(`[chat] posted ${what} (${text.length} characters)`)
  return true
}

/**
 * Runs in the page: the messages in the open chat, as { from, time, text }.
 * Only looks inside the chat (the list next to the box you type in), so
 * other lists on the page (people, reactions) are never read as messages.
 */
export function extractMessages() {
  const clean = s => String(s || '').replace(/\s+/g, ' ').trim()
  const box = document.querySelector('[data-tid="ckeditor"], div[contenteditable="true"][role="textbox"], textarea[aria-label*="message" i], textarea[aria-label*="chat" i]')
  if (!box) return null
  const ITEMS = '[data-tid="chat-pane-message"], [data-tid="chat-pane-item"], [data-tid*="message-item" i], [data-message-id], [role="listitem"], [role="article"]'
  let pane = box.parentElement
  for (let i = 0; pane && i < 12 && !pane.querySelector(ITEMS); i++) pane = pane.parentElement
  if (!pane) return []
  const out = []
  for (const item of pane.querySelectorAll(ITEMS)) {
    // The innermost items only: a list item that holds others is a group.
    if (item.querySelector(ITEMS) || !item.getClientRects().length) continue
    const authorEl = item.querySelector('[data-tid="message-author-name"], [data-tid*="author" i], [data-sender-name], [class*="author" i], [class*="sender" i]')
    const from = clean(authorEl?.textContent || item.getAttribute('data-sender-name'))
    const timeEl = item.querySelector('time')
    const bodyEl = item.querySelector('[data-tid="message-body"], [data-tid*="message-content" i], [id^="content-"], [data-message-text], [class*="message-body" i], [class*="messageBody" i]')
    let text = clean(bodyEl?.innerText)
    if (!text) text = clean(String(item.innerText || '').replace(from, '').replace(timeEl?.innerText || '', ''))
    if (!text || text.length > 4000) continue
    out.push({ from: from || null, time: timeEl?.getAttribute('datetime') || clean(timeEl?.textContent) || null, text })
  }
  return out
}

/**
 * Reads the meeting's chat every few seconds and hands on what is new. The
 * chat is opened once, after the bot is let in, and left open.
 *
 * A meeting that repeats keeps its chat, so some of what is there to begin
 * with may be from last week: those are marked `old`, to go in the notes but
 * not to be acted on.
 */
export class ChatReader {
  constructor(page, platform, onMessages, { botName = '', since = Date.now(), every = 3000 } = {}) {
    Object.assign(this, { page, platform, onMessages, botName, since, every })
    this.looked = false
    this.seen = new Set()
    this.own = []             // what the bot itself posted, never read back as the meeting's
    this.timer = null
    this.opened = false
    this.triedAt = 0
  }

  start() {
    const tick = () => this.read().catch(e => console.error('[chat] could not read the chat:', e.message))
      .finally(() => { if (this.timer !== null) this.timer = setTimeout(tick, this.every) })
    this.timer = setTimeout(tick, 2000)
  }

  async read() {
    if (!this.opened && Date.now() - this.triedAt > 10_000) {
      this.triedAt = Date.now()
      this.opened = Boolean(await openChat(this.page, this.platform))
      if (this.opened) console.log('[chat] reading the meeting chat')
    }
    if (!this.opened) return
    let found = null
    for (const frame of this.page.frames().slice(0, 10)) {
      const list = await frame.evaluate(extractMessages).catch(() => null)
      if (list) { found = list; break }
    }
    if (!found) return
    const fresh = []
    const mine = m => (this.botName && m.from === this.botName) || this.own.some(t => m.text.startsWith(t.slice(0, 60)))
    // The first look: new is what came after the bot said its piece, or is timed since it arrived.
    const firstLook = !this.looked, spoke = found.findIndex(mine)
    this.looked = true
    const isOld = (m, i) => { const at = Date.parse(m.time || ''); return Number.isFinite(at) ? at < this.since - 60_000 : firstLook && !(spoke >= 0 && i > spoke) }
    for (const [i, m] of found.entries()) {
      const key = `${m.from}|${m.time}|${m.text}`
      if (this.seen.has(key)) continue
      this.seen.add(key)
      // The bot's own post of the notes is not part of the meeting's chat, and
      // neither are the client's own notices.
      if (/^Meeting notes from /.test(m.text)) continue
      if (mine(m)) continue
      if (!m.from && /\b(was invited to the meeting|recording has (started|stopped)|transcription has (started|stopped)|joined the meeting|left the meeting|meeting (started|ended)|has been added|was added|changed the meeting|is presenting)\b/i.test(m.text)) continue
      fresh.push(isOld(m, i) ? { ...m, old: true } : m)
    }
    if (fresh.length) {
      console.log(`[chat] ${fresh.length} new message${fresh.length === 1 ? '' : 's'} in the meeting chat`)
      await this.onMessages(fresh)
    }
  }

  /** Something the bot posted: not to be read back as part of the meeting's chat. */
  posted(text) {
    this.own.push(text)
  }

  stop() {
    clearTimeout(this.timer)
    this.timer = null
  }
}
