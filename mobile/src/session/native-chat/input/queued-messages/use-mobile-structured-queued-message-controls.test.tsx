import { createElement } from 'react'
import { act, create } from 'react-test-renderer'
import { afterEach, expect, it, vi } from 'vitest'
import type { AgentSessionQueuedMessage } from '../../../../../../src/shared/agent-session/requests/agent-session-queued-message-wire'
import { structuredAgentSessionHostSupport } from '../../agent-session/mobile-structured-agent-session-host-support'
import { useMobileStructuredQueuedMessageControls } from './use-mobile-structured-queued-message-controls'

vi.mock('../../../../host-update-notice/HostUpdateNotice', () => ({
  useHostUpdateToast: () => ({ message: 'Update host' })
}))
vi.mock('./use-mobile-structured-queued-edit', () => ({
  useMobileStructuredQueuedEdit: () => ({ begin: async () => false, editor: undefined })
}))
vi.mock(
  '../../transcript/agent-messages/use-mobile-waiting-agent-mail-arrival-announcement',
  () => ({
    useMobileWaitingAgentMailArrivalAnnouncement: () => {}
  })
)

type Args = Parameters<typeof useMobileStructuredQueuedMessageControls>[0]
type Mounted = {
  update: (element: ReturnType<typeof createElement>) => void
  unmount: () => void
}
let view: Mounted | undefined
let controls: ReturnType<typeof useMobileStructuredQueuedMessageControls> | undefined

function Queue(args: Args): null {
  controls = useMobileStructuredQueuedMessageControls(args)
  return null
}

async function show(args: Args) {
  await act(async () => {
    const element = createElement(Queue, args)
    if (view) {
      view.update(element)
    } else {
      view = create(element)
    }
  })
  return controls!
}

afterEach(() => {
  act(() => view?.unmount())
  view = undefined
})

it('sends the paused online queue using host capability, membership and one retry identity', async () => {
  const messages: AgentSessionQueuedMessage[] = ['first', 'second'].map((messageId, position) => ({
    messageId,
    position,
    state: 'waiting',
    body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: messageId }] },
    ...(position === 0 ? { batchRevision: 'phone-snapshot' } : {})
  }))
  const sent: { batch: unknown; operationId: string | undefined }[] = []
  const args: Args = {
    sessionKey: 'paired-chat',
    sessionId: 'chat',
    client: null,
    chatActive: true,
    enabled: true,
    editCapable: false,
    transcriptShown: false,
    queueCurrent: true,
    queuedMessages: messages,
    queuePause: { reason: 'stopped' },
    submissions: [],
    appendComposerText: undefined,
    onSendError: () => {},
    mutate: async (method, fingerprintMethod, fields, _show, operationId) => {
      expect(method).toBe('agentSession.queuedMessagesSendAll')
      expect(fingerprintMethod).toBe(method)
      sent.push({ batch: fields.batch, operationId })
      return { status: 'unknown' }
    }
  }
  const older = structuredAgentSessionHostSupport([])
  const newer = structuredAgentSessionHostSupport(['agent-session.queue-batch.v1'])
  expect((await show({ ...args, batchCapable: older.queueBatch })).sendAll).toBeUndefined()
  expect(
    (await show({ ...args, batchCapable: newer.queueBatch, batchWorking: true })).sendAll?.block
  ).toBe('working')
  const active = { ...args, batchCapable: newer.queueBatch }
  const paused = await show(active)
  expect(paused.sendAll?.block).toBeUndefined()
  const blocked = await show({
    ...active,
    queuedMessages: [{ ...messages[0]!, batchBlock: 'settings' }, messages[1]!]
  })
  expect(blocked.cards).toBe(paused.cards)
  expect(blocked.sendAll?.block).toBe('settings')
  const reopened = await show(active)
  expect(await reopened.sendAll?.send()).toBe(false)
  expect(await reopened.sendAll?.send()).toBe(false)
  expect(sent).toHaveLength(2)
  expect(sent[0]).toEqual({
    batch: { revision: 'phone-snapshot', messageIds: ['first', 'second'] },
    operationId: expect.any(String)
  })
  expect(sent[1]).toEqual(sent[0])
  expect(controls?.cards.map(({ messageId }) => messageId)).toEqual(['first', 'second'])
})

it('joins the running turn only on a live host, as steer or interrupt, without re-walking unchanged cards', async () => {
  const text = (messageId: string) => ({
    kind: 'message' as const,
    role: 'user' as const,
    blocks: [{ type: 'text' as const, text: messageId }]
  })
  const messages: AgentSessionQueuedMessage[] = ['first', 'second'].map((messageId, position) => ({
    messageId,
    position,
    state: 'waiting',
    body: text(messageId),
    ...(position === 0 ? { batchRevision: 'rev' } : {})
  }))
  const withImage: AgentSessionQueuedMessage[] = [
    { ...messages[0]!, batchRevision: 'rev-image' },
    {
      ...messages[1]!,
      body: {
        ...text('second'),
        blocks: [...text('second').blocks, { type: 'image-ref', path: 'a.png' }]
      }
    }
  ]
  const sent: unknown[] = []
  const live = structuredAgentSessionHostSupport([
    'agent-session.queue-batch.v1',
    'agent-session.queue-batch-live.v1'
  ])
  expect(live.queueBatchLive).toBe(true)
  const args: Args = {
    sessionKey: 'paired-chat',
    sessionId: 'chat',
    client: null,
    chatActive: true,
    enabled: true,
    editCapable: false,
    transcriptShown: false,
    queueCurrent: true,
    queuedMessages: messages,
    queuePause: null,
    submissions: [],
    appendComposerText: undefined,
    onSendError: () => {},
    batchCapable: true,
    batchLiveCapable: live.queueBatchLive,
    batchWorking: true,
    agentWorking: true,
    chatAgent: 'claude',
    mutate: async (_method, _fingerprint, fields) => {
      sent.push(fields.batch)
      return { status: 'rejected' }
    }
  }
  // Each streamed render hands over a fresh turn object for the same running turn.
  const turn = (fields: Partial<NonNullable<Args['batchTurn']>> = {}) => ({
    turnId: 'turn-7',
    queueSendsNext: false,
    sending: false,
    ...fields
  })
  const batch = (liveTurnId?: string) => ({
    ...(liveTurnId ? { liveTurnId } : {}),
    revision: 'rev',
    messageIds: ['first', 'second']
  })

  const steer = (await show({ ...args, batchTurn: turn() })).sendAll!
  expect([steer.block, steer.mode, steer.busy]).toEqual([undefined, 'steer', false])
  for (let update = 0; update < 20; update += 1) {
    expect((await show({ ...args, batchTurn: turn() })).sendAll?.send).toBe(steer.send)
  }
  await steer.send()
  expect(sent.at(-1)).toEqual(batch('turn-7'))

  const interrupt = (await show({ ...args, batchTurn: turn({ steering: 'queue' }) })).sendAll!
  expect(interrupt.mode).toBe('interrupt')
  await interrupt.send()
  expect(sent.at(-1)).toEqual(batch('turn-7'))

  // Hermes steers plain text with its command; an image in the second card interrupts instead.
  const hermes = { ...args, chatAgent: 'hermes', batchTurn: turn() }
  expect((await show(hermes)).sendAll?.mode).toBe('steer')
  expect((await show({ ...hermes, queuedMessages: withImage })).sendAll?.mode).toBe('interrupt')

  // This phone's own send is out: disabled, with no wait reason.
  const sending = (await show({ ...args, batchTurn: turn({ sending: true }) })).sendAll!
  expect([sending.block, sending.busy]).toEqual([undefined, true])

  // The queue about to drain itself, or an older host, still waits for the agent.
  expect((await show({ ...args, batchTurn: turn({ queueSendsNext: true }) })).sendAll?.block).toBe(
    'working'
  )
  const older = { ...args, batchLiveCapable: false, batchTurn: turn() }
  expect((await show(older)).sendAll?.block).toBe('working')
  const idle = (await show({ ...older, batchWorking: false, agentWorking: false })).sendAll!
  expect(idle.mode).toBe('send')
  await idle.send()
  expect(sent.at(-1)).toEqual(batch())
})
