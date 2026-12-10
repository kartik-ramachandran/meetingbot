// Encrypting what must be stored but must not be readable where it is stored:
// people's Microsoft refresh tokens and meeting passcodes.
//
// AES-256-GCM with DATA_KEY (32 random bytes, base64; keep it in Key Vault).
// Without a key, values are stored as they are, which is only acceptable on
// one person's own computer; hosted mode refuses to start without one.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

const PREFIX = 'enc:v1:'

function key() {
  const raw = process.env.DATA_KEY
  if (!raw) return null
  const k = Buffer.from(raw, 'base64')
  if (k.length !== 32) throw new Error('DATA_KEY must be 32 bytes, base64-encoded (openssl rand -base64 32).')
  return k
}

export function seal(text) {
  if (text == null || text === '') return text
  const k = key()
  if (!k) return text
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', k, iv)
  const body = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()])
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')
}

export function open(value) {
  if (typeof value !== 'string' || !value.startsWith(PREFIX)) return value
  const k = key()
  if (!k) throw new Error('This value is encrypted and DATA_KEY is not set.')
  const raw = Buffer.from(value.slice(PREFIX.length), 'base64')
  const decipher = createDecipheriv('aes-256-gcm', k, raw.subarray(0, 12))
  decipher.setAuthTag(raw.subarray(12, 28))
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')
}
