import { expect, it } from 'vitest'
import type { AgentSessionQueuedMessage } from '../requests/agent-session-queued-message-wire'
import {
  projectQueuedMessageCards,
  type QueuedMessageCard
} from './structured-agent-session-queued-cards'
import { createQueueBatchOffer, queueBatchLive } from './structured-agent-session-queue-batch'

// Guards PR_NUMBER: a streamed reply re-renders the queue every token, so Send all's offer must not re-walk the cards.
it('walks the displayed cards once per changed input and never per unchanged streamed update', () => {
  const messages: AgentSessionQueuedMessage[] = Array.from({ length: 51 }, (_, position) => ({
    messageId: `m${position}`,
    position,
    state: 'waiting',
    batchRevision: 'rev-1',
    body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: `note ${position}` }] }
  }))
  let cardReads = 0
  const cards = new Proxy(
    projectQueuedMessageCards(messages, [], { chatAgent: 'hermes', agentWorking: true }),
    {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) {
          cardReads += 1
        }
        return Reflect.get(target, key, receiver)
      }
    }
  ) as readonly QueuedMessageCard[]
  const offer = createQueueBatchOffer()
  // Each render derives a fresh live target object from the same scalar turn.
  const render = (turnId: string) =>
    offer(messages, cards, undefined, queueBatchLive(true, turnId, false, false))

  const first = render('turn-1')
  expect(first.mode).toBe('steer')
  expect(cardReads).toBe(51)

  cardReads = 0
  for (let update = 0; update < 100; update += 1) {
    expect(render('turn-1')).toBe(first)
  }
  expect(cardReads).toBe(0)

  const next = render('turn-2')
  expect(next.batch?.liveTurnId).toBe('turn-2')
  expect(cardReads).toBe(51)
})
