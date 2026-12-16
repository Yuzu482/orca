import { expect, it } from 'vitest'
import type { AgentSessionQueuedMessage } from '../requests/agent-session-queued-message-wire'
import { projectQueuedMessageCards } from './structured-agent-session-queued-cards'
import {
  queueBatchClientBlock,
  queueBatchLive,
  queueBatchOffer
} from './structured-agent-session-queue-batch'

function queue(
  extra: Partial<AgentSessionQueuedMessage>[] = [{}, {}]
): AgentSessionQueuedMessage[] {
  return extra.map((fields, position) => ({
    messageId: `m${position}`,
    position,
    state: 'waiting',
    batchRevision: 'rev-1',
    body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: `note ${position}` }] },
    ...fields
  }))
}

function offer(
  chatAgent: string,
  options: {
    live: boolean
    turnId?: string | null
    queueSendsNext?: boolean
    steering?: 'steer' | 'interrupt' | null
    messages?: AgentSessionQueuedMessage[]
  }
) {
  const messages = options.messages ?? queue()
  const cards = projectQueuedMessageCards(messages, [], { chatAgent, agentWorking: true })
  const live = queueBatchLive(
    options.live,
    options.turnId === undefined ? 'turn-7' : options.turnId,
    options.queueSendsNext ?? false,
    options.steering === null ? undefined : (options.steering ?? 'steer')
  )
  // The agent is working: only a live target lifts the wait.
  return shape(queueBatchOffer(messages, cards, queueBatchClientBlock({ working: !live }), live))
}

/** The offer as the person sees it and the payload a press would send. */
function shape(offer: ReturnType<typeof queueBatchOffer>) {
  return offer.block ? { block: offer.block } : { batch: offer.buildBatch(), mode: offer.mode }
}

it('sends idle, joins a running turn as steer or interrupt, and keeps older hosts waiting', () => {
  const idleMessages = queue()
  const idleCards = projectQueuedMessageCards(idleMessages, [], { chatAgent: 'claude' })
  expect(shape(queueBatchOffer(idleMessages, idleCards, undefined))).toEqual({
    batch: { revision: 'rev-1', messageIds: ['m0', 'm1'] },
    mode: 'send'
  })

  expect(offer('claude', { live: true })).toEqual({
    batch: { liveTurnId: 'turn-7', revision: 'rev-1', messageIds: ['m0', 'm1'] },
    mode: 'steer'
  })
  expect(offer('gemini', { live: true, steering: 'interrupt' })).toEqual({
    batch: { liveTurnId: 'turn-7', revision: 'rev-1', messageIds: ['m0', 'm1'] },
    mode: 'interrupt'
  })
  // Hermes steers plain text with its command; an image in any card interrupts instead.
  expect(offer('hermes', { live: true }).mode).toBe('steer')
  const image = { type: 'image-ref' as const, path: 'photo.png' }
  const hermesImage = queue([
    {},
    { body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'see' }, image] } }
  ])
  expect(offer('hermes', { live: true, messages: hermesImage })).toEqual({
    batch: { liveTurnId: 'turn-7', revision: 'rev-1', messageIds: ['m0', 'm1'] },
    mode: 'interrupt'
  })

  // An older host, a command turn, or the queue about to drain on its own never sends a live target.
  for (const stale of [
    offer('claude', { live: false }),
    offer('claude', { live: true, turnId: 'compact:turn-7' }),
    offer('claude', { live: true, turnId: null }),
    offer('claude', { live: true, queueSendsNext: true }),
    // Steering not reported yet: never promise Steer all to an agent that may only interrupt.
    offer('gemini', { live: true, steering: null })
  ]) {
    expect(stale).toEqual({ block: 'working' })
  }
})

it('blocks a live batch holding another agent pick, while stronger blockers still win', () => {
  const picked = queue([{}, { targetAgent: 'codex' }])
  expect(offer('claude', { live: true, messages: picked })).toEqual({ block: 'settings' })
  expect(offer('claude', { live: true, messages: queue([{}, { paused: true }]) })).toEqual({
    block: 'held'
  })
  const cards = projectQueuedMessageCards(picked, [], { chatAgent: 'claude', agentWorking: true })
  const live = queueBatchLive(true, 'turn-7', false, 'steer')
  expect(queueBatchOffer(picked, cards, queueBatchClientBlock({ stopping: true }), live)).toEqual({
    block: 'stopping'
  })
})
