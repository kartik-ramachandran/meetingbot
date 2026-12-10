// Text for a meeting's chat: Buddy's notes, its recaps, and the work people
// ask it to do. As plain text for the bot to type into the chat box (a chat
// box does not render markdown typed into it), or as the little HTML a Teams
// message shows when it is posted through Microsoft Graph.

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/**
 * Markdown as plain text for a chat box: sections in capitals, bullets kept,
 * emphasis dropped, and cut at a line near `limit` with `more` after it.
 */
export function chatText(markdown, { limit = 8000, more = '(The full text is in Buddy.)' } = {}) {
  const lines = String(markdown).split(/\r?\n/).map(line => line
    // Sections in capitals; each topic as a line of its own.
    .replace(/^##?\s+(.*)$/, (_, h) => h.toUpperCase())
    .replace(/^#{3,6}\s+(.*)$/, '$1:')
    .replace(/^(\s*)[-*•]\s+/, (_, indent) => (indent.length >= 2 ? '   ◦ ' : '• '))
    .replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, '$1$2')
    .replace(/(^|\s)[*_]([^*_\s][^*_]*)[*_](?=\s|$|[.,;:!?])/g, '$1$2')
    .trimEnd())
  let text = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  if (text.length > limit) {
    const cut = text.lastIndexOf('\n', limit)
    text = `${text.slice(0, cut > 0 ? cut : limit).trimEnd()}\n…\n${more}`
  }
  return text
}

/** Markdown as the little HTML a Teams message shows. */
export function chatHtml(markdown) {
  const inline = s => esc(s).replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/(^|\s)\*([^*\s][^*]*)\*/g, '$1<i>$2</i>')
  const out = []
  let list = false
  for (const raw of String(markdown).split(/\r?\n/)) {
    const line = raw.trimEnd()
    const item = /^\s*[-*•]\s+(.*)$/.exec(line)
    if (!item && list) { out.push('</ul>'); list = false }
    if (!line.trim()) continue
    const heading = /^#{1,6}\s+(.*)$/.exec(line)
    if (heading) out.push(`<p><b>${inline(heading[1])}</b></p>`)
    else if (item) { if (!list) { out.push('<ul>'); list = true } out.push(`<li>${inline(item[1])}</li>`) }
    else out.push(`<p>${inline(line)}</p>`)
  }
  if (list) out.push('</ul>')
  return out.join('')
}

export { esc as escapeHtml }
