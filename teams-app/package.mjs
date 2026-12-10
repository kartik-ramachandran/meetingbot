// Build the Teams app package (build/buddy-teams.zip) to upload in Teams:
// the manifest with this setup's bot filled in, and the two icons.
//
//   node teams-app/package.mjs                 reads TEAMS_BOT_ID and TEAMS_BOT_DOMAIN
//                                              from the environment, server/.env, or
//                                              %APPDATA%\Buddy\notetaker.env
//
// The version follows the desktop app's, because Teams only replaces an
// uploaded app with a higher version.

import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, cpSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.join(here, '..')

/** KEY=value lines from a setup file, without touching process.env. */
function readEnv(file) {
  if (!existsSync(file)) return {}
  const values = {}
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
    if (m) values[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2')
  }
  return values
}

const setup = {
  ...readEnv(path.join(process.env.APPDATA || '', 'Buddy', 'notetaker.env')),
  ...readEnv(path.join(repo, 'server', '.env')),
  ...process.env,
}
const botId = setup.TEAMS_BOT_ID
const domain = (setup.TEAMS_BOT_DOMAIN || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '')
const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
if (!guid.test(botId || '')) throw new Error('Set TEAMS_BOT_ID to the bot’s app (client) ID, from Teams Developer Portal → Tools → Bot management. See teams-app/README.md.')
if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain)) throw new Error('Set TEAMS_BOT_DOMAIN to the public address Teams reaches the bot at, e.g. abc123-47201.aue.devtunnels.ms. See teams-app/README.md.')

const version = JSON.parse(readFileSync(path.join(repo, 'desktop', 'package.json'), 'utf8')).version
const manifest = readFileSync(path.join(here, 'manifest.template.json'), 'utf8')
  .replaceAll('{{BOT_ID}}', botId)
  .replaceAll('{{BOT_DOMAIN}}', domain)
  .replaceAll('{{VERSION}}', version)
JSON.parse(manifest)   // a typo in the template should fail here, not in Teams

const out = path.join(here, 'build')
const work = path.join(out, 'package')
rmSync(work, { recursive: true, force: true })
mkdirSync(work, { recursive: true })
writeFileSync(path.join(work, 'manifest.json'), manifest)
for (const icon of ['color.png', 'outline.png']) cpSync(path.join(here, icon), path.join(work, icon))

// Windows' own tar writes .zip files; the files must sit at the top of the zip.
const zip = path.join(out, 'buddy-teams.zip')
rmSync(zip, { force: true })
const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
execFileSync(tar, ['-a', '-c', '-f', zip, '-C', work, 'manifest.json', 'color.png', 'outline.png'])
rmSync(work, { recursive: true, force: true })
console.log(`Built ${path.relative(repo, zip)} (version ${version}). In Teams: Apps → Manage your apps → Upload an app → Upload a custom app.`)
