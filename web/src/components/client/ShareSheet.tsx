import { useEffect, useMemo } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { getVisibleMessages } from '../../services/chat/branches.js'
import { useChatStore } from '../../services/chat/store.js'
import type { Session } from '../../services/chat/types.js'
import { shareClientSession } from '../../services/client/remoteSession.js'
import { useShareSelection } from '../../services/client/shareSelection.js'
import { pushBackHandler } from '../../services/backStack.js'
import { renderShareImage, shareGroupsFromSession } from '../../services/client/shareImage.js'
import { buildSharePayload } from '../../services/client/sharePayload.js'
import {
  armShareImageFallback,
  clearShareImageFallback,
  openSharePreview,
} from '../../services/client/sharePreview.js'
import { shareText } from '../../services/client/shareText.js'
import { useSources } from '../../services/client/sources.js'
import { saveBlob } from '../../services/fileDownload.js'
import { copyText } from '../../utils/clipboard.js'
import { showToast } from '../base/toastState.js'
import styles from './ShareSheet.module.css'

const selectionIds = (session: Session, selected: Set<string>) => {
  const ids: string[] = []
  let question: string | undefined
  for (const message of getVisibleMessages(session)) {
    if (message.role === 'user') {
      question = message.remoteMessageId
      continue
    }
    if (selected.has(message.id) && message.remoteMessageId) {
      if (question) {
        ids.push(question)
      }
      ids.push(message.remoteMessageId)
    }
    question = undefined
  }
  return ids
}

const assistantIds = (session: Session) =>
  getVisibleMessages(session)
    .filter((message) => message.role === 'assistant')
    .map((message) => message.id)

export const ShareSheet = () => {
  const t = useTranslate()
  const active = useShareSelection((state) => state.active)
  const closing = useShareSelection((state) => state.closing)
  const source = useShareSelection((state) => state.source)
  const sessionId = useShareSelection((state) => state.sessionId)
  const selected = useShareSelection((state) => state.selected)
  const busy = useShareSelection((state) => state.busy)
  const session = useChatStore((state) => (sessionId ? state.sessionCache[sessionId] : undefined))
  const close = useShareSelection((state) => state.close)
  const toggleAll = useShareSelection((state) => state.selectAll)
  const label = useSources(
    (state) => state.sources.find((item) => item.id === source)?.label || t('shareMe')
  )

  const allIds = useMemo(() => (session ? assistantIds(session) : []), [session])
  const title = t('shareTitle', { label })

  useEffect(() => {
    if (!active) {
      return
    }
    return pushBackHandler(() => {
      useShareSelection.getState().close()
    })
  }, [active])

  if ((!active && !closing) || !session) {
    return null
  }

  const ensureLink = async (): Promise<string> => {
    const cached = useShareSelection.getState().link
    if (cached) {
      return cached
    }
    const ids = selectionIds(session, selected)
    if (ids.length === 0) {
      throw new Error('empty')
    }
    const url = await shareClientSession(source, sessionId, ids)
    if (!url) {
      throw new Error('empty')
    }
    useShareSelection.getState().setLink(url)
    return url
  }

  const imageOnly = !source || source === 'local'
  const renderCanvasImage = async (url: string, capturedSession: Session, ids: Set<string>) => {
    const groups = shareGroupsFromSession(getVisibleMessages(capturedSession), ids)
    if (groups.length === 0) {
      throw new Error('empty')
    }
    const blob = await renderShareImage({ title, groups, url })
    const name = `deepseek-share-${Date.now()}.png`
    await saveBlob(blob, name, 'image/png')
    openSharePreview({ url: URL.createObjectURL(blob), name, revoke: true })
  }
  const run = async (action: 'copy' | 'image' | 'wechat' | 'more') => {
    if (busy || selected.size === 0) {
      return
    }
    const state = useShareSelection.getState()
    state.setBusy(true)
    try {
      if (action === 'image') {
        const url = imageOnly ? '' : await ensureLink()
        const bridge = (
          window as unknown as {
            AndroidApp?: { renderShareImage?: (payload: string, requestId: string) => boolean }
          }
        ).AndroidApp
        const capturedSelected = new Set(selected)
        if (bridge?.renderShareImage) {
          let started = false
          try {
            const payload = await buildSharePayload(session, capturedSelected, title, url)
            const fallback = () => renderCanvasImage(url, session, capturedSelected)
            armShareImageFallback(fallback)
            started = bridge.renderShareImage(JSON.stringify(payload), `share:${Date.now()}`)
            if (started !== false) {
              close()
              return
            }
            clearShareImageFallback()
          } catch (error) {
            clearShareImageFallback()
            console.error('原生分享图片启动失败，使用画布兜底', error)
          }
          if (!started) {
            await renderCanvasImage(url, session, capturedSelected)
            close()
            return
          }
        }
        const groups = shareGroupsFromSession(getVisibleMessages(session), capturedSelected)
        if (groups.length === 0) {
          showToast({ key: 'shareFailed', type: 'error' })
          return
        }
        const blob = await renderShareImage({ title, groups, url })
        const name = `deepseek-share-${Date.now()}.png`
        await saveBlob(blob, name, 'image/png')
        openSharePreview({ url: URL.createObjectURL(blob), name, revoke: true })
        close()
        return
      }
      if (imageOnly) {
        return
      }
      const url = await ensureLink()
      const text = `${title} ${url}`
      if (action === 'copy') {
        if (await copyText(url)) {
          showToast({ key: 'shareCopied' })
          close()
        } else {
          showToast({ key: 'shareFailed', type: 'error' })
        }
        return
      }
      const result = await shareText(text, title, action === 'wechat' ? 'wechat' : '')
      if (result === 'shared') {
        close()
      } else if (result === 'copied') {
        showToast({ key: 'shareCopied' })
        close()
      } else {
        showToast({ key: 'shareFailed', type: 'error' })
      }
    } catch (error) {
      console.error('分享失败', error)
      showToast({ key: 'shareFailed', type: 'error' })
    } finally {
      useShareSelection.getState().setBusy(false)
    }
  }

  const allSelected = allIds.length > 0 && selected.size === allIds.length

  return (
    <div
      className={`${styles.sheet} ${closing ? styles.sheetClosing : ''}`}
      role="dialog"
      aria-label={t('shareDialogTitle')}
    >
      <div className={styles.head}>
        <button type="button" className={styles.all} onClick={() => toggleAll(allIds)}>
          <span className={styles.checkbox} data-checked={allSelected} aria-hidden />
          {t('shareSelectAll')}
        </button>
        <span className={styles.count}>{t('shareSelectedGroups', { count: String(selected.size) })}</span>
        <button type="button" className={styles.close} aria-label={t('close')} onClick={close}>
          ×
        </button>
      </div>
      <div className={styles.actions}>
        <button type="button" disabled={busy} className={styles.action} onClick={() => void run('image')}>
          <span className={`${styles.bubble} ${styles.image}`}>
            <svg width={26} height={26} viewBox="0 0 24 24" fill="none" aria-hidden>
              <rect x="3" y="4" width="18" height="16" rx="3" stroke="currentColor" strokeWidth="1.6" />
              <circle cx="8.5" cy="9" r="1.6" fill="currentColor" />
              <path d="m5 18 5-5 4 4 2-2 3 3" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </span>
          {t('shareMakeImage')}
        </button>
        {!imageOnly ? (
          <>
            <button type="button" disabled={busy} className={styles.action} onClick={() => void run('copy')}>
              <span className={`${styles.bubble} ${styles.link}`}>
                <svg width={26} height={26} viewBox="0 0 24 24" fill="none" aria-hidden>
                  <path d="M10 13a5 5 0 0 0 7.1 0l2-2a5 5 0 0 0-7.1-7.1l-1.1 1.1" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
                  <path d="M14 11a5 5 0 0 0-7.1 0l-2 2A5 5 0 0 0 12 20.1l1.1-1.1" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
                </svg>
              </span>
              {t('shareCopyLink')}
            </button>
            <button type="button" disabled={busy} className={styles.action} onClick={() => void run('wechat')}>
              <span className={`${styles.bubble} ${styles.wechat}`}>
                <svg width={26} height={26} viewBox="0 0 24 24" fill="none" aria-hidden>
                  <path d="M9.2 4C5.2 4 2 6.6 2 9.9c0 1.8 1 3.4 2.5 4.5L4 17l3-1.4c.7.2 1.4.3 2.2.3h.4a6 6 0 0 1-.2-1.5c0-3.3 3.2-6 7.1-6 .4 0 .8 0 1.2.1C16.9 5.8 13.4 4 9.2 4Z" fill="currentColor" />
                  <path d="M22 14.4c0-2.8-2.7-5.1-6-5.1s-6 2.3-6 5.1 2.7 5.1 6 5.1c.7 0 1.4-.1 2-.3l2.5 1.2-.4-2.1c1.2-.9 1.9-2.3 1.9-3.9Z" fill="currentColor" opacity=".75" />
                </svg>
              </span>
              {t('shareToWechat')}
            </button>
            <button type="button" disabled={busy} className={styles.action} onClick={() => void run('more')}>
              <span className={`${styles.bubble} ${styles.more}`}>
                <svg width={26} height={26} viewBox="0 0 24 24" fill="none" aria-hidden>
                  <circle cx="6" cy="12" r="1.8" fill="currentColor" />
                  <circle cx="12" cy="12" r="1.8" fill="currentColor" />
                  <circle cx="18" cy="12" r="1.8" fill="currentColor" />
                </svg>
              </span>
              {t('shareMore')}
            </button>
          </>
        ) : null}
      </div>
    </div>
  )
}
