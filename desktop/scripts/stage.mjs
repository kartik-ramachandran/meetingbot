// Copy the server and the bot into desktop/stage/, with only what they need
// to run, for electron-builder to put beside the app (resources/server and
// resources/bot). Nothing from anyone's own setup is copied: no .env,
// settings, sign-ins or recordings.

import { cpSync, rmSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync, execSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { stageSpeech } from './speech.mjs'

const desktop = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const repo = path.join(desktop, '..')
const stage = path.join(desktop, 'stage')

const SKIP = new Set(['node_modules', 'recordings', '_smoke', '.env', 'settings.json', '.auth.json', '.msauth.json', 'scripts'])
const keep = src => {
  const name = path.basename(src)
  return !SKIP.has(name) && !name.endsWith('.test.js') && !name.endsWith('.log') && !name.endsWith('.tmp')
}

rmSync(stage, { recursive: true, force: true })
mkdirSync(stage, { recursive: true })

cpSync(path.join(repo, 'server'), path.join(stage, 'server'), { recursive: true, filter: keep })
mkdirSync(path.join(stage, 'bot'), { recursive: true })
cpSync(path.join(repo, 'bot', 'src'), path.join(stage, 'bot', 'src'), { recursive: true, filter: keep })
cpSync(path.join(repo, 'bot', 'package.json'), path.join(stage, 'bot', 'package.json'))
// The bot pins playwright-core to match the browsers inside its Docker image.
// The desktop app drives the Microsoft Edge installed on the PC instead, which
// updates itself: an old Playwright cannot start a new Edge (1.49 failed on
// Edge 154 with "browser has been closed"). So the desktop's copy of the bot
// uses a current Playwright; raise it when Edge moves on again.
const DESKTOP_PLAYWRIGHT = '1.63.0'
const botPackage = JSON.parse(readFileSync(path.join(stage, 'bot', 'package.json'), 'utf8'))
botPackage.dependencies['playwright-core'] = DESKTOP_PLAYWRIGHT
writeFileSync(path.join(stage, 'bot', 'package.json'), JSON.stringify(botPackage, null, 2))

const install = dir => execSync('npm install --omit=dev --no-audit --no-fund', { cwd: dir, stdio: 'inherit' })
cpSync(path.join(repo, 'server', 'package-lock.json'), path.join(stage, 'server', 'package-lock.json'))
install(path.join(stage, 'server'))
install(path.join(stage, 'bot'))
console.log(`staged server and bot in ${stage}`)
// The little program that notices a call (native/calls.cs), with Windows' own C# compiler.
const csc = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
mkdirSync(path.join(stage, 'native'), { recursive: true })
execFileSync(csc, ['/nologo', '/optimize+', '/target:exe', `/out:${path.join(stage, 'native', 'calls.exe')}`, path.join(desktop, 'native', 'calls.cs')], { stdio: 'inherit' })
await stageSpeech(path.join(desktop, '.speech-cache'), path.join(stage, 'speech'))
