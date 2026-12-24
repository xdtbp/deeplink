import { type CSSProperties } from 'react'
import { useAdaptiveChatPageMargin, useIsMobile } from '../../app/viewport.js'
import { useTranslate } from '../../i18n/index.js'
import { ChatInput } from '../chatInput/ChatInput.js'
import { MobileHeader } from './MobileHeader.js'
import styles from './Welcome.module.css'

/** 新对话：品牌标识 + 问候语 + 输入框。桌面端居中；移动端输入框吸底 */
export const Welcome = () => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const pageMargin = useAdaptiveChatPageMargin(isMobile)
  const pageStyle = { '--chat-page-margin': `${pageMargin}px` } as CSSProperties
  return (
    <div className={styles.container} style={pageStyle}>
      {isMobile ? <MobileHeader /> : null}
      <div className={styles.welcome}>
        <div className={styles.heroArea}>
          <div className={styles.greeting}>{t('welcomeMessageOfficial')}</div>
        </div>
        <ChatInput sessionId={null} />
        {isMobile ? <div className={styles.caveat}>{t('contentCaveat')}</div> : null}
      </div>
    </div>
  )
}
