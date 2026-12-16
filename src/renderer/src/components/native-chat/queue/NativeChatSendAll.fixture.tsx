import { useState } from 'react'
import { defineFixture } from '../../../component-fixtures/component-fixture'
import { nativeChatAppearanceStyle } from '../appearance/native-chat-appearance-style'
import { NativeChatComposer } from '../composer/NativeChatComposer'
import { NativeChatDock } from '../pane/dock/NativeChatDock'
import type { QueueBatchControl } from '../../../../../shared/agent-session/view/structured-agent-session-queue-batch'
import { NativeChatComposerTrayStack } from '../composer/tray/NativeChatComposerTrayStack'
import { NativeChatComposerTabStrip } from '../composer/controls/NativeChatComposerTabStrip'
import type { StructuredAgentSessionQueuedMessagesController } from './use-structured-agent-session-queued-messages'
import { NativeChatQueuedMessageList } from './NativeChatQueuedMessageList'

const notes = [
  'Check the export on a narrow screen.',
  'Verify that the CSV keeps its column order.',
  'Include an example with a missing value.'
]

function Queue({
  count,
  paused,
  block,
  mode,
  sibling
}: {
  count: number
  paused?: boolean
  block?: QueueBatchControl['block']
  mode?: QueueBatchControl['mode']
  /** Another tray above the queue, to compare their top insets. */
  sibling?: boolean
}) {
  const [sent, setSent] = useState(false)
  const cards: StructuredAgentSessionQueuedMessagesController['cards'] = sent
    ? []
    : Array.from({ length: count }, (_, index) => ({
        messageId: `message-${index}`,
        position: index,
        text: notes[index] ?? `Check sample record ${index + 1}.`,
        state: 'waiting',
        hold: paused ? 'queue-paused' : 'turn'
      }))
  const queue: StructuredAgentSessionQueuedMessagesController = {
    cards,
    pause: paused && !sent ? { reason: 'stopped' } : null,
    queueCapable: true,
    clearCapable: true,
    queuePending: null,
    pending: () => null,
    resume: async () => true,
    clear: async () => true,
    steer: async () => {},
    remove: async () => {},
    edit: async () => {},
    editCapable: true,
    editor: undefined,
    steerHead: undefined,
    holds: () => false,
    agentMail: [],
    agentMailEditable: () => false,
    mailLeads: false,
    isWorking: block === 'working' || (mode !== undefined && mode !== 'send'),
    ...(mode === 'interrupt' ? { steerInterrupts: true } : {}),
    stopping: false,
    ...(cards.length >= 2
      ? {
          sendAll: {
            block,
            mode,
            busy: false,
            send: async () => {
              setSent(true)
              return true
            }
          }
        }
      : {})
  }
  return (
    <div
      data-native-chat-root="true"
      className="native-chat-appearance flex h-96 flex-col bg-chat-pane"
      style={nativeChatAppearanceStyle({})}
    >
      <div className="scrollbar-sleek flex flex-1 flex-col justify-end gap-2 overflow-auto p-4 text-sm text-chat-foreground">
        {sent ? (
          <div className="self-end rounded-lg bg-muted p-3">
            {notes.slice(0, count).map((note, index) => (
              <p className="my-2" key={note}>
                <strong>Queued #{index + 1}</strong>
                <br />
                {note}
              </p>
            ))}
          </div>
        ) : (
          <p>The export is ready for a final check.</p>
        )}
      </div>
      <NativeChatDock>
        <NativeChatComposerTrayStack>
          {sibling ? (
            <NativeChatComposerTabStrip>
              <span className="flex h-6 items-center font-medium text-foreground">Goal</span>
            </NativeChatComposerTabStrip>
          ) : null}
          <NativeChatQueuedMessageList controller={queue} chatWorktreeId={null} />
        </NativeChatComposerTrayStack>
        <NativeChatComposer
          terminalTabId="send-all-fixture"
          paneKey="send-all-fixture"
          targetPtyId="send-all-fixture"
          agent="codex"
        />
      </NativeChatDock>
    </div>
  )
}

export const empty = defineFixture({ width: 320, render: () => <Queue count={0} /> })
export const single = defineFixture({ width: 320, render: () => <Queue count={1} /> })
export const idle = defineFixture({ width: 320, render: () => <Queue count={2} /> })
export const paused = defineFixture({ width: 320, render: () => <Queue count={51} paused /> })
export const folded = defineFixture({
  width: 320,
  render: () => <Queue count={51} paused />,
  interact: (frame) => frame.querySelector<HTMLButtonElement>('button[aria-controls]')?.click()
})
export const busy = defineFixture({ width: 320, render: () => <Queue count={2} block="working" /> })
export const incompatible = defineFixture({
  width: 320,
  render: () => <Queue count={2} paused block="settings" />
})
export const sent = defineFixture({
  width: 320,
  render: () => <Queue count={3} paused />,
  interact: (frame) =>
    [...frame.querySelectorAll('button')]
      .find((button) => button.textContent === 'Send all')
      ?.click()
})

const fold = (frame: HTMLElement) =>
  frame.querySelector<HTMLButtonElement>('button[aria-controls]')?.click()
const steer = () => <Queue count={2} mode="steer" />
const interrupt = () => <Queue count={2} mode="interrupt" />
const olderHost = () => <Queue count={2} block="working" />

export const idle575 = defineFixture({ width: 575, render: () => <Queue count={2} /> })
export const idle288 = defineFixture({ width: 288, render: () => <Queue count={2} /> })
export const steer575 = defineFixture({ width: 575, render: steer })
export const steer320 = defineFixture({ width: 320, render: steer })
export const steer288 = defineFixture({ width: 288, render: steer })
export const interrupt575 = defineFixture({ width: 575, render: interrupt })
export const interrupt320 = defineFixture({ width: 320, render: interrupt })
export const interrupt288 = defineFixture({ width: 288, render: interrupt })
export const olderHost575 = defineFixture({ width: 575, render: olderHost })
export const olderHost288 = defineFixture({ width: 288, render: olderHost })
export const olderHostFolded575 = defineFixture({ width: 575, render: olderHost, interact: fold })
export const olderHostFolded320 = defineFixture({ width: 320, render: olderHost, interact: fold })
export const olderHostFolded288 = defineFixture({ width: 288, render: olderHost, interact: fold })
export const inset = defineFixture({
  width: 575,
  render: () => <Queue count={2} block="working" sibling />
})
