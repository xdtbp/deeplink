import { useTranslate } from '../../i18n/index.js'
import clsx from 'clsx'
import { memo, useState } from 'react'
import { IconRefreshOutline16, IconWarningOutline16, IconDataOutline16 } from '../base/icons.js'
import {
  IconDislikeFill16,
  IconDislikeLine16,
  IconLikeFill16,
  IconLikeLine16,
  IconShare16,
} from '../base/officialActionIcons.js'
import { describeReply } from '../../services/chat/describe.js'
import { canContinueReply } from '../../services/chat/reply.js'
import { continueReply, regenerateAnswer, setMessageFeedback } from '../../services/chat/store.js'
import { feedbackClientMessage } from '../../services/client/remoteSession.js'
import { isDsSource } from '../../services/client/dsWeb.js'
import { useShareSelection } from '../../services/client/shareSelection.js'
import { writeFeedback } from '../../services/client/feedbackCache.js'
import { showToast } from '../base/toastState.js'
import { stopReadAloud } from '../../services/speech/readAloud.js'
import type { AssistantMessage as AssistantMessageType } from '../../services/chat/types.js'
import { openSettings } from '../settings/settingsDialogState.js'
import { useUiElementVisible } from '../../services/settings.js'
import { IconButton } from '../base/IconButton.js'
import { Button } from '../base/Button.js'
import { Markdown } from '../markdown/Markdown.js'
import { SiteThumbnails } from '../search/SiteLogo.js'
import { toggleSearchPanel, useSearchPanel } from '../search/searchPanelState.js'
import { ReadAloudButton } from './ReadAloudButton.js'
import { CopyButton } from './CopyButton.js'
import { ReplyArea } from './ReplyArea.js'
import { UsageSheet } from './UsageSheet.js'
import { useReplyView } from './useReplyView.js'
import {
  BranchSwitcher,
  type MessageVersions,
  type SelectMessageVersion,
} from './BranchSwitcher.js'
import styles from './AssistantMessage.module.css'

const TOP_UP_URL = 'https://platform.deepseek.com/top_up'

export const AssistantMessage = memo(function AssistantMessage({
  sessionId,
  message,
  isLast,
  streaming,
  busy,
  versions,
  onSelectVersion,
  readOnly = false,
  canRegenerate = true,
  source = 'local',
  turnTokens,
}: {
  sessionId: string
  message: AssistantMessageType
  isLast: boolean
  streaming: boolean
  busy: boolean
  versions: MessageVersions
  onSelectVersion: SelectMessageVersion
  /** 远端会话只读：隐藏编辑与继续生成；版本切换和重新生成按来源能力开放 */
  readOnly?: boolean
  /** 该来源是否支持重新生成（本地 / 本地 DS / 中继都支持，见 store.regenerateAnswer） */
  canRegenerate?: boolean
  /** 当前会话的数据源；DS 账号才提供分享与反馈 */
  source?: string
  /** 本轮累计 token 差值（官方未给分项时的兜底） */
  turnTokens?: number
}) {
  const t = useTranslate()
  const view = useReplyView(message, streaming)
  const panelEntry = useSearchPanel((state) => state.entry)
  const notice = streaming ? null : describeReply(message)
  // 安全拒绝：已下发的思考与正文按协议丢弃，只显示模板答复。
  const refused = message.stopReason === 'refusal'
  const answer = refused ? null : view.answer
  const responseText = [answer?.text, notice?.presentation === 'response' ? notice.text : null]
    .filter(Boolean)
    .join('\n\n')
  const copyText = responseText || notice?.text
  const notes = message.blocks.filter(
    (block): block is Extract<(typeof message.blocks)[number], { type: 'note' }> =>
      block.type === 'note' && Boolean(block.text.trim())
  )
  const canDsActions = isDsSource(source) && Boolean(message.remoteMessageId)
  const canShare = canDsActions || !source || source === 'local'
  const shareMode = useShareSelection(
    (state) => state.active && state.sessionId === sessionId
  )
  const shareSelected = useShareSelection((state) => state.selected.has(message.id))
  const [feedbackBusy, setFeedbackBusy] = useState(false)
  const [usageOpen, setUsageOpen] = useState(false)
  const [usageAnchor, setUsageAnchor] = useState<HTMLElement | null>(null)
  const showLike = useUiElementVisible('like')
  const showDislike = useUiElementVisible('dislike')
  const showUsage = useUiElementVisible('usage')
  const showReadAloud = useUiElementVisible('readAloud')
  const showShare = useUiElementVisible('share')
  const showRegenerate = useUiElementVisible('regenerate')

  const toggleFeedback = async (type: 'like' | 'dislike') => {
    const remoteId = message.remoteMessageId
    if (!remoteId || !canDsActions || feedbackBusy) {
      return
    }
    const next = message.feedback === type ? undefined : type
    setMessageFeedback(sessionId, message.id, next)
    setFeedbackBusy(true)
    try {
      await feedbackClientMessage(source, sessionId, remoteId, next ?? null)
      writeFeedback(source, sessionId, remoteId, next)
    } catch {
      setMessageFeedback(sessionId, message.id, message.feedback)
      showToast({ key: 'feedbackFailed', type: 'error' })
    } finally {
      setFeedbackBusy(false)
    }
  }

  const share = () => {
    if (!canShare) {
      return
    }
    useShareSelection.getState().open({
      source,
      sessionId,
      messageId: message.id,
    })
  }
  const waiting = streaming && view.steps.length === 0 && !view.answer && !message.thinking
  const summaryEntry = `${message.id}-summary`
  return (
    <div
      className={clsx(
        styles.message,
        shareMode && styles.shareMode,
        shareMode && shareSelected && styles.shareSelected
      )}
      data-message-id={message.id}
      onClickCapture={
        shareMode
          ? (event) => {
              event.preventDefault()
              event.stopPropagation()
              useShareSelection.getState().toggle(message.id)
            }
          : undefined
      }
    >
      {refused ? null : (
        <ReplyArea
          message={message}
          view={view}
          streaming={streaming}
          hasResponse={!!responseText}
        />
      )}
      {answer ? (
        <Markdown
          className="ds-assistant-message-main-content"
          content={answer.markdown}
          loading={streaming}
          cacheKey={message.id}
          disableLink={false}
          sources={view.sources}
        />
      ) : null}
      {waiting ? (
        <div className={styles.waiting}>
          {[0, 1, 2].map((index) => (
            <span key={index} className={styles.waitingDot} />
          ))}
        </div>
      ) : null}
      {notice?.presentation === 'response' ? (
        <Markdown
          className="ds-assistant-message-main-content"
          content={notice.text}
          loading={false}
          cacheKey={`${message.id}-template`}
          disableLink={false}
        />
      ) : notice ? (
        <div className={styles.notice}>
          <IconWarningOutline16 />
          <span>
            {notice.text}
            {notice.action === 'apiKey' ? (
              <>
                {' '}
                <button
                  type="button"
                  className={styles.noticeAction}
                  onClick={() => openSettings('data')}
                >
                  {t('changeApiKey')}
                </button>
              </>
            ) : null}
            {notice.action === 'topUp' ? (
              <>
                {' '}
                <a
                  className={styles.noticeAction}
                  href={TOP_UP_URL}
                  target="_blank"
                  rel="noreferrer"
                >
                  {t('topUp')}
                </a>
              </>
            ) : null}
          </span>
        </div>
      ) : null}
      {!streaming && !refused && view.searchResults.length > 0 ? (
        <div
          className={clsx(styles.summary, panelEntry === summaryEntry && styles.summaryActive)}
          data-ds-source-summary=""
          onClick={() => toggleSearchPanel(summaryEntry, view.searchResults)}
        >
          <SiteThumbnails sources={view.searchResults} />
          <span>
            {t(
              view.searchResults.length === 1 ? 'messageSearchSummary' : 'messageSearchSummaries',
              { count: view.searchResults.length }
            )}
          </span>
        </div>
      ) : null}
      {notes.map((note, index) => (
        <div
          key={`note-${index}`}
          className={clsx(
            styles.note,
            String(note.style ?? '').toLowerCase() === 'warning' && styles.noteWarning
          )}
          role="note"
        >
          <IconWarningOutline16 />
          <span>{note.text}</span>
        </div>
      ))}
      {shareMode ? null : (
        <div
          className={clsx(styles.bottom, streaming && styles.bottomPlaceholder)}
          aria-hidden={streaming}
        >
          <div className={clsx(styles.actions, isLast && styles.alwaysShow)}>
            {copyText ? <CopyButton text={copyText} /> : null}
            {canDsActions && showLike ? (
              <IconButton
                icon={message.feedback === 'like' ? <IconLikeFill16 /> : <IconLikeLine16 />}
                tooltip={t('feedbackLike')}
                tooltipPlacement="bottom"
                disabled={feedbackBusy}
                className={message.feedback === 'like' ? styles.feedbackActive : undefined}
                onClick={() => void toggleFeedback('like')}
              />
            ) : null}
            {canDsActions && showDislike ? (
              <IconButton
                icon={
                  message.feedback === 'dislike' ? <IconDislikeFill16 /> : <IconDislikeLine16 />
                }
                tooltip={t('feedbackDislike')}
                tooltipPlacement="bottom"
                disabled={feedbackBusy}
                className={message.feedback === 'dislike' ? styles.feedbackActive : undefined}
                onClick={() => void toggleFeedback('dislike')}
              />
            ) : null}
            {responseText && !refused && showReadAloud ? (
              <ReadAloudButton messageId={message.id} text={responseText} />
            ) : null}
            {canShare && showShare ? (
              <IconButton
                icon={<IconShare16 />}
                tooltip={t('shareSession')}
                tooltipPlacement="bottom"
                onClick={() => void share()}
              />
            ) : null}
            {showUsage && (message.usage || message.usageBreakdown || turnTokens) ? (
              <IconButton
                icon={<IconDataOutline16 />}
                tooltip={t('usageTitle')}
                tooltipPlacement="bottom"
                onClick={(event) => {
                  setUsageAnchor(event.currentTarget)
                  setUsageOpen(true)
                }}
              />
            ) : null}
            {canRegenerate && showRegenerate ? (
              <span className={styles.actionRight}>
                <IconButton
                  icon={<IconRefreshOutline16 />}
                  tooltip={t('regenerate')}
                  tooltipPlacement="bottom"
                  disabled={busy || refused}
                  onClick={() => {
                    stopReadAloud()
                    // 选路在 store 里做：本地 / 本地 DS / 中继各自走自己的通道
                    regenerateAnswer(sessionId, message.id)
                  }}
                />
              </span>
            ) : null}
          </div>
          {!(readOnly && !message.remoteMessageId) && versions.ids.length > 1 ? (
            <div className={styles.branchRow}>
              <BranchSwitcher versions={versions} disabled={busy} onSelect={onSelectVersion} />
            </div>
          ) : null}
          {!readOnly && isLast && canContinueReply(message) ? (
            <Button
              variant="outlined"
              size="s"
              className={styles.continueButton}
              disabled={busy}
              onClick={() => {
                stopReadAloud()
                continueReply(sessionId, message.id)
              }}
            >
              {t('continueGenerating')}
            </Button>
          ) : null}
        </div>
      )}
      {usageOpen ? (
        <UsageSheet
          message={message}
          turnTokens={turnTokens}
          anchor={usageAnchor}
          onClose={() => {
            setUsageOpen(false)
            setUsageAnchor(null)
          }}
        />
      ) : null}
    </div>
  )
})
