// Sign in with a Microsoft work account (Entra ID), for everyone who uses the
// notetaker.
//
// OpenID Connect, authorization code flow with PKCE. On one computer the app
// registration can be a public client (no secret); hosted it is a web app with
// a client secret (MS_CLIENT_SECRET, kept in Key Vault). Either way:
//
//   /api/auth/login     sends the browser to Microsoft
//   /api/auth/callback  Microsoft sends it back with a code; this swaps the
//                       code for tokens, checks the ID token, and starts a
//                       session: a random cookie, stored only as a hash
//
// Signing in asks only for the person's profile. Teams chats need Chat.Read
// (importing a chat) and ChatMessage.Send (posting the notes in the meeting
// chat after the meeting, when the bot could not), asked for together the
// first time either is needed (/api/auth/login?scope=chat), so a company that
// has not approved them can still use everything else.
//
// Who may sign in: MS_TENANT_ID set to your directory's ID allows only your
// organisation. Set to "organizations", any work account can, narrowed by
// ALLOWED_TENANTS if set. Personal Microsoft accounts never can. ALLOWED_USERS
// (emails) narrows it to named people.
//
// The ID token arrives straight from Microsoft's token endpoint over TLS, so
// its signature need not be checked again (OpenID Connect Core 3.1.3.7); its
// audience, issuer, nonce and expiry are.

import { randomBytes, createHash } from 'node:crypto'
import { AUTH, PUBLIC_URL } from './config.js'
import * as store from './store.js'
import { seal, open } from './secrets.js'

const env = process.env
const LOGIN_BASE = (env.MS_LOGIN_BASE || 'https://login.microsoftonline.com').replace(/\/+$/, '')
export const GRAPH_BASE = (env.MS_GRAPH_BASE || 'https://graph.microsoft.com').replace(/\/+$/, '')

const TENANT = env.MS_TENANT_ID || 'organizations'
const ALLOWED = new Set((env.ALLOWED_TENANTS || (/^[0-9a-f-]{36}$/i.test(TENANT) ? TENANT : ''))
  .split(',').map(s => s.trim().toLowerCase()).filter(Boolean))
// Only these people may sign in, when set: for a notetaker a few people share.
const ALLOWED_USERS = new Set((env.ALLOWED_USERS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean))
const ADMINS = new Set((env.ADMIN_EMAILS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean))
const ADMIN_ROLE = env.ADMIN_ROLE || 'Notetaker.Admin'
const SESSION_HOURS = Number(env.SESSION_HOURS || 12)

const BASE_SCOPES = 'openid profile email offline_access User.Read'
const CHAT_SCOPES = `${BASE_SCOPES} Chat.Read ChatMessage.Send`
// Heartbeat (heartbeat.js) also reads mail and the calendar: read-only, asked for only when it is switched on.
const WORK_SCOPES = `${CHAT_SCOPES} Mail.Read Calendars.Read`
const scopesFor = flow => (flow.work ? WORK_SCOPES : flow.chat ? CHAT_SCOPES : BASE_SCOPES)

const SECURE = PUBLIC_URL.startsWith('https://')
// __Host- cookies must be Secure, on /, with no Domain: nothing else can set them.
const SESSION_COOKIE = SECURE ? '__Host-nt_session' : 'nt_session'
const FLOW_COOKIE = SECURE ? '__Secure-nt_flow' : 'nt_flow'

/** On a computer without sign-in, there is one person, and they can do everything. */
export const LOCAL_USER = Object.freeze({ id: 'local', tenantId: 'local', name: null, email: null, admin: true, local: true })

export function configured() {
  return AUTH
}

if (AUTH && TENANT === 'organizations' && !ALLOWED.size) {
  console.warn('[auth]  MS_TENANT_ID=organizations with no ALLOWED_TENANTS: anyone with a work account can sign in.')
}

const authority = () => `${LOGIN_BASE}/${TENANT}/oauth2/v2.0`
const redirectUri = port => `${PUBLIC_URL || `http://localhost:${port}`}/api/auth/callback`
const b64url = buf => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const hash = s => createHash('sha256').update(s).digest('hex')

function cookies(req) {
  const out = {}
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim())
  }
  return out
}

function cookie(name, value, { maxAge, path = '/' } = {}) {
  return [`${name}=${encodeURIComponent(value)}`, `Path=${path}`, 'HttpOnly', 'SameSite=Lax',
    ...(SECURE ? ['Secure'] : []), ...(maxAge != null ? [`Max-Age=${maxAge}`] : [])].join('; ')
}

/** Only ever send the browser back into this app. */
function safeReturn(to) {
  return typeof to === 'string' && /^\/(#\/[\w\-/]*)?$/.test(to) ? to : '/'
}

function isAdmin(u) {
  return (u.roles || []).includes(ADMIN_ROLE) || (u.email && ADMINS.has(u.email.toLowerCase()))
}

/**
 * The person making this request: from their session cookie, or the one local
 * user when sign-in is not set up. null when signed out.
 */
export async function currentUser(req) {
  if (!AUTH) return LOCAL_USER
  if (req._user !== undefined) return req._user
  const sid = cookies(req)[SESSION_COOKIE]
  const session = sid ? await store.sessions.get(hash(sid)) : null
  req._user = session ? { ...session.user, admin: isAdmin(session.user) } : null
  return req._user
}

/** The person, or a 401 the page turns into its sign-in screen. */
export async function requireUser(req) {
  const user = await currentUser(req)
  if (!user) throw Object.assign(new Error('Sign in to continue.'), { status: 401 })
  return user
}

/**
 * A page elsewhere must not be able to act here with your cookie. SameSite
 * cookies stop most of it; checking where a change came from stops the rest.
 */
export function checkOrigin(req, port) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return
  const origin = req.headers.origin
  if (!origin) {
    if (!req.headers['sec-fetch-site'] || req.headers['sec-fetch-site'] === 'same-origin') return
  } else {
    const allowed = new Set([`http://localhost:${port}`, `http://127.0.0.1:${port}`])
    if (PUBLIC_URL) allowed.add(new URL(PUBLIC_URL).origin)
    if (allowed.has(origin)) return
  }
  throw Object.assign(new Error('That request came from another site.'), { status: 403 })
}

/** GET /api/auth/login: off to Microsoft. */
export function login(req, res, port) {
  if (!AUTH) throw Object.assign(new Error('Microsoft sign-in isn’t set up: MS_CLIENT_ID is missing.'), { status: 404 })
  const url = new URL(req.url, 'http://x')
  const work = url.searchParams.get('scope') === 'work'
  const chat = work || url.searchParams.get('scope') === 'chat'
  const verifier = b64url(randomBytes(32))
  const state = b64url(randomBytes(16))
  const nonce = b64url(randomBytes(16))
  const flow = { state, nonce, verifier, chat, work, returnTo: safeReturn(url.searchParams.get('returnTo') || '/'), at: Date.now() }
  const q = new URLSearchParams({
    client_id: env.MS_CLIENT_ID,
    response_type: 'code',
    redirect_uri: redirectUri(port),
    response_mode: 'query',
    scope: scopesFor(flow),
    state,
    nonce,
    code_challenge: b64url(createHash('sha256').update(verifier).digest()),
    code_challenge_method: 'S256',
  })
  // The flow rides in a short-lived cookie, not in this process's memory, so
  // the callback can land on any copy of the server.
  res.writeHead(302, {
    Location: `${authority()}/authorize?${q}`,
    'Set-Cookie': cookie(FLOW_COOKIE, seal(JSON.stringify(flow)), { maxAge: 600, path: '/api/auth' }),
  })
  res.end()
}

async function tokenRequest(fields, port) {
  const res = await fetch(`${authority()}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.MS_CLIENT_ID,
      ...(env.MS_CLIENT_SECRET ? { client_secret: env.MS_CLIENT_SECRET } : {}),
      ...fields,
      ...(fields.grant_type === 'authorization_code' ? { redirect_uri: redirectUri(port) } : {}),
    }),
    signal: AbortSignal.timeout(20000),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) {
    const message = body.error_description?.split('\n')[0] || body.error || `sign-in failed (${res.status})`
    // AADSTS65001: the person (or their admin) has not agreed to this permission yet.
    const consent = body.error === 'consent_required' || body.error === 'interaction_required' || /AADSTS65001/.test(message)
    throw Object.assign(new Error(message), { consent, code: body.error })
  }
  return body
}

function claims(idToken) {
  const part = String(idToken || '').split('.')[1]
  if (!part) throw new Error('Microsoft sent no ID token.')
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
}

/** GET /api/auth/callback: finish signing in, start a session, back into the app. */
export async function callback(req, res, port) {
  const url = new URL(req.url, 'http://x')
  const q = Object.fromEntries(url.searchParams)
  let flow = null
  try { flow = JSON.parse(open(cookies(req)[FLOW_COOKIE] || '')) } catch { /* missing or tampered */ }
  const clear = cookie(FLOW_COOKIE, '', { maxAge: 0, path: '/api/auth' })
  const fail = (why) => {
    console.error(`[auth]  sign-in failed: ${why}`)
    res.writeHead(302, { Location: `/#/signin-failed`, 'Set-Cookie': clear })
    res.end()
  }

  if (q.error) return fail(q.error_description?.split('\n')[0] || q.error)
  if (!flow || flow.state !== q.state || Date.now() - flow.at > 10 * 60_000) return fail('the sign-in link expired or did not match; try again')

  let tokens, c
  try {
    tokens = await tokenRequest({ grant_type: 'authorization_code', code: q.code, code_verifier: flow.verifier,
      scope: scopesFor(flow) }, port)
    c = claims(tokens.id_token)
  } catch (e) { return fail(e.message) }

  if (c.aud !== env.MS_CLIENT_ID) return fail('the ID token was for another app')
  if (c.nonce !== flow.nonce) return fail('the ID token did not match this sign-in')
  if (!c.tid || !c.oid || !String(c.iss || '').endsWith(`/${c.tid}/v2.0`)) return fail('the ID token had no organisation')
  if (c.exp * 1000 < Date.now() - 60_000) return fail('the ID token had expired')
  if (ALLOWED.size && !ALLOWED.has(c.tid.toLowerCase())) return fail(`organisation ${c.tid} is not allowed to use Buddy`)

  const user = {
    id: `${c.tid}:${c.oid}`,
    tenantId: c.tid,
    email: c.email || c.preferred_username || null,
    name: c.name || c.preferred_username || 'Signed in',
    roles: Array.isArray(c.roles) ? c.roles : [],
  }
  if (ALLOWED_USERS.size && !ALLOWED_USERS.has(String(user.email).toLowerCase())) {
    return fail(`${user.email} is not on Buddy's list of people (ALLOWED_USERS)`)
  }
  await store.users.upsert(user)
  if (tokens.refresh_token) await store.tokens.set(user.id, tokens.refresh_token, tokens.scope || scopesFor(flow))
  accessCache.delete(user.id)

  const sid = b64url(randomBytes(32))
  await store.sessions.create(hash(sid), user.id, new Date(Date.now() + SESSION_HOURS * 3600_000))
  console.log(`[auth]  signed in: ${user.email} (${user.tenantId})`)
  res.writeHead(302, {
    Location: flow.returnTo,
    'Set-Cookie': [clear, cookie(SESSION_COOKIE, sid, { maxAge: SESSION_HOURS * 3600 })],
  })
  res.end()
}

/** POST /api/auth/logout: end the session, and forget the Microsoft tokens with it. */
export async function logout(req, res) {
  const sid = cookies(req)[SESSION_COOKIE]
  const user = await currentUser(req)
  if (sid) await store.sessions.remove(hash(sid))
  if (user && !user.local) { await store.tokens.remove(user.id); accessCache.delete(user.id) }
  res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': cookie(SESSION_COOKIE, '', { maxAge: 0 }) })
  res.end(JSON.stringify({ signedIn: false }))
}

/** GET /api/auth/status: for the page's top bar and its sign-in screen. */
export async function status(req) {
  if (!AUTH) return { configured: false, signedIn: true, user: { name: null, admin: true, chat: false, local: true } }
  const user = await currentUser(req)
  if (!user) return { configured: true, signedIn: false }
  const t = await store.tokens.get(user.id)
  return {
    configured: true,
    signedIn: true,
    user: { name: user.name, email: user.email, admin: user.admin, chat: /\bChat\.Read\b/i.test(t?.scopes || ''), work: readsWork(t?.scopes) },
  }
}

// Access tokens for Microsoft Graph, per person, in memory only.
const accessCache = new Map()

const readsWork = scopes => /\bMail\.Read\b/i.test(scopes || '') && /\bCalendars\.Read\b/i.test(scopes || '')

/** Whether this person let Buddy read their mail and calendar (for Heartbeat). */
export async function canReadWork(user) {
  if (!AUTH || !user || user.local) return false
  return readsWork((await store.tokens.get(user.id))?.scopes)
}

async function graphToken(user) {
  const cached = accessCache.get(user.id)
  if (cached && Date.now() < cached.expires - 60_000) return cached.token
  const saved = await store.tokens.get(user.id)
  if (!saved || !/\bChat\.Read\b/i.test(saved.scopes)) {
    throw Object.assign(new Error('Allow Buddy to read your Teams chats first.'), { status: 403, consent: true })
  }
  let tokens
  try {
    // Keep what was granted: asking for less would drop mail and calendar access.
    tokens = await tokenRequest({ grant_type: 'refresh_token', refresh_token: saved.refreshToken, scope: readsWork(saved.scopes) ? WORK_SCOPES : CHAT_SCOPES })
  } catch (e) {
    // Revoked, expired, password changed, or consent withdrawn: ask again.
    await store.tokens.remove(user.id)
    throw Object.assign(new Error(`Microsoft needs you to allow chat access again (${e.message}).`), { status: 403, consent: true })
  }
  if (tokens.refresh_token) await store.tokens.set(user.id, tokens.refresh_token, tokens.scope || saved.scopes)
  accessCache.set(user.id, { token: tokens.access_token, expires: Date.now() + (Number(tokens.expires_in) || 3600) * 1000 })
  return tokens.access_token
}

/** Call Microsoft Graph as this person (GET unless told otherwise). Waits out rate limits. */
export async function graph(user, pathOrUrl, { method = 'GET', body: payload } = {}) {
  const url = pathOrUrl.startsWith('http') ? pathOrUrl : `${GRAPH_BASE}${pathOrUrl}`
  if (!url.startsWith(`${GRAPH_BASE}/`)) throw new Error('Refusing to send a sign-in token outside Microsoft Graph.')
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${await graphToken(user)}`, ...(payload ? { 'Content-Type': 'application/json' } : {}) },
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(30000),
    })
    if (res.status === 429 || res.status === 503) {
      await new Promise(r => setTimeout(r, Math.min(30, Number(res.headers.get('retry-after')) || 2 ** attempt) * 1000))
      continue
    }
    const body = await res.json().catch(() => ({}))
    if (!res.ok) {
      const msg = body.error?.message || `Microsoft Graph ${res.status}`
      throw Object.assign(new Error(msg), { status: res.status === 403 || res.status === 404 ? 400 : 502, graphStatus: res.status })
    }
    return body
  }
  throw Object.assign(new Error('Microsoft Graph is busy; try again in a minute.'), { status: 503 })
}
