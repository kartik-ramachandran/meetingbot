// Load server/.env before anything reads process.env.
//
// Imported first by server.js: ES modules evaluate in import order, and
// providers.js reads its keys at load time. Values already set in the real
// environment win, so a one-off `BOT_TOKEN=x npm start` still works.

import { fileURLToPath } from 'node:url'
import path from 'node:path'

// ENV_FILE: somewhere else, such as the desktop app's own settings folder.
const file = process.env.ENV_FILE || path.join(path.dirname(fileURLToPath(import.meta.url)), '.env')

try {
  process.loadEnvFile(file)
} catch (e) {
  // No .env is the normal case for a first run, not an error.
  if (e.code !== 'ENOENT') console.warn(`[env] could not read ${file}: ${e.message}`)
}
