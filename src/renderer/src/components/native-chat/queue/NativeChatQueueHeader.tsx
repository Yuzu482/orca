import { useId, useState, type Ref } from 'react'
import { AlertCircle, ChevronDown, ChevronUp, Play, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import type { QueuedMessagesPendingAction } from './use-structured-agent-session-queued-messages'
import { NativeChatPendingIcon } from './NativeChatPendingIcon'
import { QueuedMessageSendNowIcon } from './NativeChatQueuedMessageSendNow'
import type { QueueBatchMode } from '../../../../../shared/agent-session/view/structured-agent-session-queue-batch'
import {
  queueBatchBlockText,
  type AgentSessionQueueBatchBlock
} from '../../../../../shared/agent-session/requests/agent-session-queued-message-wire'

export function NativeChatQueueHeader({
  foldRef,
  count,
  attentionCaption,
  pause,
  queuePending,
  clearCapable,
  expanded,
  listId,
  onToggle,
  onClearAll,
  onResume,
  sendAll
}: {
  foldRef: Ref<HTMLButtonElement>
  count: number
  attentionCaption: string | null
  pause: { reason: string } | null
  queuePending: QueuedMessagesPendingAction | null
  clearCapable: boolean
  expanded: boolean
  listId: string
  onToggle: () => void
  onClearAll: () => void
  onResume: () => void
  sendAll?: {
    block: AgentSessionQueueBatchBlock | undefined
    mode: QueueBatchMode | undefined
    /** Another queue action is in flight: disabled, with no reason to show. */
    busy: boolean
    onPress: () => void
  }
}): React.JSX.Element {
  const t = useTranslate()
  const reasonId = useId()
  const hasBatchAndPause = Boolean(sendAll && pause)
  const batchPending = queuePending === 'sendAll'
  const batchReason =
    sendAll?.block && !batchPending ? queueBatchBlockText(sendAll.block, t) : undefined
  const state = pause
    ? t('components.native-chat.queuedMessages.paused', 'Paused')
    : t('components.native-chat.queuedMessages.queued', 'Queued')
  // Rows already show how many are queued; only a collapsed list needs the count.
  const batchMode = sendAll?.mode ?? 'send'
  const batchCopy = sendAll ? queueBatchCopy(batchMode, t) : null
  const hasHint = Boolean(batchCopy?.hint)
  // Always controlled: an idle stretch drops any open hint, so it never reopens without a fresh hover or focus.
  const [hintOpen, setHintOpen] = useState(false)
  if (!hasHint && hintOpen) {
    setHintOpen(false)
  }
  const hiddenCount = t('components.native-chat.queuedMessages.queuedCount', '{{count}} queued', {
    count,
    defaultValue_one: '{{count}} queued'
  })
  // One mounted trigger in every mode, so focus stays on the button when the agent finishes.
  const batchButton =
    sendAll && batchCopy ? (
      <Tooltip open={hasHint && hintOpen} onOpenChange={(next) => setHintOpen(hasHint && next)}>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="chat-tool"
            size="xs"
            className={cn('shrink-0 whitespace-nowrap', hasBatchAndPause && 'ml-auto')}
            disabled={Boolean(batchReason) || queuePending !== null || sendAll.busy}
            aria-describedby={batchReason ? reasonId : undefined}
            onClick={sendAll.onPress}
          >
            <NativeChatPendingIcon pending={batchPending} className="size-3">
              <QueuedMessageSendNowIcon action={batchMode} className="size-3" />
            </NativeChatPendingIcon>
            {batchCopy.label}
          </Button>
        </TooltipTrigger>
        {batchCopy.hint ? (
          <TooltipContent side="top" sideOffset={4}>
            {batchCopy.hint}
          </TooltipContent>
        ) : null}
      </Tooltip>
    ) : null
  return (
    <div data-native-chat-dock-pinned>
      <div
        className={cn('flex items-center gap-1 px-1.5', sendAll ? 'min-h-8 flex-wrap py-1' : 'h-8')}
      >
        {count === 0 ? (
          // Only agent mail is waiting, drawn in the transcript: nothing to fold here.
          <span className="flex h-6 min-w-0 flex-1 items-center px-1.5 font-medium text-foreground">
            <span className="truncate">{state}</span>
          </span>
        ) : (
          <button
            ref={foldRef}
            type="button"
            className={cn(
              'group/queue-header flex h-6 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-1.5 text-left outline-none hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring',
              hasBatchAndPause && 'max-w-full min-w-36 @max-xs:basis-full',
              // Too narrow for both: the batch button wraps below rather than clipping the title.
              sendAll && !pause && 'max-w-full min-w-fit'
            )}
            aria-expanded={expanded}
            aria-controls={listId}
            onClick={onToggle}
          >
            <span className="min-w-0 truncate">
              {pause && !expanded ? <span>{state} · </span> : null}
              <span className="font-medium text-foreground group-hover/queue-header:text-accent-foreground">
                {expanded ? state : hiddenCount}
              </span>
            </span>
            {expanded ? (
              <ChevronUp className="size-3 shrink-0" aria-hidden />
            ) : (
              <ChevronDown className="size-3 shrink-0" aria-hidden />
            )}
            {attentionCaption ? (
              <span className="flex min-w-0 items-center gap-1 text-destructive">
                <AlertCircle className="size-3.5 shrink-0" aria-hidden />
                <span className="truncate">{attentionCaption}</span>
              </span>
            ) : null}
          </button>
        )}
        {batchButton}
        {pause ? (
          <>
            {/* Each greys during the other: a Resume would send the cards a Clear is deleting. */}
            <Button
              type="button"
              variant="chat-tool"
              size="xs"
              disabled={!clearCapable || queuePending !== null}
              onClick={onClearAll}
            >
              <NativeChatPendingIcon pending={queuePending === 'clear'} className="size-3">
                <Trash2 className="size-3" />
              </NativeChatPendingIcon>
              {t('components.native-chat.queuedMessages.clearAll', 'Clear all')}
            </Button>
            <Button
              type="button"
              variant="default"
              size="xs"
              disabled={queuePending !== null}
              onClick={onResume}
            >
              <NativeChatPendingIcon pending={queuePending === 'resume'} className="size-3">
                <Play className="size-3" />
              </NativeChatPendingIcon>
              {t('components.native-chat.queuedMessages.resume', 'Resume')}
            </Button>
          </>
        ) : null}
      </div>
      {/* Below the controls, not in their row: a wrapped reason keeps the row's even inset. */}
      {batchReason ? (
        <p id={reasonId} className={cn('px-3 text-xs text-muted-foreground', !expanded && 'pb-1')}>
          {batchReason}
        </p>
      ) : null}
    </div>
  )
}

function queueBatchCopy(
  mode: QueueBatchMode,
  t: ReturnType<typeof useTranslate>
): { label: string; hint: string | null } {
  if (mode === 'steer') {
    return {
      label: t('components.native-chat.queuedMessages.steerAll', 'Steer all'),
      hint: t(
        'components.native-chat.queuedMessages.steerAllHint',
        'Adds the queued messages to the current reply.'
      )
    }
  }
  if (mode === 'interrupt') {
    return {
      label: t('components.native-chat.queuedMessages.interruptAll', 'Interrupt & send all'),
      hint: t(
        'components.native-chat.queuedMessages.interruptAllHint',
        'Stops the current reply and sends the queued messages.'
      )
    }
  }
  return { label: t('components.native-chat.queuedMessages.sendAll', 'Send all'), hint: null }
}
