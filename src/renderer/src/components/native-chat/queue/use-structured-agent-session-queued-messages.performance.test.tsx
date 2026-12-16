// @vitest-environment happy-dom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { AgentSessionQueuedMessage } from '../../../../../shared/agent-session/requests/agent-session-queued-message-wire'
import type { QueuedMessageCard } from '../../../../../shared/agent-session/view/structured-agent-session-queued-cards'
import { resetStructuredAgentSessionSendsForTests } from '../session/structured/delivery/structured-agent-session-message-sender'
import type { StructuredAgentSessionPendingSend } from '../session/structured/delivery/structured-agent-session-pending-sends'
import { useStructuredAgentSessionQueuedMessages } from './use-structured-agent-session-queued-messages'
import type * as QueueBatchView from '../../../../../shared/agent-session/view/structured-agent-session-queue-batch'

type QueueBatchModule = typeof QueueBatchView

vi.mock(
  '@/runtime/native-chat/host-capabilities/structured-agent-session-host-capability',
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    useStructuredAgentSessionHostCapabilityState: () => 'supported'
  })
)

// Counts what the batch offer reads from the cards it is given: their IDs and the payload map.
const counts = { idReads: 0, payloads: 0 }
const wrapped = new WeakMap<object, unknown>()
function counted<T extends object>(value: T, make: () => T): T {
  const known = wrapped.get(value)
  if (known) {
    return known as T
  }
  const proxy = make()
  wrapped.set(value, proxy)
  return proxy
}
function countedCards(cards: readonly QueuedMessageCard[]): readonly QueuedMessageCard[] {
  return counted(
    cards,
    () =>
      new Proxy(cards, {
        get(target, key, receiver) {
          if (key === 'map') {
            counts.payloads += 1
          }
          const value = Reflect.get(target, key, receiver)
          return typeof key === 'string' && /^\d+$/.test(key) && value
            ? counted(
                value as QueuedMessageCard,
                () =>
                  new Proxy(value as QueuedMessageCard, {
                    get(card, field, cardReceiver) {
                      if (field === 'messageId') {
                        counts.idReads += 1
                      }
                      return Reflect.get(card, field, cardReceiver)
                    }
                  })
              )
            : value
        }
      })
  )
}
vi.mock(
  '../../../../../shared/agent-session/view/structured-agent-session-queue-batch',
  async (importOriginal) => {
    const real = await importOriginal<QueueBatchModule>()
    return {
      ...real,
      createQueueBatchOffer: () => {
        const offer = real.createQueueBatchOffer()
        return Object.assign(
          (...args: Parameters<typeof offer>) =>
            offer(args[0], countedCards(args[1]), args[2], args[3]),
          { clear: offer.clear }
        )
      }
    }
  }
)

afterEach(() => {
  resetStructuredAgentSessionSendsForTests()
  cleanup()
})

function queue(count: number, revision: string, from = 0): AgentSessionQueuedMessage[] {
  return Array.from({ length: count }, (_, position) => ({
    messageId: `queued-${from + position}`,
    position,
    state: 'waiting',
    batchRevision: revision,
    body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'note' }] }
  }))
}

type Args = Parameters<typeof useStructuredAgentSessionQueuedMessages>[0]
const dropped: Args['editTransport']['write'] = async () => ({ kind: 'dropped' })
// Stable as a mounted chat's transport keeps them, so only the queue publication changes.
const base: Omit<Args, 'queuedMessages'> = {
  enabled: true,
  batchCurrent: true,
  queuePause: null,
  submissions: [],
  hasPendingPrompt: false,
  isWorking: false,
  steerInterrupts: false,
  stopping: false,
  transcriptShown: true,
  composerScopeKey: undefined,
  editTransport: {
    target: { kind: 'local' },
    sessionId: 'session',
    capable: false,
    write: dropped
  },
  admit: () => null,
  capturePresentation: () => () => true,
  mutate: async () => null
}
function args(queuedMessages: AgentSessionQueuedMessage[], fields: Partial<Args> = {}): Args {
  return { ...base, queuedMessages, ...fields }
}

// Guards #70758: a queue revision landing while a row action holds Send all disabled must not build its payload.
it('builds no Send all payload while a Delete is pending, then sends the current IDs on press', async () => {
  for (const count of [51, 510]) {
    const deleted = Promise.withResolvers<null>()
    const sent: unknown[] = []
    const write: NonNullable<ReturnType<Args['admit']>>['write'] = async (_method, _f, fields) => {
      sent.push(fields.batch)
      return { kind: 'done', value: { clientMessageId: 'batch' } } as never
    }
    const admit: Args['admit'] = () => ({
      target: { kind: 'local' },
      write,
      mutate: (async () => deleted.promise) as never
    })
    const first = queue(count, 'rev-1')
    const view = renderHook(useStructuredAgentSessionQueuedMessages, {
      initialProps: args(first, { admit })
    })
    act(() => {
      void view.result.current.remove('queued-0')
    })
    expect(view.result.current.sendAll?.busy).toBe(true)

    counts.idReads = 0
    counts.payloads = 0
    // Another client reorders the queue while the Delete is out.
    const reordered = queue(count, 'rev-2')
      .toReversed()
      .map((message, position) => ({ ...message, position }))
    view.rerender(args(reordered, { admit }))
    expect(view.result.current.sendAll).toMatchObject({ busy: true, mode: 'send' })
    expect(counts).toEqual({ idReads: 0, payloads: 0 })

    await act(async () => {
      deleted.resolve(null)
      await deleted.promise
    })
    expect(view.result.current.sendAll?.busy).toBe(false)
    expect(counts).toEqual({ idReads: 0, payloads: 0 })
    await act(async () => {
      await view.result.current.sendAll!.send()
    })
    expect(sent).toEqual([
      { revision: 'rev-2', messageIds: reordered.map(({ messageId }) => messageId) }
    ])
    expect(counts).toEqual({ idReads: count, payloads: 1 })
    cleanup()
  }
})

// Guards #70758: a blocker-only publication must not rescan the queue for a send of unknown outcome.
it('reads no queue IDs on a same-revision publication while a send is unconfirmed', () => {
  for (const count of [51, 510]) {
    let queueIdReads = 0
    const messages = queue(count, 'rev-1').map((message) => {
      const { messageId, ...rest } = message
      return Object.defineProperty(rest, 'messageId', {
        enumerable: true,
        get: () => {
          queueIdReads += 1
          return messageId
        }
      }) as AgentSessionQueuedMessage
    })
    const lost: StructuredAgentSessionPendingSend = {
      clientMessageId: 'lost-reply',
      sessionId: 'session',
      body: { blocks: [{ type: 'text', text: 'note' }] } as never,
      previewUris: [],
      queuedAt: 0,
      phase: 'unconfirmed',
      issued: true
    }
    const live: Partial<Args> = {
      isWorking: true,
      turnId: 'turn-1',
      steeringKnown: true,
      sending: [lost]
    }
    const view = renderHook(useStructuredAgentSessionQueuedMessages, {
      initialProps: args(messages, live)
    })
    expect(view.result.current.sendAll?.block).toBe('working')
    // An edit lease opened in another view: same cards and revision, new blocker.
    const publication: AgentSessionQueuedMessage[] = [
      { ...messages[0]!, batchBlock: 'editing' },
      ...messages.slice(1)
    ]
    queueIdReads = 0
    view.rerender(args(publication, live))
    expect(view.result.current.sendAll?.block).toBe('working')
    expect(queueIdReads).toBe(0)
    cleanup()
  }
})
