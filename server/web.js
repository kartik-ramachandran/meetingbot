// Looking things up on the web for Buddy, whichever AI answers (Claude,
// Ollama, Azure OpenAI): the app fetches, the model reads what was fetched.
//
//   news(topic)    Google News headlines (its public RSS feed; no key)
//   search(query)  web results (DuckDuckGo's plain HTML page; no key)
//   readPage(url)  a page's readable text, for a closer look at a result
//
// Only public http(s) addresses are fetched: never this computer, the local
// network or cloud metadata addresses, whatever a page or a model asks for.

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'

/** The country for news: NEWS_REGION (e.g. NZ), else guessed from the time zone. */
function region() {
  if (process.env.NEWS_REGION) return process.env.NEWS_REGION.toUpperCase()
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''
  if (/Auckland|Chatham/.test(tz)) return 'NZ'
  if (/^Australia\//.test(tz)) return 'AU'
  if (/London|Europe\/(Dublin)/.test(tz)) return 'GB'
  if (/Kolkata|Calcutta/.test(tz)) return 'IN'
  return 'US'
}

/** Public http(s) only: no localhost, private ranges, link-local or metadata addresses. */
export function publicUrl(raw) {
  let url
  try { url = new URL(raw) } catch { return null }
  if (!/^https?:$/.test(url.protocol)) return null
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return null
  if (/^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(host)) return null
  if (host === '::1' || /^f[cd]|^fe80/.test(host) || host === '::') return null
  return url
}

async function get(url, timeout = 8000) {
  const safe = publicUrl(url)
  if (!safe) throw new Error('that address is not on the public web')
  const res = await fetch(safe, { headers: { 'User-Agent': UA, 'Accept-Language': 'en' }, redirect: 'follow', signal: AbortSignal.timeout(timeout) })
  // A redirect to somewhere private is refused too.
  if (res.url && !publicUrl(res.url)) throw new Error('that address is not on the public web')
  if (!res.ok) throw new Error(`the site answered ${res.status}`)
  return res.text()
}

const decode = s => String(s || '')
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/\s+/g, ' ').trim()

/** Headlines: the top stories, or about a topic. [{ title, source, link, published }] */
export async function news(topic) {
  const r = region()
  const q = `hl=en-${r}&gl=${r}&ceid=${r}:en`
  const url = topic ? `https://news.google.com/rss/search?q=${encodeURIComponent(topic)}&${q}` : `https://news.google.com/rss?${q}`
  const xml = await get(url)
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 8).map(([, item]) => {
    const field = name => decode((new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`).exec(item) || [])[1])
    const source = field('source')
    let title = field('title')
    if (source && title.endsWith(` - ${source}`)) title = title.slice(0, -(source.length + 3))
    return { title, source, link: field('link'), published: field('pubDate') }
  })
}

/** Web results. [{ title, link, snippet }] */
export async function search(query) {
  const html = await get(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}&kl=${region().toLowerCase() === 'us' ? 'us-en' : `${region().toLowerCase()}-en`}`)
  const results = []
  const blocks = html.split(/<div class="result results_links/).slice(1)
  for (const block of blocks) {
    const a = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(block)
    if (!a) continue
    let link = a[1].replace(/&amp;/g, '&')
    const target = /[?&]uddg=([^&]+)/.exec(link)
    if (target) link = decodeURIComponent(target[1])
    if (link.startsWith('//')) link = `https:${link}`
    if (/duckduckgo\.com\/y\.js/.test(link)) continue          // adverts
    const snippet = decode((/class="result__snippet"[^>]*>([\s\S]*?)<\/a>/.exec(block) || [])[1])
    results.push({ title: decode(a[2]), link, snippet })
    if (results.length >= 6) break
  }
  return results
}

/** A page's readable text, at most `limit` characters. */
export async function readPage(url, limit = 5000) {
  const html = await get(url, 8000)
  const body = html
    .replace(/<(script|style|noscript|svg|nav|footer|header|form)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr|br)>/gi, '\n')
  const title = decode((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html) || [])[1])
  const text = body.split('\n').map(decode).filter(l => l.length > 40).join('\n')
  return { title, text: text.slice(0, limit) }
}
