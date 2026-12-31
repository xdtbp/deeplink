import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { clsx } from '../../utils/clsx.js'
import {
  IconChevronDownOutline14,
  IconMenuOutline20,
  IconNewChatOutline20,
  IconSettingsOutline16,
} from '../base/icons.js'
import { translate, useTranslate } from '../../i18n/index.js'
import { pushBackHandler } from '../../services/backStack.js'
import { newChat } from '../../services/chat/store.js'
import type { Message } from '../../services/chat/types.js'
import { scrollSiderToTop } from '../sider/siderListControl.js'
import { IconButton } from '../base/IconButton.js'
import { openSettings } from '../settings/settingsDialogState.js'
import { openMobileSider } from '../sider/mobileSiderState.js'
import { useUiElementVisible } from '../../services/settings.js'
import { useAutoReadAloud } from '../../services/speech/readAloud.js'
import { scrollToMessage } from '../messages/scrollControl.js'
import { useActiveMessageId, resolveActiveMessageId } from '../messages/useActiveMessageId.js'
import styles from './MobileHeader.module.css'

/** 自动朗读图标：取用 ggchat 项目同款 Material 图标，开启为播放声波，关闭为静音斜线 */
const AutoReadIcon = ({ enabled }: { enabled: boolean }) => (
  <svg
    className={clsx(styles.autoReadIcon, enabled && styles.autoReadIconOn)}
    width={22}
    height={22}
    viewBox="0 0 24 24"
    fill="none"
    aria-hidden
  >
    <g className={styles.autoReadOnLayer}>
      <path
        d="M12.441,2.426L12.617,2.457L12.771,2.503C12.87,2.54 12.966,2.588 13.056,2.646L13.186,2.741L13.315,2.864C13.588,3.161 13.657,3.527 13.685,3.756C13.717,4.032 13.716,4.38 13.716,4.733V19.397C13.716,19.728 13.717,20.06 13.686,20.325C13.654,20.583 13.571,21.003 13.21,21.311C13.051,21.447 12.865,21.546 12.664,21.603C12.207,21.732 11.811,21.57 11.579,21.453C11.341,21.332 11.066,21.146 10.79,20.962L5.62,17.516H4.658C4.303,17.516 3.965,17.517 3.685,17.487C3.388,17.455 3.051,17.378 2.741,17.153C2.58,17.036 2.438,16.894 2.321,16.733C2.096,16.423 2.02,16.086 1.987,15.79C1.957,15.51 1.958,15.171 1.958,14.816V9.185C1.958,8.83 1.957,8.491 1.987,8.212C2.019,7.915 2.096,7.578 2.321,7.268L2.414,7.151C2.511,7.038 2.62,6.935 2.741,6.847L2.859,6.77C3.136,6.604 3.425,6.542 3.685,6.514C3.965,6.484 4.303,6.485 4.658,6.485H6.361L10.705,3.227C10.987,3.015 11.265,2.805 11.505,2.667C11.705,2.551 12.039,2.386 12.441,2.426ZM11.785,4.668L7.202,8.105L6.962,8.285H4.658C4.263,8.285 4.039,8.286 3.879,8.303C3.837,8.308 3.809,8.314 3.791,8.318C3.787,8.336 3.782,8.364 3.777,8.405C3.76,8.565 3.759,8.79 3.759,9.185V14.816C3.759,15.211 3.76,15.435 3.777,15.595C3.782,15.636 3.787,15.664 3.791,15.682C3.809,15.686 3.837,15.693 3.879,15.698C4.039,15.715 4.263,15.716 4.658,15.716H6.165L6.392,15.867L11.789,19.465C11.833,19.495 11.875,19.521 11.914,19.547C11.914,19.5 11.916,19.45 11.916,19.397V4.733C11.916,4.676 11.914,4.622 11.914,4.571C11.873,4.601 11.831,4.634 11.785,4.668Z"
        fill="currentColor"
      />
      <path
        className={clsx(styles.autoReadWave, styles["autoReadWave0"])}
        d="M19.144,5.002C23.008,8.866 23.008,15.133 19.144,18.998L17.87,17.724C21.032,14.562 21.032,9.437 17.87,6.275L19.144,5.002Z"
        fill="currentColor"
      />
      <path
        className={clsx(styles.autoReadWave, styles["autoReadWave1"])}
        d="M16.207,7.938C18.45,10.181 18.45,13.819 16.207,16.062L14.934,14.789C16.474,13.248 16.474,10.752 14.934,9.212L16.207,7.938Z"
        fill="currentColor"
      />
    </g>
    <g className={styles.autoReadOffLayer}>
      <path
        d="M20.024,20.475L18.753,21.749L13.716,16.724V20.895C13.716,20.936 13.717,21.05 13.705,21.153C13.693,21.249 13.649,21.562 13.366,21.804C13.257,21.898 13.127,21.967 12.988,22.006C12.63,22.107 12.344,21.971 12.258,21.927C12.165,21.88 12.071,21.816 12.037,21.793L5.619,17.515H4.658C4.303,17.515 3.965,17.516 3.685,17.486C3.388,17.453 3.051,17.378 2.741,17.153C2.58,17.035 2.438,16.893 2.321,16.732C2.096,16.421 2.019,16.085 1.987,15.788C1.957,15.508 1.958,15.169 1.958,14.815V9.184C1.958,8.829 1.957,8.49 1.987,8.21C2.02,7.913 2.096,7.577 2.321,7.267C2.438,7.106 2.58,6.964 2.741,6.847L2.859,6.769C3.073,6.64 3.296,6.575 3.506,6.538L1.602,4.639L2.873,3.365L20.024,20.475ZM4.658,8.284C4.264,8.284 4.039,8.286 3.879,8.303C3.837,8.307 3.809,8.313 3.791,8.317C3.787,8.334 3.782,8.363 3.777,8.405C3.76,8.565 3.759,8.789 3.759,9.184V14.815C3.759,15.209 3.76,15.434 3.777,15.595C3.782,15.636 3.787,15.664 3.791,15.682C3.809,15.686 3.837,15.692 3.879,15.696C4.039,15.714 4.263,15.715 4.658,15.715H6.165L6.392,15.866L11.916,19.549V14.928L5.256,8.284H4.658Z"
        fill="currentColor"
      />
      <path
        d="M19.144,5.002C22.581,8.44 22.958,13.775 20.28,17.632L18.982,16.333C20.971,13.203 20.602,9.006 17.87,6.275L19.144,5.002Z"
        fill="currentColor"
      />
      <path
        d="M16.207,7.938C18.013,9.744 18.364,12.454 17.261,14.613L15.889,13.24C16.341,11.869 16.024,10.3 14.935,9.21L16.207,7.938Z"
        fill="currentColor"
      />
      <path
        d="M12.818,1.974L12.956,1.997L13.061,2.03C13.131,2.055 13.197,2.089 13.259,2.129L13.349,2.194L13.45,2.289C13.66,2.518 13.695,2.78 13.705,2.862C13.718,2.966 13.716,3.083 13.716,3.128V11.067L11.916,9.267V4.568L9.23,6.581L7.945,5.296L11.988,2.264C12.025,2.237 12.117,2.166 12.208,2.114C12.278,2.073 12.509,1.943 12.818,1.974Z"
        fill="currentColor"
      />
    </g>
  </svg>
)

/** 菜单一条：只列用户自己发过的话 */
const userText = (message: Message): string => {
  if (message.role !== 'user') {
    return ''
  }
  const text = message.content.replace(/\s+/g, ' ').trim()
  if (text) {
    return text
  }
  return message.files.length > 0 ? translate('fileOnlyPreview') : ''
}

/** 移动端顶栏：菜单开侧边栏；标题可展开「我发过的消息」列表；右侧新建对话与设置 */
export const MobileHeader = ({ title, messages }: { title?: string; messages?: Message[] }) => {
  const t = useTranslate()
  const showMainSettings = useUiElementVisible('mainSettings')
  const autoReadEnabled = useAutoReadAloud((state) => state.enabled)
  const setAutoReadEnabled = useAutoReadAloud((state) => state.setEnabled)
  const [open, setOpen] = useState(false)
  const [closing, setClosing] = useState(false)
  const headerRef = useRef<HTMLDivElement>(null)
  const closingTimerRef = useRef(0)
  const jumpTimerRef = useRef(0)
  const jumpPanelRef = useRef<HTMLDivElement>(null)
  const panelCenteredRef = useRef(false)

  const items = useMemo(
    () =>
      (messages ?? [])
        .map((message) => ({ id: message.id, text: userText(message) }))
        .filter((item) => item.text !== ''),
    [messages]
  )
  const activeId = useActiveMessageId(items, open)

  // 每次展开都把当前阅读位置的提问滚到面板中间，而不是从第一条开始
  useLayoutEffect(() => {
    if (!open) {
      panelCenteredRef.current = false
      return
    }
    if (panelCenteredRef.current) {
      return
    }
    const panel = jumpPanelRef.current
    if (!panel) {
      return
    }
    const currentId = resolveActiveMessageId(items)
    if (!currentId) {
      return
    }
    const target = panel.querySelector<HTMLElement>(
      `[data-jump-id="${CSS.escape(currentId)}"]`
    )
    if (!target) {
      return
    }
    const top = target.offsetTop - (panel.clientHeight - target.offsetHeight) / 2
    panel.scrollTop = Math.max(0, top)
    panelCenteredRef.current = true
  }, [open, items])

  const close = useCallback(() => {
    if (!open) {
      return
    }
    setOpen(false)
    setClosing(true)
    if (closingTimerRef.current) {
      window.clearTimeout(closingTimerRef.current)
    }
    closingTimerRef.current = window.setTimeout(() => {
      closingTimerRef.current = 0
      setClosing(false)
    }, 180)
  }, [open])

  useEffect(
    () => () => {
      if (closingTimerRef.current) {
        window.clearTimeout(closingTimerRef.current)
      }
      if (jumpTimerRef.current) {
        window.clearTimeout(jumpTimerRef.current)
      }
    },
    []
  )

  // 系统返回键优先收起跳转面板
  useEffect(() => {
    if (!open) {
      return
    }
    return pushBackHandler(close)
  }, [open, close])

  // 点列表以外的地方收起
  useEffect(() => {
    if (!open) {
      return
    }
    const onPointerDown = (event: PointerEvent) => {
      if (!headerRef.current?.contains(event.target as Node)) {
        close()
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [open, close])

  const jumpTo = (id: string) => {
    close()
    // 交给 MessageList 处理：它会在滚动前退出底部跟随，避免长距离跳转被拽回底部。
    // 略延迟让收起动画起步，但不超过 closing 的 180ms。
    if (jumpTimerRef.current) {
      window.clearTimeout(jumpTimerRef.current)
    }
    jumpTimerRef.current = window.setTimeout(() => {
      jumpTimerRef.current = 0
      scrollToMessage(id)
    }, 60)
  }

  const expandable = items.length > 0

  return (
    <div ref={headerRef} className={styles.wrap}>
      <div className={styles.header}>
        <IconButton
          size="xl"
          tone="primary"
          icon={<IconMenuOutline20 />}
          aria-label={t('expandSiderbarButton')}
          data-tour="open-sider"
          onClick={openMobileSider}
        />
        <div className={styles.titleWrap}>
        {expandable ? (
          <button
            type="button"
            className={clsx(styles.titleButton, open && styles.titleButtonOpen)}
            aria-expanded={open}
            aria-label={t('sessionJumpToMessage')}
            data-tour="jump-title"
            onClick={() => (open ? close() : setOpen(true))}
          >
            <span className={styles.titleText}>{title ?? ''}</span>
            <span className={styles.chevron} aria-hidden>
              <IconChevronDownOutline14 />
            </span>
          </button>
        ) : (
          <div className={styles.title}>
            <span className={styles.titleText}>{title ?? ''}</span>
          </div>
        )}
        {open || closing ? (
          <div
            ref={jumpPanelRef}
            className={clsx(styles.jumpPanel, !open && closing && styles.jumpPanelClosing)}
            role="menu"
            aria-label={t('sessionJumpToMessage')}
            data-tour="jump-panel"
          >
            {items.map((item) => (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                data-jump-id={item.id}
                aria-current={item.id === activeId ? 'true' : undefined}
                className={clsx(styles.jumpItem, item.id === activeId && styles.jumpItemActive)}
                onClick={() => jumpTo(item.id)}
              >
                {item.text}
              </button>
            ))}
          </div>
        ) : null}
        </div>
        <IconButton
          size="xl"
          tone="primary"
          icon={<AutoReadIcon enabled={autoReadEnabled} />}
          tooltip={t(autoReadEnabled ? 'autoReadOn' : 'autoReadOff')}
          aria-pressed={autoReadEnabled}
          className={clsx(autoReadEnabled && styles.autoReadOn)}
          onClick={() => setAutoReadEnabled(!autoReadEnabled)}
        />
        <IconButton
          size="xl"
          tone="primary"
          icon={<IconNewChatOutline20 />}
          aria-label={t('newChat')}
          onClick={() => {
            close()
            scrollSiderToTop()
            newChat()
          }}
        />
        {showMainSettings ? (
          <IconButton
            size="xl"
            tone="primary"
            icon={<IconSettingsOutline16 />}
            aria-label={t('settings')}
            data-tour="open-settings"
            onClick={() => {
              close()
              openSettings('general')
            }}
          />
        ) : null}
      </div>
    </div>
  )
}
