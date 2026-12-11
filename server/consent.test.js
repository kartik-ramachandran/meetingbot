import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const dir = mkdtempSync(path.join(tmpdir(), 'consent-'))
Object.assign(process.env, { OUT_DIR: dir, BOT_LAUNCHER: 'process', SETTINGS_FILE: path.join(dir, 's.json') })
const { askedToGo, typedToGo, toldToGo, keepNothing, question, leaving, ANSWER_MS } = await import('./consent.js')
const store = await import('./store.js')
await store.init?.()
test.after(() => rmSync(dir, { recursive: true, force: true }))

test('told to leave, however it is said or heard', () => {
  for (const yes of ['Buddy, please leave the meeting', 'Buddy please leave the meeting.', 'buddy leave the call', 'Um, Buddy, can you leave the meeting please?', 'Body, please leave the meeting.', 'No. Buddy, please leave.',
    'Hey Buddy, we’d like you to leave this meeting', 'Please leave the meeting, Buddy.', 'Notetaker, please leave the meeting', 'Sorry I’m not comfortable with that. Buddy, you can leave the meeting now.', 'Buddy, stop recording', 'Buddy, please don’t record this.', 'Buddies please leave the meeting']) assert.ok(askedToGo(yes), yes)
  for (const no of ['I have to leave the meeting at three', 'Buddy, don’t leave the meeting', 'Did Buddy leave the meeting?', 'When will Buddy leave the meeting?', 'I told Buddy to leave the meeting yesterday', 'Buddy, note that Sam will leave the meeting early', 'My buddy Tom left the call', 'Buddy, what did we decide?', 'Don’t leave the meeting, Buddy', 'Please leave it with me', '', null]) assert.ok(!askedToGo(no), String(no))
  assert.ok(askedToGo('Ada, please leave the meeting', 'Ada')); assert.ok(askedToGo('Meeting Notes, please leave the meeting', 'Meeting Notes'))
})

test('typed in the chat, it need not be by name', () => {
  for (const yes of ['Buddy, please leave the meeting', 'please leave the meeting', 'Please leave', 'No, please leave the call', 'no recording please', 'Don’t record me', 'stop recording', '@Buddy please leave the meeting', 'No thanks. Buddy please leave']) assert.ok(typedToGo(yes), yes)
  for (const no of ['I need to leave the meeting at 3', 'please leave it with me', 'No', 'no worries', 'Sam, can you stop recording your screen?', 'leave a note', 'Please don’t leave the meeting', 'Is it recording?', question('Buddy')]) assert.ok(!typedToGo(no), no)
})

test('a notetaker saying what to say is not someone saying it', () => {
  assert.ok(!askedToGo(question('Buddy'))); assert.ok(!askedToGo('If you’d rather it didn’t, say “Buddy, please leave the meeting” or type it here.'))
  assert.ok(askedToGo(`${question('Buddy')} ... No, Buddy, please leave the meeting.`), 'but the answer to it is')
})

const meeting = async since => { const rec = await store.create({ url: 'https://teams.microsoft.com/x', platform: 'microsoft', botName: 'Buddy' }); await store.update(rec.id, { status: 'recording', recordingSince: since && new Date(since).toISOString() }); return rec.id }

test('a no at the start keeps nothing; later, the notes are kept', async () => {
  const now = Date.now(), gone = []
  const hear = id => gone.push(id)
  leaving.on('go', hear)
  const early = await meeting(now - 60_000), late = await meeting(now - ANSWER_MS - 1000), lobby = await meeting(null)
  assert.deepEqual(await toldToGo(early, { now }), { declined: true }); assert.deepEqual(await toldToGo(late, { now }), { declined: false }); assert.deepEqual(await toldToGo(lobby, { now, quiet: true }), { declined: true })
  assert.deepEqual(gone, [early, late], 'quiet: whoever heard is seeing to it')
  assert.equal((await store.get(early)).declined, true); assert.match((await store.get(late)).note, /asked Buddy to leave/)
  assert.deepEqual(await toldToGo(early, { now: now + 2 * ANSWER_MS }), { declined: true }, 'asking again changes nothing'); assert.equal(gone.length, 2)
  leaving.off('go', hear)
})

test('keeping nothing leaves only the record of it', async () => {
  const id = await meeting(Date.now()), d = store.meetingDir(id)
  mkdirSync(path.join(d, 'live'), { recursive: true }); for (const f of ['seg-00000.wav', 'transcript.txt', 'participants.jsonl', 'live/1.wav']) writeFileSync(path.join(d, f), 'x')
  await keepNothing(id)
  assert.deepEqual(readdirSync(d), ['meeting.json']); assert.equal((await store.get(id)).status, 'recording')
})
