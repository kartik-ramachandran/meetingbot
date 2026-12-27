// Copies the Phosphor icons the web page uses into public/icons.js.
//
// The page only loads files from this server (see the Content-Security-Policy
// in app.js), so icons are vendored rather than fetched from a CDN, and only
// the ones in use, so the page stays small. Re-run after changing the list:
//   npm run icons
//
// Phosphor Icons, MIT licence: https://phosphoricons.com

import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const assets = path.join(here, '..', 'node_modules', '@phosphor-icons', 'core', 'assets')

// name used in the page -> [weight, Phosphor file name]. Two-tone where a shape has an inside, bold where it is only lines: thin
// outlines look muddy at these sizes.
const ICONS = {
  brand: ['fill', 'notepad'],
  meetings: ['duotone', 'video-conference'],
  settings: ['duotone', 'gear-six'],
  help: ['duotone', 'question'],
  screen: ['duotone', 'presentation'],
  teams: ['fill', 'microsoft-teams-logo'],
  meet: ['fill', 'google-logo'],
  zoom: ['fill', 'video-camera'],
  send: ['fill', 'paper-plane-tilt'],
  link: ['bold', 'link-simple'],
  user: ['duotone', 'user-circle'],
  starting: ['duotone', 'hourglass-medium'],
  joining: ['duotone', 'door-open'],
  recording: ['fill', 'record'],
  summarising: ['duotone', 'sparkle'],
  sparkle: ['duotone', 'sparkle'],
  done: ['fill', 'check-circle'],
  failed: ['fill', 'warning-circle'],
  cancelled: ['duotone', 'x-circle'],
  stop: ['fill', 'stop-circle'],
  retry: ['bold', 'arrow-counter-clockwise'],
  trash: ['duotone', 'trash'],
  copy: ['duotone', 'copy'],
  download: ['bold', 'download-simple'],
  back: ['bold', 'arrow-left'],
  notes: ['duotone', 'note'],
  transcript: ['bold', 'text-align-left'],
  people: ['duotone', 'users-three'],
  conversation: ['duotone', 'chat-circle-dots'],
  info: ['duotone', 'info'],
  waveform: ['bold', 'waveform'],
  voice: ['duotone', 'speaker-high'],
  robot: ['duotone', 'robot'],
  cost: ['duotone', 'currency-circle-dollar'],
  lightning: ['fill', 'lightning'],
  play: ['fill', 'play'],
  pause: ['duotone', 'pause-circle'],
  action: ['duotone', 'check-square'],
  decision: ['duotone', 'seal-check'],
  note: ['duotone', 'note-pencil'],
  tip: ['duotone', 'lightbulb'],
  lock: ['duotone', 'lock-simple'],
  shared: ['duotone', 'users'],
  scheduled: ['duotone', 'calendar-check'],
  plus: ['bold', 'plus'],
  clock: ['duotone', 'clock'],
  remove: ['bold', 'x'],
  microsoft: ['fill', 'windows-logo'],
  chats: ['duotone', 'chats'],
  signOut: ['duotone', 'sign-out'],
  heartbeat: ['duotone', 'heartbeat'],
  email: ['duotone', 'envelope-simple'],
  calendar: ['duotone', 'calendar-blank'],
  week: ['duotone', 'calendar-dots'],
  addCalendar: ['duotone', 'calendar-plus'],
  openOut: ['bold', 'arrow-square-out'],
  check: ['bold', 'check'],
  refresh: ['bold', 'arrows-clockwise'],
  power: ['bold', 'power'],
  remind: ['duotone', 'bell-ringing'],
  arrow: ['bold', 'arrow-right'],
  connect: ['bold', 'plugs-connected'],
  outlook: ['fill', 'microsoft-outlook-logo'],
  google: ['fill', 'google-logo'],
  signIn: ['duotone', 'sign-in'],
  key: ['duotone', 'key'],
  quiet: ['duotone', 'clock-countdown'],
  clash: ['fill', 'warning'],
  full: ['duotone', 'hourglass-high'],
  rest: ['duotone', 'coffee'],
  hours: ['duotone', 'moon'],
  focus: ['duotone', 'crosshair'],
  folder: ['duotone', 'folder-open'],
  computer: ['duotone', 'laptop'],
  onedrive: ['duotone', 'cloud'],
  dropbox: ['duotone', 'dropbox-logo'],
  gdrive: ['duotone', 'google-drive-logo'],
  icloud: ['duotone', 'cloud'],
  box: ['duotone', 'cube'],
  moving: ['duotone', 'cloud-arrow-up'],
  trouble: ['duotone', 'wrench'],
  learned: ['duotone', 'brain'],
  next: ['bold', 'caret-right'],
  previous: ['bold', 'caret-left'],
  columns: ['duotone', 'columns'],
  hub: ['duotone', 'graph'],
  books: ['duotone', 'books'],
  call: ['duotone', 'phone-call'],
  searchCall: ['bold', 'magnifying-glass'],
  list: ['bold', 'list-bullets'],
  rising: ['bold', 'trend-up'],
  airplane: ['duotone', 'airplane-tilt'],
  leaf: ['duotone', 'leaf'],
  // The tabs: two-tone, and solid for the page you're on.
  tabMeetings: ['duotone', 'video-camera'],
  tabMeetingsOn: ['fill', 'video-camera'],
  tabMyDay: ['duotone', 'calendar-dots'],
  tabMyDayOn: ['fill', 'calendar-dots'],
  tabHeartbeat: ['duotone', 'heartbeat'],
  tabHeartbeatOn: ['fill', 'heartbeat'],
  tabSettings: ['duotone', 'gear-six'],
  tabSettingsOn: ['fill', 'gear-six'],
  tabHelp: ['duotone', 'question'],
  tabHelpOn: ['fill', 'question'],
}

// The robot's bubble in the desktop app (desktop/assets/companion.html).
const BUBBLE = {
  close: ['bold', 'x'],
  send: ['bold', 'arrow-up'],
  open: ['bold', 'arrow-up-right'],
  done: ['bold', 'check'],
  notes: ['regular', 'note'],
  again: ['regular', 'microphone'],
  quiet: ['regular', 'moon'],
}

async function drawings(icons) {
  const out = {}
  for (const [name, [weight, file]] of Object.entries(icons)) {
    const suffix = weight === 'regular' ? '' : `-${weight}`
    const svg = await readFile(path.join(assets, weight, `${file}${suffix}.svg`), 'utf8')
    // Keep only the drawing; the page wraps it in its own <svg> with size and
    // colour (currentColor), so icons follow the text colour in both themes.
    out[name] = svg.replace(/^[\s\S]*?<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '').trim()
  }
  return out
}

async function write(target, name, icons) {
  const out = await drawings(icons)
  await writeFile(target, `// Generated by scripts/build-icons.mjs — do not edit by hand.
// Phosphor Icons (https://phosphoricons.com), MIT licence.
const ${name} = ${JSON.stringify(out, null, 0).replace(/","/g, '",\n"')}
`)
  console.log(`wrote ${Object.keys(out).length} icons to ${target}`)
}

await write(path.join(here, '..', 'public', 'icons.js'), 'ICONS', ICONS)
await write(path.join(here, '..', '..', 'desktop', 'assets', 'companion-icons.js'), 'BUBBLE_ICONS', BUBBLE)
