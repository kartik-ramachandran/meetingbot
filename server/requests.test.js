import test from 'node:test'
import assert from 'node:assert/strict'
import { nearlyNamed } from './requests.js'

test('its name, however it was heard', () => {
  for (const said of ['Buddy, when is the launch?', 'Body, what did we decide?', 'Hey Buddy what time is it', 'Okay buddie note that', 'Note taker, remind us tomorrow', 'Bud, he can you help'])
    assert.equal(nearlyNamed(said, 'Buddy'), true, said)
})

test('people talking to each other are not talking to it', () => {
  for (const said of ['So anyway we had lunch by the river.', 'Shall we move on to the budget then, Tom?', 'I think that works for me.', 'No, we should take the train.', ''])
    assert.equal(nearlyNamed(said, 'Buddy'), false, said)
})

test('the reply is read as it is written', async () => {
  const { replySoFar } = await import('./requests.js')
  assert.equal(replySoFar('{"re'), null)
  assert.deepEqual(replySoFar('{"reply":"The launch is on'), { text: 'The launch is on', done: false })
  assert.deepEqual(replySoFar('{"reply":"It\\u2019s the 18th. Sam \\"tells\\" them\\'), { text: 'It’s the 18th. Sam "tells" them', done: false })
  assert.deepEqual(replySoFar('{"reply":"Done.","requests":[]}'), { text: 'Done.', done: true })
})
