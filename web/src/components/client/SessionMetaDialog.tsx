import { clsx } from '../../utils/clsx.js'
import { useEffect, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { clientErrorMessage, clientRequest } from '../../services/client/api.js'
import type { SessionMeta } from '../../services/client/types.js'
import { useClientUi } from '../../services/client/ui.js'
import { useChatStore } from '../../services/chat/store.js'
import { loadSession } from '../../services/chat/db.js'
import type { Session } from '../../services/chat/types.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { formatBytes, formatDateTime } from './format.js'
import styles from './SessionMetaDialog.module.css'

/**
 * 对话详情弹窗（`GET /client/sessions/:source/:id/meta`）。
 *
 * 只做只读展示：标题 / 来源 / 占用 / 时间 / 消息与附件 / 模型 / 导入标记 / 关联会话 / 复制记录。
 * DS 源第一次拉取可能需要 0.3–1s，因此 loading 与失败重试都要有。
 */

const metaPath = (source: string, id: string): string =>
  `/api/v1/client/sessions/${encodeURIComponent(source)}/${encodeURIComponent(id)}/meta`

type MetaRow = { label: string; value: string; mono?: boolean }

type Translate = ReturnType<typeof useTranslate>

/** 数量兜底：实测 `messageCount` / `attachmentCount` 可能是 null */
const countText = (value: number | null | undefined): string =>
  typeof value === 'number' && Number.isFinite(value) ? String(Math.round(value)) : '—'

const buildRows = (meta: SessionMeta, t: Translate): MetaRow[] => {
  const rows: MetaRow[] = []
  const sourceLabel =
    meta.source === 'local' ? t('metaDialogLocalSource') : meta.sourceLabel || meta.source
  rows.push({
    label: t('metaDialogSource'),
    value:
      meta.source && meta.sourceLabel && meta.source !== meta.sourceLabel
        ? `${meta.sourceLabel} (${meta.source})`
        : sourceLabel,
  })
  rows.push({ label: t('metaDialogSize'), value: meta.sizeText || formatBytes(meta.size) || '—' })
  rows.push({ label: t('metaDialogMessages'), value: countText(meta.messageCount) })
  rows.push({ label: t('metaDialogAttachments'), value: countText(meta.attachmentCount) })
  rows.push({
    label: t('metaDialogAttachmentBytes'),
    value: formatBytes(meta.attachmentBytes) || '—',
  })
  rows.push({ label: t('metaDialogCreated'), value: formatDateTime(meta.createdAt) || '—' })
  rows.push({ label: t('metaDialogUpdated'), value: formatDateTime(meta.updatedAt) || '—' })
  if (meta.model) {
    rows.push({ label: t('metaDialogModel'), value: meta.model, mono: true })
  }
  rows.push({
    label: t('metaDialogImported'),
    value: meta.imported ? t('metaDialogYes') : t('metaDialogNo'),
  })
  if (meta.link) {
    rows.push({
      label: t('metaDialogLink'),
      value: `${meta.link.source} · ${meta.link.remoteId}`,
      mono: true,
    })
  }
  if (meta.official) {
    const official = [meta.official.title, formatDateTime(meta.official.updatedAt)]
      .filter((item): item is string => typeof item === 'string' && item.length > 0)
      .join(' · ')
    if (official) {
      rows.push({ label: t('metaDialogOfficial'), value: official })
    }
  }
  return rows
}

/** 本地会话不走服务端：直接用 IndexedDB 里的正文与附件信息生成详情 */
const buildLocalMeta = (session: Session): SessionMeta => {
  const files = session.messages.flatMap((message) =>
    message.role === 'user' ? message.files : []
  )
  const attachmentBytes = files.reduce((sum, file) => sum + (Number(file.size) || 0), 0)
  const size = new TextEncoder().encode(JSON.stringify(session)).length
  return {
    id: session.id,
    title: session.title,
    source: 'local',
    sourceLabel: '',
    sourceKind: 'local',
    size,
    sizeText: formatBytes(size),
    messageCount: session.messages.length,
    attachmentCount: files.length,
    attachmentBytes,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    imported: false,
    link: null,
    transferHistory: [],
  }
}

export const SessionMetaDialog = () => {
  const meta = useClientUi((state) => state.meta)
  if (!meta) {
    return null
  }
  // 换一条会话就重新拉详情，避免看到上一条的残留
  return (
    <MetaContent
      key={`${meta.source}|${meta.id}`}
      source={meta.source}
      sessionId={meta.id}
      fallbackTitle={meta.title}
    />
  )
}

const MetaContent = ({
  source,
  sessionId,
  fallbackTitle,
}: {
  source: string
  sessionId: string
  fallbackTitle?: string
}) => {
  const t = useTranslate()
  const closeMeta = useClientUi((state) => state.closeMeta)
  const [data, setData] = useState<SessionMeta | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError('')
    void (async () => {
      try {
        if (source === 'local') {
          const session =
            useChatStore.getState().sessionCache[sessionId] ?? (await loadSession(sessionId))
          if (!cancelled) {
            setData(session ? buildLocalMeta(session) : null)
          }
          return
        }
        const detail = await clientRequest<SessionMeta>(metaPath(source, sessionId), {
          timeoutMs: 30000,
        })
        if (!cancelled) {
          setData(detail)
        }
      } catch (cause) {
        if (!cancelled) {
          setError(clientErrorMessage(cause))
        }
      } finally {
        if (!cancelled) {
          setLoading(false)
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [source, sessionId, attempt])

  const rows = data ? buildRows(data, t) : []
  const history = data?.transferHistory ?? []
  const title = data?.title || fallbackTitle || t('metaDialogUntitled')

  return (
    <Modal
      title={t('metaDialogTitle')}
      closable
      className={styles.dialog}
      mainClassName={styles.body}
      onClose={closeMeta}
      footer={
        <Button size="m" onClick={closeMeta}>
          {t('close')}
        </Button>
      }
    >
      {loading ? (
        <div className={styles.loading} role="status" aria-live="polite">
          <span className={styles.spinner} aria-hidden />
          <span>{t('metaDialogLoading')}</span>
        </div>
      ) : error ? (
        <div className={styles.errorState}>
          <p className={styles.errorTitle}>{t('metaDialogFailed')}</p>
          <p className={styles.error}>{error}</p>
          <Button
            className={styles.retry}
            variant="outlined"
            size="s"
            onClick={() => setAttempt((current) => current + 1)}
          >
            {t('retry')}
          </Button>
        </div>
      ) : data ? (
        <>
          <p className={styles.title}>{title}</p>
          <div className={styles.list}>
            {rows.map((row) => (
              <div key={row.label} className={styles.row}>
                <span className={styles.label}>{row.label}</span>
                <span className={clsx(styles.value, row.mono && styles.mono)}>{row.value}</span>
              </div>
            ))}
          </div>
          {history.length > 0 ? (
            <div className={styles.section}>
              <span className={styles.sectionTitle}>{t('metaDialogTransferHistory')}</span>
              <ul className={styles.history}>
                {history.map((entry, index) => (
                  <li key={`${entry.from}-${entry.to}-${String(entry.at)}-${String(index)}`}>
                    <span className={styles.historyRoute}>
                      {entry.from} → {entry.to}
                    </span>
                    <span className={styles.historyMeta}>
                      {[formatDateTime(entry.at), entry.mode].filter(Boolean).join(' · ')}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {data.stale ? <p className={styles.stale}>{t('metaDialogStale')}</p> : null}
        </>
      ) : (
        <p className={styles.empty}>{t('metaDialogEmpty')}</p>
      )}
    </Modal>
  )
}