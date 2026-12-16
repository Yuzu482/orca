import { useContext, type ComponentProps, type ReactNode } from 'react'
import { Pressable, Text, View } from 'react-native'
import { ChevronDown, ChevronUp, CircleStop, CornerDownRight, Send } from 'lucide-react-native'
import { useMobileTranslation } from '../../../../i18n/use-mobile-translation'
import { pressedStyle } from '../../../../theme/mobile-theme'
import type { QueueBatchMode } from '../../../../../../src/shared/agent-session/view/structured-agent-session-queue-batch'
import { MobilePendingButton } from '../../../../components/controls/MobilePendingButton'
import { useThemedStyles } from '../../../../theme/themed-styles'
import { useLargeSystemText } from '../../../../theme/use-large-system-text'
import { useMobileColors } from '../../../../theme/use-mobile-color-scheme'
import { MobileNativeChatQueueAbovePromptContext } from '../../lower-region/mobile-native-chat-lower-region-context'
import {
  QUEUE_ICON_SIZE,
  queuedMessageStylesSheet
} from './mobile-native-chat-queued-message-styles'

export function MobileQueuedCardHeader({
  count,
  paused,
  open,
  foldable,
  attention,
  actions,
  sendAll,
  onToggle
}: {
  count: number
  paused: boolean
  open: boolean
  /** An inline editor, or an empty paused queue, keeps the card as it is. */
  foldable: boolean
  /** A message needs attention, which a folded card says aloud. */
  attention: boolean
  actions: ReactNode
  sendAll?: Pick<
    ComponentProps<typeof MobilePendingButton>,
    'style' | 'pending' | 'disabled' | 'onPress'
  > & {
    /** Absent reads as Send all. */
    mode?: QueueBatchMode
    /** Why Send all is unavailable, shown under the header. */
    reason?: string
  }
  onToggle: () => void
}): React.JSX.Element {
  const styles = useThemedStyles(queuedMessageStylesSheet)
  const colors = useMobileColors()
  const t = useMobileTranslation()
  const largeText = useLargeSystemText()
  const abovePrompt = useContext(MobileNativeChatQueueAbovePromptContext)
  // Above a prompt card, keep the header to one line by omitting a blocked Send all and its reason.
  const shownSendAll = abovePrompt && sendAll?.reason ? undefined : sendAll
  const reason = shownSendAll?.reason
  const mode = shownSendAll?.mode ?? 'send'
  const iconProps = { size: 12, color: colors.textPrimary, strokeWidth: 2 }
  // While the agent works, Send all names what it does to the running reply, as each row's Send now.
  const sendAllButton = shownSendAll ? (
    <MobilePendingButton
      style={shownSendAll.style}
      pending={shownSendAll.pending}
      disabled={shownSendAll.disabled}
      onPress={shownSendAll.onPress}
      label={
        mode === 'steer'
          ? t('chat.queuedMessages.steerAll', 'Steer all')
          : mode === 'interrupt'
            ? t('chat.queuedMessages.interruptAll', 'Interrupt & send all')
            : t('chat.queuedMessages.sendAll', 'Send all')
      }
      accessibilityHint={
        reason ??
        (mode === 'steer'
          ? t('chat.queuedMessages.steerAllHint', 'Adds the queued messages to the current reply.')
          : mode === 'interrupt'
            ? t(
                'chat.queuedMessages.interruptAllHint',
                'Stops the current reply and sends the queued messages.'
              )
            : undefined)
      }
      icon={
        mode === 'steer' ? (
          <CornerDownRight {...iconProps} />
        ) : mode === 'interrupt' ? (
          <CircleStop {...iconProps} />
        ) : (
          paused && <Send {...iconProps} />
        )
      }
      labelStyle={styles.actionLabel}
      spinnerColor={colors.textPrimary}
    />
  ) : null
  const controls =
    sendAllButton || actions ? (
      <>
        {sendAllButton}
        {actions}
      </>
    ) : null
  const stateStyle = [styles.headerLabel, paused && styles.headerLabelPaused, { flexShrink: 1 }]
  const state = paused
    ? t('chat.queuedMessages.pausedState', 'Paused')
    : t('chat.queuedMessages.queuedState', 'Queued')
  const countLabel =
    count === 1
      ? t('chat.queuedMessages.queuedCount_one', '{{count}} queued message', { count })
      : t('chat.queuedMessages.queuedCount_other', '{{count}} queued messages', { count })
  const summary = `${paused ? `${state}, ` : ''}${
    !open && attention
      ? t('chat.queuedMessages.foldNeedsAttention', '{{more}}, a message needs attention', {
          more: countLabel
        })
      : countLabel
  }`
  return (
    <>
      <View testID="queued-header" style={[styles.header, paused && styles.headerPaused]}>
        {/* A polite region, as the app's other notices: React Native has no status role. */}
        {/* Too narrow for both, the actions wrap under the title rather than clip it. */}
        <View style={styles.headerWrap}>
          <Pressable
            testID="queued-fold-toggle"
            disabled={!foldable}
            accessibilityRole={foldable ? 'button' : undefined}
            accessibilityLabel={summary}
            accessibilityState={foldable ? { expanded: open } : undefined}
            // react-native-web maps aria-expanded but not accessibilityState.expanded.
            aria-expanded={foldable ? open : undefined}
            accessibilityLiveRegion="polite"
            style={({ pressed }) => [styles.headerFold, pressed && foldable && pressedStyle]}
            onPress={onToggle}
          >
            <Text numberOfLines={1} style={stateStyle}>
              {state}
            </Text>
            {count > 0 ? (
              <>
                <Text style={styles.headerCount}>·</Text>
                <Text style={styles.headerCount}>{count}</Text>
              </>
            ) : null}
          </Pressable>
          {largeText || !controls ? null : <View style={styles.headerControls}>{controls}</View>}
        </View>
        {foldable ? (
          // The label is the fold's one accessible control; this is its larger target.
          <Pressable
            testID="queued-fold-chevron"
            accessible={false}
            importantForAccessibility="no-hide-descendants"
            accessibilityElementsHidden
            aria-hidden
            style={({ pressed }) => [styles.foldChevron, pressed && pressedStyle]}
            onPress={onToggle}
          >
            {open ? (
              <ChevronDown size={QUEUE_ICON_SIZE} color={colors.textMuted} strokeWidth={2} />
            ) : (
              <ChevronUp size={QUEUE_ICON_SIZE} color={colors.textMuted} strokeWidth={2} />
            )}
          </Pressable>
        ) : null}
      </View>
      {largeText && controls ? (
        <View style={[styles.headerActionsLine, paused && styles.headerPaused]}>{controls}</View>
      ) : null}
      {reason && (
        <Text
          style={[styles.headerNotice, !open && styles.headerNoticeFolded]}
          accessibilityLiveRegion="polite"
        >
          {reason}
        </Text>
      )}
    </>
  )
}
