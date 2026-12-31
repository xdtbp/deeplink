import { useEffect, useRef, useState } from 'react'
import { clsx } from '../../utils/clsx.js'
import { useTranslate } from '../../i18n/index.js'
import { IconCloseOutline16 } from '../base/icons.js'
import { IconButton } from '../base/IconButton.js'
import { closeSearchPanel, useSearchPanel } from './searchPanelState.js'
import { SourceCard } from './SourceCard.js'
import styles from './SearchPanel.module.css'

const CLOSE_ANIMATION = 210

/** 右侧「搜索结果」面板；关闭时保留快照播完退出动画，宽度过渡带动左侧聊天区平滑让位 */
export const SearchPanel = ({ onOpenChange }: { onOpenChange?: (open: boolean) => void }) => {
  const t = useTranslate()
  const entry = useSearchPanel((state) => state.entry)
  const sources = useSearchPanel((state) => state.sources)
  const [snapshot, setSnapshot] = useState<{ entry: string; sources: typeof sources } | null>(null)
  const [closing, setClosing] = useState(false)
  const timer = useRef(0)
  const snapshotRef = useRef(snapshot)
  snapshotRef.current = snapshot

  useEffect(() => {
    if (timer.current) {
      window.clearTimeout(timer.current)
      timer.current = 0
    }
    if (entry) {
      setSnapshot({ entry, sources })
      setClosing(false)
      return
    }
    if (!snapshotRef.current) {
      return
    }
    setClosing(true)
    timer.current = window.setTimeout(() => {
      timer.current = 0
      setClosing(false)
      setSnapshot(null)
    }, CLOSE_ANIMATION)
  }, [entry, sources])

  useEffect(
    () => () => {
      if (timer.current) {
        window.clearTimeout(timer.current)
      }
    },
    []
  )

  const visible = entry ? { entry, sources } : snapshot
  const isOpen = entry !== null
  useEffect(() => {
    onOpenChange?.(isOpen)
  }, [isOpen, onOpenChange])
  if (!visible) {
    return null
  }
  return (
    <div className={clsx(styles.slot, closing && styles.slotClosing)} data-ds-search-slot="">
      <aside
        className={clsx(styles.panel, closing && styles.closing)}
        data-ds-search-panel=""
      >
        <div className={styles.header}>
          <div role="heading" className={styles.title}>
            {t('searchResult')}
          </div>
          <IconButton
            icon={<IconCloseOutline16 />}
            aria-label={t('close')}
            onClick={closeSearchPanel}
          />
        </div>
        <div className={styles.content}>
          {visible.sources.map((source) => (
            <SourceCard key={source.url} source={source} className={styles.item} />
          ))}
        </div>
      </aside>
    </div>
  )
}
