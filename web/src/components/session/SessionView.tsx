import clsx from 'clsx'
import { useEffect, type CSSProperties } from 'react'
import { useIsMobile } from '../../app/viewport.js'
import { useTranslate } from '../../i18n/index.js'
import { getVisibleMessages } from '../../services/chat/branches.js'
import { useSources } from '../../services/client/sources.js'
import { useShareSelection } from '../../services/client/shareSelection.js'
import { useSettings } from '../../services/settings.js'
import type { Session } from '../../services/chat/types.js'
import { ChatInput } from '../chatInput/ChatInput.js'
import { MessageList } from '../messages/MessageList.js'
import { MobileHeader } from './MobileHeader.js'
import styles from './SessionView.module.css'

/** 会话页：标题栏（移动端为顶栏）+ 消息列表，输入框吸底 */
export const SessionView = ({
  session,
  streaming,
  siderCollapsed,
}: {
  session: Session
  streaming: boolean
  siderCollapsed: boolean
}) => {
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
  const chatPageMargin = useSettings((state) => state.chatPageMargin)
  const pageStyle = chatPageMargin === null
    ? undefined
    : ({ '--chat-page-margin': `${chatPageMargin}px` } as CSSProperties)
  const title = session.title || t('untitledChat')
  // 菜单只列当前分支的提问：MessageList 渲染的也是 getVisibleMessages，
  // 否则列到未选中分支的历史提问时，DOM 里没有对应节点，点了跳不过去。
  const visibleMessages = isMobile ? getVisibleMessages(session) : undefined
  return (
    <div className={styles.view} style={pageStyle}>
      {isMobile ? (
        <MobileHeader title={title} messages={visibleMessages} />
      ) : (
        <div className={styles.header}>
          <div className={clsx(styles.title, siderCollapsed && styles.withCollapsedSider)}>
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
              <div className={styles.caveat}>{t('contentCaveat')}</div>
            </div>
          )
        }
      />
    </div>
  )
}
