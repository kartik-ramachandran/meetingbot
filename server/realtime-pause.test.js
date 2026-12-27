import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import http from 'node:http'
import path from 'node:path'
import { WebSocketServer, WebSocket } from 'ws'

// The realtime voice, told "give us five minutes", against a stand-in for
// Azure's realtime model: it pauses, says nothing while paused, and forgets
// what was said in the pause when it carries on.
const dir = mkdtempSync(path.join(tmpdir(), 'rtpause-'))
writeFileSync(path.join(dir, 's.json'), JSON.stringify({ realtime: true }))
const azure = new WebSocketServer({ port: 0 })
await new Promise(r => azure.on('listening', r))
Object.assign(process.env, { OUT_DIR: dir, BOT_LAUNCHER: 'process', SETTINGS_FILE: path.join(dir, 's.json'),
  AZURE_REALTIME_ENDPOINT: `http://127.0.0.1:${azure.address().port}`, AZURE_REALTIME_API_KEY: 'k', AZURE_REALTIME_DEPLOYMENT: 'd' })
const store = await import('./store.js')
await store.init?.()
const { attachRealtime } = await import('./realtime.js')
const { isPaused } = await import('./pipeline.js')

const server = http.createServer()
attachRealtime(server)
await new Promise(r => server.listen(0, '127.0.0.1', r))
test.after(() => { server.close(); azure.close(); rmSync(dir, { recursive: true, force: true }) })

const wait = (check, ms = 3000) => new Promise((resolve, reject) => {
  const t0 = Date.now(), tick = () => { const v = check(); if (v) return resolve(v); if (Date.now() - t0 > ms) return reject(new Error('timed out')); setTimeout(tick, 10) }
  tick()
})

test('paused by voice: silent until called by name, and the pause is forgotten', async () => {
  const rec = await store.create({ url: 'https://teams.microsoft.com/x', platform: 'microsoft', botName: 'Buddy', talk: true, token: 't' })
  await store.update(rec.id, { status: 'recording', recordingSince: new Date().toISOString() })

  const sent = []                                   // what the server told the model
  const model = new Promise(resolve => azure.once('connection', ws => {
    ws.on('message', raw => sent.push(JSON.parse(raw.toString())))
    resolve(ws)
  }))
  const heard = []                                  // what the bot was given to play
  const bot = new WebSocket(`ws://127.0.0.1:${server.address().port}/api/meetings/bot/${rec.id}/live?token=${encodeURIComponent(rec.token)}`)
  bot.on('message', (data, binary) => binary && heard.push(data))
  const ai = await model
  const say = e => ai.send(JSON.stringify(e))
  await wait(() => sent.some(e => e.type === 'session.update'))

  // "Buddy, give us five minutes"
  say({ type: 'input_audio_buffer.speech_stopped' })
  say({ type: 'conversation.item.added', item: { id: 'asked', role: 'user' } })
  say({ type: 'response.created', response: { id: 'r1' } })
  say({ type: 'response.function_call_arguments.done', name: 'pause_notes', call_id: 'c1', arguments: '{}' })
  await wait(() => isPaused(rec.id))
  await wait(() => sent.some(e => e.type === 'session.update' && /notes are paused/.test(e.session.instructions)))
  // "Sure, I'll pause the notes till you call me." is said.
  say({ type: 'response.created', response: { id: 'r2' } })
  say({ type: 'response.output_audio.delta', response_id: 'r2', delta: Buffer.from('ok').toString('base64') })
  await wait(() => heard.length === 1)

  // Talk in the pause: whatever the model makes of it is not played or noted.
  await new Promise(r => setTimeout(r, 20))
  say({ type: 'conversation.item.added', item: { id: 'private', role: 'user' } })
  say({ type: 'response.created', response: { id: 'r3' } })
  say({ type: 'response.output_audio.delta', response_id: 'r3', delta: Buffer.from('no').toString('base64') })
  say({ type: 'response.function_call_arguments.done', name: 'record_note', call_id: 'c2', arguments: '{"kind":"note","text":"a secret"}' })
  await new Promise(r => setTimeout(r, 150))
  assert.equal(heard.length, 1, 'nothing said while paused')
  assert.equal(existsSync(path.join(store.meetingDir(rec.id), 'requested.jsonl')), false, 'nothing noted while paused')

  // "Buddy, we're back": it carries on, and forgets the pause but for these words.
  say({ type: 'conversation.item.added', item: { id: 'woke', role: 'user' } })
  say({ type: 'response.created', response: { id: 'r4' } })
  say({ type: 'response.function_call_arguments.done', name: 'carry_on', call_id: 'c3', arguments: '{}' })
  await wait(() => !isPaused(rec.id))
  const deleted = await wait(() => { const d = sent.filter(e => e.type === 'conversation.item.delete').map(e => e.item_id); return d.length && d })
  assert.ok(deleted.includes('private'))
  assert.ok(!deleted.includes('woke') && !deleted.includes('asked'))
  assert.ok(sent.at(-1).type === 'response.create' || sent.some(e => e.type === 'session.update' && !/notes are paused/.test(e.session.instructions)))
  say({ type: 'response.created', response: { id: 'r5' } })
  say({ type: 'response.output_audio.delta', response_id: 'r5', delta: Buffer.from('hi').toString('base64') })
  await wait(() => heard.length === 2)
  bot.close()
})
