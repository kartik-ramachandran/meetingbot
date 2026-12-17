// A newer Buddy on GitHub: say so, and offer it.
//
// Twice a day, Buddy asks GitHub for the latest release of its own repository.
// When it is newer than this copy, the tray says so (once per version) and its
// menu gets an item that opens the download. Nothing is downloaded or run by
// itself: installing stays the person's choice. Nothing about them is sent:
// it is the same request anyone opening the releases page makes.

const REPO = 'kartik-ramachandran/meetingbot'
const EVERY_MS = 12 * 3600_000

/** Version numbers as [major, minor, patch]; "v0.8.0" and "0.8.0" alike. */
export function versionOf(text) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(text || '').trim())
  return m ? m.slice(1).map(Number) : null
}

/** Whether `latest` is a newer version than `mine`. */
export function newer(latest, mine) {
  const a = versionOf(latest), b = versionOf(mine)
  if (!a || !b) return false
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i]
  return false
}

/**
 * Keep looking. onFound({ version, url }) when there is a newer one; it is
 * called again on later looks, so the tray can keep showing it.
 */
export function watchForUpdates({ current, onFound, fetchImpl = fetch, every = EVERY_MS }) {
  const look = async () => {
    try {
      const res = await fetchImpl(`https://api.github.com/repos/${REPO}/releases/latest`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Buddy-desktop' },
        signal: AbortSignal.timeout(15_000),
      })
      if (!res.ok) return
      const release = await res.json()
      if (release.draft || release.prerelease || !newer(release.tag_name, current)) return
      onFound({ version: String(release.tag_name).replace(/^v/, ''), url: release.html_url })
    } catch { /* offline, or GitHub busy: next time */ }
  }
  const first = setTimeout(look, 60_000)
  const timer = setInterval(look, every)
  first.unref?.(); timer.unref?.()
  return { look, stop: () => { clearTimeout(first); clearInterval(timer) } }
}
