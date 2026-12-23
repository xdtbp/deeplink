import { useEffect, useMemo, useState } from 'react'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import { useGuide } from '../../services/guide.js'
import { useSources } from '../../services/client/sources.js'
import { isDsSource } from '../../services/client/dsWeb.js'
import {
  closeSettings,
  openSettings,
  pushSettingsPage,
} from '../settings/settingsDialogState.js'
import { openMobileSider, snapMobileSiderClosed } from '../sider/mobileSiderState.js'
import { Button } from '../base/Button.js'
import styles from './InterfaceTour.module.css'

type Rect = { top: number; left: number; width: number; height: number }

type Step = {
  key: string
  target: string
  title: TranslationKey
  body: TranslationKey
  before?: () => void
}

const isMobileWidth = () => window.innerWidth <= 800

const ensureSider = () => {
  if (isMobileWidth()) {
    openMobileSider()
  }
}

const hideSider = () => {
  if (isMobileWidth()) {
    snapMobileSiderClosed()
  }
}

const closeJumpPanel = () => {
  if (document.querySelector('[data-tour="jump-panel"]')) {
    document.querySelector<HTMLElement>('[data-tour="jump-title"]')?.click()
  }
}

const openJumpPanel = () => {
  if (!document.querySelector('[data-tour="jump-panel"]')) {
    document.querySelector<HTMLElement>('[data-tour="jump-title"]')?.click()
  }
}

const closeAttachPanel = () => {
  if (document.querySelector('[data-tour="attach-panel"]')) {
    document.querySelector<HTMLElement>('[data-tour="plus"]')?.click()
  }
}

const openAttachPanel = () => {
  if (!document.querySelector('[data-tour="attach-panel"]')) {
    document.querySelector<HTMLElement>('[data-tour="plus"]')?.click()
  }
}

export const InterfaceTour = () => {
  const t = useTranslate()
  const endTour = useGuide((state) => state.endTour)
  const activeSource = useSources((state) => state.activeSource)
  const dsAccountMode = isDsSource(activeSource)
  const [index, setIndex] = useState(0)
  const [rect, setRect] = useState<Rect | null>(null)
  const [readyIndex, setReadyIndex] = useState(-1)
  const ready = readyIndex === index

  const steps = useMemo<Step[]>(() => {
    const all: Step[] = [
      {
        key: 'main',
        target: '[data-tour="main"]',
        title: 'tourMainTitle',
        body: 'tourMainBody',
        before: () => {
          closeSettings()
          closeJumpPanel()
          closeAttachPanel()
          hideSider()
        },
      },
      {
        key: 'jump-title',
        target: '[data-tour="jump-panel"]',
        title: 'tourJumpTitle',
        body: 'tourJumpBody',
        before: () => {
          closeSettings()
          closeAttachPanel()
          hideSider()
          openJumpPanel()
        },
      },
      {
        key: 'plus-panel',
        target: '[data-tour="attach-panel"]',
        title: 'tourPlusPanelTitle',
        body: 'tourPlusPanelBody',
        before: () => {
          closeJumpPanel()
          closeSettings()
          hideSider()
          openAttachPanel()
        },
      },
      {
        key: 'composer',
        target: '[data-tour="composer"]',
        title: 'tourInputTitle',
        body: 'tourInputBody',
        before: () => {
          closeAttachPanel()
          closeJumpPanel()
          closeSettings()
          hideSider()
        },
      },
      {
        key: 'open-sider',
        target: '[data-tour="open-sider"], [data-tour="sider"]',
        title: 'tourOpenSiderTitle',
        body: 'tourOpenSiderBody',
        before: () => {
          closeSettings()
          closeJumpPanel()
          closeAttachPanel()
          hideSider()
        },
      },
      {
        key: 'sidebar',
        target: '[data-tour="sider"]',
        title: 'tourSidebarTitle',
        body: 'tourSidebarBody',
        before: () => {
          closeSettings()
          ensureSider()
        },
      },
      {
        key: 'switcher',
        target: '[data-tour="switcher"]',
        title: 'tourSwitcherTitle',
        body: 'tourSwitcherBody',
        before: () => {
          closeSettings()
          ensureSider()
        },
      },
      {
        key: 'open-settings',
        target: '[data-tour="open-settings"]',
        title: 'tourOpenSettingsTitle',
        body: 'tourOpenSettingsBody',
        before: () => {
          closeSettings()
          hideSider()
        },
      },
      {
        key: 'settings-home',
        target: '[data-tour="settings-home"]',
        title: 'tourSettingsTitle',
        body: 'tourSettingsBody',
        before: () => {
          hideSider()
          openSettings('general')
        },
      },
      {
        key: 'model',
        target: '[data-tour="model"]',
        title: 'tourModelTitle',
        body: 'tourModelBody',
        before: () => {
          hideSider()
          openSettings('general')
        },
      },
      {
        key: 'model-config',
        target: '[data-tour="model-config"]',
        title: 'tourModelConfigTitle',
        body: 'tourModelConfigBody',
        before: () => {
          hideSider()
          openSettings('general')
        },
      },
      {
        key: 'interface-settings',
        target: '[data-tour="interface-settings"]',
        title: 'tourInterfaceSettingsTitle',
        body: 'tourInterfaceSettingsBody',
        before: () => {
          hideSider()
          openSettings('general')
        },
      },
      {
        key: 'profile',
        target: '[data-tour="profile"]',
        title: 'tourProfileTitle',
        body: 'tourProfileBody',
        before: () => {
          hideSider()
          openSettings('general')
        },
      },
      {
        key: 'guide',
        target: '[data-tour="guide"]',
        title: 'tourGuideSettingTitle',
        body: 'tourGuideSettingBody',
        before: () => {
          hideSider()
          openSettings('general')
        },
      },
      {
        key: 'routes',
        target: '[data-tour="routes"]',
        title: 'tourRoutesTitle',
        body: 'tourRoutesBody',
        before: () => {
          hideSider()
          openSettings('general')
        },
      },
      {
        key: 'update',
        target: '[data-tour="about"]',
        title: 'tourUpdateTitle',
        body: 'tourUpdateBody',
        before: () => {
          hideSider()
          openSettings('general')
        },
      },
      {
        key: 'interfaces-entry',
        target: '[data-tour="interfaces-entry"]',
        title: 'tourInterfacesEntryTitle',
        body: 'tourInterfacesEntryBody',
        before: () => {
          hideSider()
          openSettings('data')
        },
      },
      {
        key: 'interfaces',
        target: '[data-tour="interface-page"]',
        title: 'tourInterfacesTitle',
        body: 'tourInterfacesBody',
        before: () => {
          hideSider()
          openSettings('data')
          pushSettingsPage({ key: 'interfaces' })
        },
      },
      {
        key: 'relay',
        target: '[data-tour="relay"]',
        title: 'tourRelayTitle',
        body: 'tourRelayBody',
        before: () => {
          hideSider()
          openSettings('data')
          pushSettingsPage({ key: 'sync-attach' })
        },
      },
      {
        key: 'replay',
        target: '[data-tour="guide-replay"]',
        title: 'tourGuideTitle',
        body: 'tourGuideBody',
        before: () => {
          hideSider()
          openSettings('general')
          pushSettingsPage({ key: 'guide' })
        },
      },
    ]
    if (!dsAccountMode) {
      return all
    }
    // DS 账号下设置页不显示模型、模型配置与用户信息来源，引导跳过这些步骤
    return all.filter(
      (item) => item.key !== 'model' && item.key !== 'model-config' && item.key !== 'profile'
    )
  }, [dsAccountMode])

  const step = steps[Math.min(index, steps.length - 1)]
  const last = index === steps.length - 1
  useEffect(() => {
    if (index >= steps.length) {
      setIndex(Math.max(0, steps.length - 1))
    }
  }, [index, steps.length])

  useEffect(() => {
    step.before?.()
    setRect(null)
    let cancelled = false
    let timer: number | null = null
    let tries = 0
    let stable = 0
    let candidate: Rect | null = null
    const find = () => {
      if (cancelled) {
        return
      }
      // 同一锚点可能同时存在于抽屉和顶栏；优先选当前真正可见的那个
      const element = Array.from(document.querySelectorAll<HTMLElement>(step.target)).find((item) => {
        const box = item.getBoundingClientRect()
        const style = window.getComputedStyle(item)
        return (
          box.width > 0 &&
          box.height > 0 &&
          box.bottom > 0 &&
          box.top < window.innerHeight &&
          box.right > 0 &&
          box.left < window.innerWidth &&
          style.visibility !== 'hidden'
        )
      })
      if (!element) {
        tries += 1
        if (tries < 18) {
          timer = window.setTimeout(find, 90)
        } else {
          setReadyIndex(index)
        }
        return
      }
      element.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      const box = element.getBoundingClientRect()
      if (box.width <= 0 || box.height <= 0) {
        tries += 1
        if (tries < 18) {
          timer = window.setTimeout(find, 90)
        } else {
          setReadyIndex(index)
        }
        return
      }
      const next = { top: box.top, left: box.left, width: box.width, height: box.height }
      if (!candidate) {
        candidate = next
        timer = window.setTimeout(find, 140)
        return
      }
      const moved =
        Math.abs(next.top - candidate.top) > 1.5 ||
        Math.abs(next.left - candidate.left) > 1.5 ||
        Math.abs(next.width - candidate.width) > 1.5 ||
        Math.abs(next.height - candidate.height) > 1.5
      candidate = next
      if (moved && stable < 8) {
        stable += 1
        timer = window.setTimeout(find, 110)
        return
      }
      // 连续两次位置一致才落点：设置页滑入、抽屉展开期间不会一路追着动画跑
      setRect(next)
      setReadyIndex(index)
    }
    timer = window.setTimeout(find, 70)
    return () => {
      cancelled = true
      if (timer !== null) {
        window.clearTimeout(timer)
      }
    }
  }, [step])

  const finish = () => {
    closeSettings()
    hideSider()
    endTour()
  }

  const next = () => {
    if (last) {
      finish()
    } else {
      setIndex((value) => value + 1)
    }
  }

  const hole = rect
    ? {
        top: rect.top - 6,
        left: rect.left - 6,
        width: rect.width + 12,
        height: rect.height + 12,
      }
    : null
  const cardTop = (() => {
    if (!hole) {
      return window.innerHeight / 2 - 110
    }
    if (hole.top + hole.height + 190 < window.innerHeight) {
      return hole.top + hole.height + 14
    }
    return Math.max(16, hole.top - 180)
  })()

  return (
    <div className={styles.overlay} data-ds-tour="" role="dialog" aria-modal="true">
      {ready ? (
        hole ? (
          <div key={`hole-${step.key}`} className={styles.hole} style={hole} />
        ) : (
          <div className={styles.dim} />
        )
      ) : (
        <div className={styles.dim} />
      )}
      {ready && rect ? (
        <span
          className={styles.touchDot}
          style={{
            left: rect.left + rect.width / 2,
            top: rect.top + rect.height / 2,
          }}
          aria-hidden
        />
      ) : null}
      {ready ? (
        <div key={`card-${step.key}`} className={styles.card} style={{ top: cardTop }}>
          <div className={styles.stepCount}>
            {t('tourStep', { current: String(index + 1), total: String(steps.length) })}
          </div>
          <div className={styles.title}>{t(step.title)}</div>
          <div className={styles.body}>{t(step.body)}</div>
          <div className={styles.actions}>
            <button type="button" className={styles.skip} onClick={finish}>
              {t('tourSkip')}
            </button>
            <div className={styles.buttons}>
              {index > 0 ? (
                <Button variant="outlined" size="m" onClick={() => setIndex((value) => value - 1)}>
                  {t('tourPrev')}
                </Button>
              ) : null}
              <Button size="m" onClick={next}>
                {last ? t('tourDone') : t('tourNext')}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
