import test from 'node:test'
import assert from 'node:assert/strict'
import { toldToLeave } from './chat.js'

test('only being told to go counts as being told to go', () => {
  for (const yes of ['Buddy, leave', 'buddy please leave the meeting', 'Buddy, you can leave now.', 'You can leave the call, Buddy', 'Notetaker stop recording', 'Buddy leave please!']) {
    assert.equal(toldToLeave(yes, 'Buddy'), true, yes)
  }
  for (const no of ['Buddy, leave a note for Sam', 'Buddy, don’t leave', 'Buddy please do not stop recording', 'I have to leave now', 'Buddy, when does Sam leave?',
    'Buddy, note that Sam will leave the company', 'Sam, leave the meeting', 'Buddy, recap please']) {
    assert.equal(toldToLeave(no, 'Buddy'), false, no)
  }
})
