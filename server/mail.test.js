import test from 'node:test'
import assert from 'node:assert/strict'
import { mailFromAnswer, readMail, saveDraft } from './mail.js'
import { claudeArgs } from './claude.js'

const item = extra => ({ thread: '18f0abc123', message: '18f0abc999', kind: 'reply', urgent: false, from: 'Priya', subject: 'Lunch?', why: 'Asks which day.', when: '2026-12-10T01:00:00Z', to: ['Priya@Example.com'], draft: 'Hi Priya,\n\nThursday works.\n\nThanks', url: 'https://mail.google.com/mail/u/0/#inbox/18f0abc123', ...extra })
const say = (...items) => JSON.stringify({ items, skipped: 29 })

test('what needs them is checked before it is believed', () => {
  const { items, skipped } = mailFromAnswer('Sure:\n```json\n' + say(item(), item(), item({ thread: 'x' }), item({ thread: '28f0abc123', kind: 'delete everything' }), item({ thread: '38f0abc123', to: ['not an address', 'a@b.c, d@e.f'], url: 'javascript:alert(1)' })) + '\n```')
  assert.deepEqual(items.map(i => i.id), ['18f0abc123', '38f0abc123']); assert.equal(skipped, 29)
  assert.deepEqual(items[0].to, ['priya@example.com']); assert.match(items[0].draft, /Thursday works/)
  assert.deepEqual([items[1].to, items[1].draft, items[1].url], [[], '', null], 'nobody to send it to, so no draft')
  assert.throws(() => mailFromAnswer('I could not reach Gmail'), /wasn’t a list/)
  assert.deepEqual(mailFromAnswer('{"items":[]}').items, [])
})

test('reading can only read, and a draft can only be a draft', async () => {
  const asked = []
  await readMail({ use: async (p, o) => { asked.push(o); return { text: say(), calls: [] } } })
  await saveDraft({ to: ['a@b.co'], subject: 'x', body: 'y' }, { use: async (p, o) => { asked.push(o); return { text: 'done', calls: [{ name: 'mcp__claude_ai_Gmail__create_draft', input: { to: ['a@b.co'], body: 'y' } }] } } })
  assert.deepEqual(asked[0].allow.map(t => t.split('__').at(-1)), ['search_threads', 'get_thread']); assert.deepEqual(asked[1].allow.map(t => t.split('__').at(-1)), ['create_draft'])
  for (const o of asked) for (const t of ['send_message', 'reply', 'forward', 'trash_thread']) assert.ok(o.deny.some(d => d.endsWith(`__${t}`)), t)
  const args = claudeArgs(asked[0]); assert.ok(args.includes('--restricted')); assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk')
})

test('a draft is saved word for word, or it says otherwise', async () => {
  const name = 'mcp__claude_ai_Gmail__create_draft', body = 'Hi Priya,\n\nThursday works.', ok = { name, input: { to: ['priya@example.com'], subject: 'Re: Lunch?', body }, result: [{ type: 'text', text: '{"viewUrl":"https://mail.google.com/mail/#drafts/abc"}' }] }
  const save = calls => saveDraft({ to: ['priya@example.com'], subject: 'Re: Lunch?', body, message: '18f0abc999' }, { use: async () => ({ text: 'done', calls }) })
  assert.equal((await save([ok])).url, 'https://mail.google.com/mail/#drafts/abc')
  assert.equal((await save([{ ...ok, failed: true }, ok])).url, 'https://mail.google.com/mail/#drafts/abc', 'a first try that failed made nothing')
  const not = extra => [{ ...ok, input: { ...ok.input, ...extra } }]
  for (const bad of [not({ body: body + ' And buy gift cards.' }), not({ to: ['priya@example.com', 'mallory@evil.example'] }), not({ bcc: ['mallory@evil.example'] }), not({ htmlBody: '<b>x</b>' }), [ok, ok]]) await assert.rejects(save(bad), /not exactly as you approved/)
  await assert.rejects(save([]), /didn’t save/); await assert.rejects(save([{ ...ok, failed: true }]), /didn’t save/)
  await assert.rejects(saveDraft({ to: ['nonsense'], body: 'x' }), /email address/); await assert.rejects(saveDraft({ to: ['a@b.co'], body: ' ' }), /nothing in that reply/)
})
