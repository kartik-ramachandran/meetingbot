import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

// Before anything reads them: files in a scratch folder, and Microsoft sign-in
// "set up", so posting through Graph is possible (Graph itself is faked).
const dir = await mkdtemp(path.join(tmpdir(), 'tasks-'))
Object.assign(process.env, { OUT_DIR: dir, SETTINGS_FILE: path.join(dir, 'settings.json'), MS_CLIENT_ID: 'test-only' })
const store = await import('./store.js')
const tasks = await import('./tasks.js')
const pipeline = await import('./pipeline.js')
const { handleBotRequest } = await import('./bot-api.js')

const RESULT = '**Rollout plan**\n\n## Steps\n- Freeze the API on [date?]\n- Tell the lenders\n\n## Open questions\n- Who owns comms?'

async function meeting({ status = 'recording', owner = null, chatThreadId = null, transcript = '' } = {}) {
  const rec = await store.create({ url: 'https://teams.microsoft.com/l/meetup-join/x', platform: 'microsoft', botName: 'Buddy', avatar: false, owner })
  await store.update(rec.id, { status, ...(chatThreadId ? { chatThreadId } : {}) })
  if (transcript) {
    await mkdir(store.meetingDir(rec.id), { recursive: true })
    await writeFile(path.join(store.meetingDir(rec.id), 'transcript.txt'), transcript)
  }
  return rec
}

const fakeAsk = (seen = []) => async (system, prompt) => { seen.push({ system, prompt }); return { provider: 'test', text: RESULT } }

/** Stand in for the bot: collect the next item, and say whether it was posted. */
async function botCollects(id, ok = true, ms = 5000) {
  const item = await tasks.waitForOutbox(id, ms)
  if (item) tasks.ackOutbox(id, item.id, ok)
  return item
}

test('work asked for while the bot is in the call is posted by the bot, made from the meeting', async () => {
  const rec = await meeting({ transcript: '[00:01:02] Priya: We freeze the API next sprint.\n' })
  const seen = []
  const started = await tasks.startTasks(rec.id, [{ text: 'Draft a rollout plan for the API freeze' }],
    { from: 'chat', requester: 'Priya', deps: { ask: fakeAsk(seen) } })
  assert.equal(started.length, 1)
  assert.equal(started[0].id, 'task-001')

  const ack = await botCollects(rec.id)
  assert.match(ack.text, /Buddy is on it/)
  assert.match(ack.text, /• Draft a rollout plan for the API freeze/)
  const result = await botCollects(rec.id)
  assert.match(result.text, /^Buddy, as asked: Draft a rollout plan for the API freeze\n\n/)
  assert.match(result.text, /• Freeze the API on \[date\?\]/)
  assert.doesNotMatch(result.text, /\*\*|##/, 'plain text for a chat box')
  assert.equal(await tasks.drainTasks(5000), 0)

  assert.match(seen[0].system, /The request is your only instruction/)
  assert.match(seen[0].prompt, /written to you in the meeting chat by Priya:\nDraft a rollout plan/)
  assert.match(seen[0].prompt, /Priya: We freeze the API next sprint/)
  const [task] = await tasks.readTasks(rec.id)
  assert.equal(task.status, 'delivered')
  assert.equal(task.via, 'meeting-chat')
  assert.equal(task.provider, 'test')
  assert.equal(await readFile(path.join(store.meetingDir(rec.id), 'task-001.md'), 'utf8'), `${RESULT}\n`)

  // The same request again, however it is worded, starts nothing.
  assert.deepEqual(await tasks.startTasks(rec.id, [{ text: 'draft a rollout plan for the API freeze.' }], { deps: { ask: fakeAsk() } }), [])
})

test('after the meeting, the work is posted through Graph as the person who sent Buddy', async () => {
  const rec = await meeting({ status: 'done', owner: { id: 'user-1', tenantId: 'tenant-1', name: 'Kartik' }, chatThreadId: '19:abc@thread.v2' })
  const posted = []
  await tasks.startTasks(rec.id, [{ text: 'Write up the decisions <for> the board' }],
    { deps: { ask: fakeAsk(), graphPost: async (r, html) => posted.push({ owner: r.ownerId, thread: r.chatThreadId, html }) } })
  await tasks.drainTasks(5000)
  assert.equal(posted.length, 1)
  assert.equal(posted[0].owner, 'user-1')
  assert.equal(posted[0].thread, '19:abc@thread.v2')
  assert.match(posted[0].html, /^<p><b>Buddy<\/b>, as asked: Write up the decisions &lt;for&gt; the board<\/p>/)
  assert.match(posted[0].html, /<li>Tell the lenders<\/li>/)
  assert.equal((await tasks.readTasks(rec.id))[0].via, 'graph')
})

test('a bot that never collects the work: it goes through Graph instead', async () => {
  const rec = await meeting({ owner: { id: 'user-2', tenantId: 'tenant-1' }, chatThreadId: '19:def@thread.v2' })
  const posted = []
  await tasks.startTasks(rec.id, [{ text: 'Outline the migration' }],
    { deps: { ask: fakeAsk(), takeMs: 50, graphPost: async (r, html) => posted.push(html) } })
  await botCollects(rec.id)                // "on it"; then it stops collecting
  await tasks.drainTasks(5000)
  assert.equal(posted.length, 1)
  assert.equal((await tasks.readTasks(rec.id))[0].via, 'graph')
})

test('with nowhere to post it, the work is kept with the meeting, and says why', async () => {
  const rec = await meeting({ status: 'done' })
  await tasks.startTasks(rec.id, [{ text: 'Compare the two vendors' }], { deps: { ask: fakeAsk() } })
  await tasks.drainTasks(5000)
  const [task] = await tasks.readTasks(rec.id)
  assert.equal(task.status, 'kept')
  assert.equal(task.via, null)
  assert.match(task.why, /nobody signed in/)
  assert.equal(task.file, 'task-001.md')
})

test('work that fails is said in the chat, not dropped silently', async () => {
  const rec = await meeting()
  await tasks.startTasks(rec.id, [{ text: 'Plan the offsite' }], { deps: { ask: async () => { throw new Error('the model is down') } } })
  await botCollects(rec.id)                // "on it"
  const sorry = await botCollects(rec.id)
  assert.match(sorry.text, /I couldn’t finish this: Plan the offsite/)
  assert.match(sorry.text, /the model is down/)
  await tasks.drainTasks(5000)
  const [task] = await tasks.readTasks(rec.id)
  assert.equal(task.status, 'failed')
})

test('only chat messages that name the bot are looked at, and not its own', async () => {
  const rec = await meeting({ status: 'done' })
  const looked = []
  const extract = async ({ text }) => { looked.push(text); return { requests: [{ kind: 'task', text: 'Compare A and B' }, { kind: 'note', text: 'Remember C' }] } }
  const started = await tasks.tasksFromChat(rec.id, [
    { from: 'Tom', text: 'can someone share the deck?' },
    { from: 'Buddy', text: 'Buddy is on it' },
    { from: 'Buddy (Guest)', text: '@Buddy draft it again' },
    { from: 'Someone', text: 'Buddy, as asked: Compare A and B\n\nRESULT' },
    { from: 'Priya', text: '@Buddy compare A and B for us' },
  ], { deps: { extract, ask: fakeAsk() } })
  assert.deepEqual(looked, ['Priya: @Buddy compare A and B for us'])
  assert.equal(started.length, 1)
  assert.equal(started[0].requester, 'Priya')
  await tasks.drainTasks(5000)
})

test('a spoken task is started, not written down as a note', async () => {
  process.env.TASKS = 'off'                // so nothing calls a real model
  try {
    const rec = await meeting()
    await pipeline.saveRequests(rec.id, [{ kind: 'task', text: 'Draft the plan', quote: 'a' }, { kind: 'note', text: 'Check the budget', quote: 'b' }], 3)
    assert.deepEqual((await pipeline.readRequested(rec.id)).map(r => r.text), ['Check the budget'])
  } finally {
    delete process.env.TASKS
  }
})

test('the Teams app: work from given material, handed to its own delivery', async () => {
  const seen = []
  let said = null
  await tasks.runTask({ request: 'draft the rollout plan', requester: 'Kartik', context: { notes: '## Decisions\n- Ship Friday', title: 'Weekly sync' },
    deliver: async markdown => { said = markdown }, deps: { ask: fakeAsk(seen) } })
  assert.equal(said, RESULT)
  assert.match(seen[0].prompt, /written to you in the Teams chat by Kartik/)
  assert.match(seen[0].prompt, /The meeting: Weekly sync/)
  assert.match(seen[0].prompt, /- Ship Friday/)
})

test('the outbox over HTTP: the bot collects an item and says it posted it', async () => {
  const rec = await meeting()
  const server = http.createServer(async (req, res) => { if (!await handleBotRequest(req, res)) { res.writeHead(404); res.end() } })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}/api/meetings/bot/${rec.id}/outbox`
  const auth = { Authorization: `Bearer ${rec.token}` }
  try {
    assert.equal((await fetch(base, { headers: { Authorization: 'Bearer wrong' } })).status, 401)
    const offered = tasks.offerToBot(rec.id, 'hello from a task')
    const res = await fetch(base, { headers: auth })
    assert.equal(res.status, 200)
    const item = await res.json()
    assert.equal(item.text, 'hello from a task')
    const ack = await fetch(base, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: item.id, ok: true }) })
    assert.deepEqual(await ack.json(), { ok: true })
    assert.equal(await offered, true)
  } finally {
    server.close()
  }
})

test('the outbox: not collected in time, or not posted, is a no', async () => {
  assert.equal(await tasks.offerToBot('m-none', 'nobody is there', { ms: 20 }), false)
  const offered = tasks.offerToBot('m-x', 'try this')
  const item = await tasks.waitForOutbox('m-x', 100)
  assert.equal(tasks.ackOutbox('another-meeting', item.id, true), false, 'only its own meeting can answer for it')
  tasks.putBack('m-x', item.id)                 // the bot's request dropped
  const again = await tasks.waitForOutbox('m-x', 100)
  assert.equal(again.id, item.id)
  tasks.ackOutbox('m-x', again.id, false)
  assert.equal(await offered, false)
})
