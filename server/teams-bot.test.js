import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { verifyRequest, trustedServiceUrl, vttToTranscript, messageText } from './teams-bot.js'

const BOT = '11111111-2222-3333-4444-555555555555'
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', endorsements: ['msteams'] }
const keys = async () => [jwk]
const now = Date.parse('2026-10-08T01:00:00Z')
const seconds = Math.floor(now / 1000)
const serviceUrl = 'https://smba.trafficmanager.net/apac/'

function token(claims, { kid = 'k1', key = privateKey, alg = 'RS256' } = {}) {
  const part = o => Buffer.from(JSON.stringify(o)).toString('base64url')
  const head = `${part({ alg, kid, typ: 'JWT' })}.${part(claims)}`
  return `Bearer ${head}.${sign('RSA-SHA256', Buffer.from(head), key).toString('base64url')}`
}
const good = { iss: 'https://api.botframework.com', aud: BOT, exp: seconds + 3600, nbf: seconds - 60, serviceUrl }
const activity = { channelId: 'msteams', serviceUrl }
const check = (auth, act = activity) => verifyRequest(auth, act, { botId: BOT, now, getKeys: keys })

test('a request signed by the Bot Framework for this bot is accepted', async () => {
  assert.equal((await check(token(good))).aud, BOT)
})

test('anything else is refused', async () => {
  await assert.rejects(check(undefined), /no token/)
  await assert.rejects(check(token({ ...good, aud: 'someone-else' })), /not for this bot/)
  await assert.rejects(check(token({ ...good, iss: 'https://evil.example' })), /wrong issuer/)
  await assert.rejects(check(token({ ...good, exp: seconds - 3600 })), /expired/)
  await assert.rejects(check(token(good, { kid: 'other' })), /unknown signing key/)
  await assert.rejects(check(token(good, { alg: 'none' })), /unexpected algorithm/)
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
  await assert.rejects(check(token(good, { key: other })), /bad signature/)
  await assert.rejects(check(token(good), { ...activity, channelId: 'slack' }), /not endorsed/)
  await assert.rejects(check(token(good), { ...activity, serviceUrl: 'https://smba.trafficmanager.net/emea/' }), /service mismatch/)
})

test('the bot’s token only ever goes to Microsoft’s own services', () => {
  assert.equal(trustedServiceUrl('https://smba.trafficmanager.net/apac/'), true)
  assert.equal(trustedServiceUrl('https://smba.infra.gcc.teams.microsoft.com/'), true)
  assert.equal(trustedServiceUrl('http://smba.trafficmanager.net/apac/'), false)
  assert.equal(trustedServiceUrl('https://evil.example/trafficmanager.net'), false)
  assert.equal(trustedServiceUrl('https://trafficmanager.net.evil.example/'), false)
  assert.equal(trustedServiceUrl('not a url'), false)
})

test('a Teams transcript becomes speaker-labelled lines, with one speaker’s cues joined', () => {
  const vtt = `WEBVTT

a1b2-0
00:00:03.629 --> 00:00:05.229
<v Aroha Ngata>Morning, everyone.</v>

a1b2-1
00:00:06.000 --> 00:00:08.100
<v Aroha Ngata>Let’s start with the release.</v>

c3d4-0
00:01:02.000 --> 00:01:04.500
<v Kartik Ramachandran>We ship on <b>Friday</b>.</v>

e5f6-0
01:00:00.000 --> 01:00:01.000
No voice tag here
`
  const { text, speakers } = vttToTranscript(vtt)
  assert.deepEqual(text.split('\n'), [
    '[00:00:03] Aroha Ngata: Morning, everyone. Let’s start with the release.',
    '[00:01:02] Kartik Ramachandran: We ship on Friday.',
    '[01:00:00] Unknown speaker: No voice tag here',
  ])
  assert.deepEqual(speakers, ['Aroha Ngata', 'Kartik Ramachandran'])
  assert.equal(vttToTranscript('WEBVTT\n\n').text, '')
})

test('the @Buddy mention is taken out of a message', () => {
  const activity = {
    text: '<at>Buddy</at>&nbsp;what did we <b>decide</b>?',
    recipient: { id: '28:bot' },
    entities: [{ type: 'mention', text: '<at>Buddy</at>', mentioned: { id: '28:bot', name: 'Buddy' } }],
  }
  assert.equal(messageText(activity), 'what did we decide ?')
  assert.equal(messageText({ text: 'notes' }), 'notes')
})
