import { clsx } from '../../utils/clsx.js'
import { memo, useEffect, useRef, type CSSProperties } from 'react'
import { useAdaptiveChatPageMargin, useIsMobile } from '../../app/viewport.js'
import { useTranslate } from '../../i18n/index.js'
import { getVisibleMessages } from '../../services/chat/branches.js'
import { useSources } from '../../services/client/sources.js'
import { useShareSelection } from '../../services/client/shareSelection.js'
import type { Message, Session } from '../../services/chat/types.js'
import { ChatInput } from '../chatInput/ChatInput.js'
import { MessageList } from '../messages/MessageList.js'
import { MobileHeader } from './MobileHeader.js'
import { QuickJumpRail } from './QuickJumpRail.js'
import styles from './SessionView.module.css'

/** 会话页：标题栏（移动端为顶栏）+ 消息列表，输入框吸底 */
export const SessionView = memo(function SessionView({
  session,
  streaming,
}: {
  session: Session
  streaming: boolean
}) {
  const t = useTranslate()
  const isMobile = useIsMobile()
  /** 中继 / DS 账号：消息动作（编辑、重新生成等）服务端接口暂未提供，只保留复制 / 朗读 */
  const remote = useSources((state) => state.activeSource !== 'local')
  const sharing = useShareSelection((state) => state.active)
  const shareSessionId = useShareSelection((state) => state.sessionId)
  const closeShare = useShareSelection((state) => state.close)
  useEffect(() => {
    if (sharing && shareSessionId && shareSessionId !== session.id) {
      closeShare()
    }
  }, [sharing, shareSessionId, session.id, closeShare])
  const pageMargin = useAdaptiveChatPageMargin(isMobile)
  const pageStyle = {
    '--chat-page-margin': `${pageMargin}px`,
    '--composer-visible-width':
      'min(calc(var(--message-list-max-width) - 64px - var(--ds-safe-left) - var(--ds-safe-right)), var(--composer-max-width, 916px), calc(100% - 2 * var(--chat-page-margin) - var(--ds-safe-left) - var(--ds-safe-right)))',
  } as CSSProperties
  const title = session.title || t('untitledChat')
  // 菜单只列当前分支的提问：MessageList 渲染的也是 getVisibleMessages，
  // 否则列到未选中分支的历史提问时，DOM 里没有对应节点，点了跳不过去。
  const visibleMessages = getVisibleMessages(session)
  // 流式输出只改变最后一条助手消息；给快捷跳转/移动端标题栏只传用户消息并保持数组引用，
  // 避免每个 token 都让它们重渲染、重建事件监听。
  const jumpMessagesRef = useRef<Message[]>([])
  const nextJumpMessages = visibleMessages.filter((message) => message.role === 'user')
  const prevJumpMessages = jumpMessagesRef.current
  if (
    nextJumpMessages.length !== prevJumpMessages.length ||
    nextJumpMessages.some((message, index) => message !== prevJumpMessages[index])
  ) {
    jumpMessagesRef.current = nextJumpMessages
  }
  const jumpMessages = jumpMessagesRef.current
  return (
    <div className={styles.view} style={pageStyle}>
      {isMobile ? (
        <MobileHeader title={title} messages={jumpMessages} />
      ) : (
        <div className={styles.header} data-ds-session-header="">
          <div className={clsx(styles.title, styles.withCollapsedSider)}>
            {title}
          </div>
        </div>
      )}
      <MessageList
        session={session}
        streaming={streaming}
        readOnly={remote}
        footer={
          sharing ? (
            <div />
          ) : (
            <div className={styles.inputContainer}>
              <ChatInput sessionId={session.id} />
              <div
                className={styles.caveat}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => event.stopPropagation()}
              >
                {t('contentCaveat')}
              </div>
            </div>
          )
        }
      />
      {isMobile ? null : <QuickJumpRail messages={jumpMessages} />}
    </div>
  )
})