import clsx from 'clsx'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import { absoluteUrl, clientErrorMessage, fetchJobResult, hasClientServer } from '../../services/client/api.js'
import {
  answerJobInputs,
  cancelJob,
  createPromptGuard,
  createTransferJob,
  watchJob,
} from '../../services/client/jobs.js'
import { useSources } from '../../services/client/sources.js'
import { isNativeDsSource, sourceKindOf } from '../../services/client/dsWeb.js'
import {
  copyOutcomeToast,
  copyRemoteSessionsToDevice,
  emptyCopyOutcome,
  type CopyOutcome,
} from '../../services/client/deviceCopy.js'
import { pushLocalSessionsToRelay } from '../../services/client/pushSession.js'
import { showToast } from '../base/toastState.js'
import { saveBlob } from '../../services/fileDownload.js'
import type {
  JobEvent,
  JobInfo,
  JobPhase,
  JobProgress,
  JobPrompt,
  JobPromptOption,
  JobStatus,
  SourceInfo,
  TransferMode,
  TransferRule,
} from '../../services/client/types.js'
import { useClientUi, type TransferRequestState } from '../../services/client/ui.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { Select } from '../base/Select.js'
import { formatBytes, formatTime } from './format.js'
import styles from './TransferDialog.module.css'

/**
 * 复制向导。
 *
 * 数据来源全部是 `useClientUi.transfer`（点会话菜单时由侧边栏写入），
 * 目标列表 = `useSources.sources` 去掉自身 + `bootstrap.transferMatrix` 里 `supported` 的方向；
 * 任务的确认 / 进度 / 结果都走统一 Job 协议（客户端不认识 prompt 的 code，只按 title/message/options 渲染）。
 */
export const TransferDialog = () => {
  const transfer = useClientUi((state) => state.transfer)
  if (!transfer) {
    return null
  }
  // 换一个会话就整体重置任务状态，避免串台
  return (
    <TransferContent
      key={`${transfer.source}|${transfer.sessionIds.join(',')}|${transfer.title}`}
      transfer={transfer}
    />
  )
}

type TransferTarget = { source: SourceInfo; rule: TransferRule }

type ButtonVariant = 'primary' | 'outlined' | 'danger' | 'dangerOutlined'

const phaseKey = (phase?: JobPhase): TranslationKey | null => {
  switch (phase) {
    case 'planning':
      return 'transferPhasePlanning'
    case 'preparing':
      return 'transferPhasePreparing'
    case 'transferring':
      return 'transferPhaseTransferring'
    case 'uploading':
      return 'transferPhaseUploading'
    case 'downloading':
      return 'transferPhaseDownloading'
    
    case 'finalizing':
      return 'transferPhaseFinalizing'
    case 'awaiting_upload':
      return 'transferPhaseAwaitingUpload'
    default:
      return null
  }
}

const statusKey = (status?: JobStatus): TranslationKey | null => {
  switch (status) {
    case 'queued':
      return 'transferStatusQueued'
    case 'running':
      return 'transferStatusRunning'
    case 'paused':
      return 'transferStatusPaused'
    case 'awaiting_input':
      return 'transferStatusAwaitingInput'
    case 'awaiting_upload':
      return 'transferStatusAwaitingUpload'
    case 'done':
      return 'transferStatusDone'
    case 'cancelled':
      return 'transferStatusCancelled'
    case 'error':
      return 'transferStatusError'
    default:
      return null
  }
}

const modeKey = (mode?: TransferMode): TranslationKey | null => {
  switch (mode) {
    case 'download':
      return 'transferModeDownload'
    case 'upload':
      return 'transferModeUpload'
    
    default:
      return null
  }
}

const unitKey = (unit?: JobProgress['unit']): TranslationKey | null => {
  switch (unit) {
    case 'message':
      return 'transferUnitMessage'
    case 'session':
      return 'transferUnitSession'
    case 'byte':
      return 'transferUnitByte'
    case 'file':
      return 'transferUnitFile'
    default:
      return null
  }
}

/** 服务端 options.style 只影响按钮样式 */
const optionVariant = (style?: JobPromptOption['style']): ButtonVariant => {
  switch (style) {
    case 'primary':
      return 'primary'
    case 'danger':
      return 'dangerOutlined'
    default:
      return 'outlined'
  }
}

/** 事件增量合并：按 seq 去重，只留最近 200 条 */
const mergeEvents = (current: JobEvent[], incoming: JobEvent[]): JobEvent[] => {
  const merged = new Map<number, JobEvent>()
  for (const event of current) {
    merged.set(event.seq, event)
  }
  for (const event of incoming) {
    merged.set(event.seq, event)
  }
  return [...merged.values()].sort((a, b) => a.seq - b.seq).slice(-200)
}

const clampPercent = (value: number): number => Math.max(0, Math.min(100, Math.round(value)))

const TransferContent = ({ transfer }: { transfer: TransferRequestState }) => {
  const t = useTranslate()
  const closeTransfer = useClientUi((state) => state.closeTransfer)
  const sources = useSources((state) => state.sources)
  const matrix = useSources((state) => state.bootstrap?.transferMatrix?.matrix)

  const [target, setTarget] = useState('')
  const [starting, setStarting] = useState(false)
  const [startError, setStartError] = useState('')
  const [job, setJob] = useState<JobInfo | null>(null)
  const [events, setEvents] = useState<JobEvent[]>([])
  const [pollError, setPollError] = useState('')
  /**
   * 正在提交选择的 prompt：提交后先把它从界面拿掉，等服务端回包确认已消费；
   * 8 秒内没被消费就放回来，避免提交被服务端拒绝后界面卡在「没有可选项」。
   */
  const [pendingPromptId, setPendingPromptId] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [answerError, setAnswerError] = useState('')
  const [applyToAll, setApplyToAll] = useState(false)
  const [confirmCancel, setConfirmCancel] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const stopRef = useRef<(() => void) | null>(null)
  const aliveRef = useRef(true)
  const abortRef = useRef<AbortController | null>(null)
  /** prompt 循环兜底：与「拉取全部」共用同一套签名与宽限（见 jobs.createPromptGuard） */
  const promptGuard = useRef(createPromptGuard())
  const stopGuardRef = useRef(false)
  const [serviceStalled, setServiceStalled] = useState(false)

  // 组件卸载（关闭弹窗 / 换会话）时一定要停轮询、中止复制，关闭后不再弹完成提示
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      stopRef.current?.()
      stopRef.current = null
      abortRef.current?.abort()
      abortRef.current = null
    }
  }, [])

  // 本地账号启动时不拉账号列表；打开复制向导时再补一次（目标与能力矩阵都来自 bootstrap）
  useEffect(() => {
    if (!useSources.getState().bootstrap) {
      void useSources.getState().connect()
    }
  }, [])

  const fromSource = useMemo(
    () => sources.find((item) => item.id === transfer.source) ?? null,
    [sources, transfer.source]
  )

  /** 源的展示名：本地就是「本机」，其余带类型后缀；目标下拉与详情都用它 */
  const describeSource = useCallback(
    (item: SourceInfo | null): string => {
      if (!item) {
        return transfer.source
      }
      if (item.kind === 'local') {
        return t('transferKindLocal')
      }
      if (item.kind === 'relay') {
        return t('transferKindRelay')
      }
      return `${item.label || item.id} · ${t('transferKindDs')}`
    },
    [t, transfer.source]
  )

  // 矩阵里的 from/to 用 kind（local / relay / ds），回退时按 id 前缀猜，别让源列表缺失时没有目标
  const fromKind = fromSource?.kind ?? sourceKindOf(transfer.source)

  /** 本机复制 / 推送到服务器共用同一句完成提示 */
  const showCopyDone = (outcome: CopyOutcome) => {
    const toast = copyOutcomeToast(outcome)
    showToast({ key: toast.key, params: toast.params })
  }

  // 目标 = 其它源里「服务端矩阵声明支持」的方向
  const targets = useMemo<TransferTarget[]>(() => {
    const rules = matrix ?? []
    const list: TransferTarget[] = []
    for (const source of sources) {
      if (source.id === transfer.source || source.enabled === false || source.kind === 'local') {
        continue
      }
      // 本机/本地 DS 上传到服务器 API 走专用导入接口，不用服务端 transfer
      if (
        (transfer.source === 'local' || isNativeDsSource(transfer.source)) &&
        source.kind === 'relay'
      ) {
        continue
      }
      const rule = rules.find(
        (item) =>
          item.supported === true &&
          (item.from === fromKind || item.from === transfer.source) &&
          (item.to === source.kind || item.to === source.id)
      )
      // 只保留直接复制（下载 / 上传）；服务端重放属于「迁移」，已从界面移除
      if (rule && (rule.mode === 'download' || rule.mode === 'upload')) {
        list.push({ source, rule })
      }
    }
    return list
  }, [matrix, sources, transfer.source, fromKind])

  const hasRelay = hasClientServer() || sources.some((item) => item.kind === 'relay' && item.enabled !== false)
  const hasOtherDs = sources.some((item) => item.kind === 'ds' && item.id !== transfer.source)
  const deviceTarget = transfer.source !== 'local'
  // 本地/本地 DS 只能推送到服务器 API；没有中继时不再伪造一个不可用的目标
  const pushTarget = (transfer.source === 'local' || isNativeDsSource(transfer.source)) && hasRelay
  const noServerAccount = transfer.source === 'local' && !hasRelay && !hasOtherDs
  const targetOptions = useMemo(
    () => [
      ...(deviceTarget ? [{ value: '__device__', label: t('transferTargetDevice') }] : []),
      ...(pushTarget
        ? [{ value: '__relay__', label: t('transferPushRelayTarget') }]
        : []),
      ...targets.map((item) => ({
        value: item.source.id,
        label: describeSource(item.source),
      })),
    ],
    [deviceTarget, pushTarget, targets, t, describeSource]
  )

  // 默认选中第一个可用目标；目标消失时同步纠正
  useEffect(() => {
    if (targetOptions.length > 0 && !targetOptions.some((item) => item.value === target)) {
      setTarget(targetOptions[0].value)
    }
  }, [targetOptions, target])

  const selected = targets.find((item) => item.source.id === target) ?? null
  const rule = selected?.rule ?? null

  // 服务端确认消费掉这个 prompt 后（从 job.prompts 里消失），解除「提交中」占位
  useEffect(() => {
    if (!pendingPromptId || !job) {
      return
    }
    if (!(job.prompts ?? []).some((item) => item.id === pendingPromptId)) {
      setPendingPromptId('')
    }
  }, [job, pendingPromptId])

  // 兜底：提交后 8 秒仍没被消费就把选项放回来，避免界面卡在「等待确认」上没有按钮
  useEffect(() => {
    if (!pendingPromptId) {
      return
    }
    const timer = window.setTimeout(() => setPendingPromptId(''), 8000)
    return () => window.clearTimeout(timer)
  }, [pendingPromptId])

  /**
   * 服务端没有消费用户的选择、又发回同一个 prompt（2.19.0 已知缺陷）：
   * 停轮询、取消任务并给出说明，绝不重复回答造成死循环。
   */
  const stopForLoop = async (jobId: string) => {
    if (stopGuardRef.current) {
      return
    }
    stopGuardRef.current = true
    setServiceStalled(true)
    stopRef.current?.()
    stopRef.current = null
    try {
      const response = await cancelJob(jobId)
      if (response.job) {
        setJob(response.job)
      }
    } catch (error) {
      setPollError(clientErrorMessage(error))
    }
  }

  const startWatch = (jobId: string) => {
    stopRef.current?.()
    stopRef.current = watchJob(jobId, {
      intervalMs: 900,
      onUpdate: (updated, incoming) => {
        setPollError('')
        setJob(updated)
        if (incoming && incoming.length > 0) {
          setEvents((current) => mergeEvents(current, incoming))
        }
        // 同一个 prompt 又回来了且已过宽限期 = 提交的选择没被消费，直接收尾
        if (
          updated.status === 'awaiting_input' &&
          (updated.prompts ?? []).some((item) => promptGuard.current.isLoop(item))
        ) {
          void stopForLoop(updated.id)
        }
      },
      onDone: () => {
        stopRef.current = null
      },
      onError: (error) => {
        setPollError(clientErrorMessage(error))
      },
    })
  }

  const start = async () => {
    if (starting) {
      return
    }
    if (target === '__device__') {
      setStarting(true)
      setStartError('')
      const controller = new AbortController()
      abortRef.current = controller
      try {
        const outcome = await copyRemoteSessionsToDevice(transfer.source, transfer.sessionIds, {
          signal: controller.signal,
        })
        if (!aliveRef.current || controller.signal.aborted) {
          return
        }
        if (outcome.created + outcome.updated === 0) {
          throw new Error(t('transferCopyDeviceFailed'))
        }
        showCopyDone(outcome)
        handleClose()
      } catch (error) {
        if (aliveRef.current && !controller.signal.aborted) {
          setStartError(clientErrorMessage(error))
        }
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null
        }
        if (aliveRef.current) {
          setStarting(false)
        }
      }
      return
    }
    if (target === '__relay__') {
      setStarting(true)
      setStartError('')
      const controller = new AbortController()
      abortRef.current = controller
      try {
        const outcome = await pushLocalSessionsToRelay(transfer.source, transfer.sessionIds, {
          signal: controller.signal,
        })
        if (!aliveRef.current || controller.signal.aborted) {
          return
        }
        if (outcome.created + outcome.updated === 0) {
          throw new Error(t('transferCopyDeviceFailed'))
        }
        showCopyDone(outcome)
        void useSources.getState().refreshSessions('relay', { force: true })
        handleClose()
      } catch (error) {
        if (aliveRef.current && !controller.signal.aborted) {
          setStartError(clientErrorMessage(error))
        }
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null
        }
        if (aliveRef.current) {
          setStarting(false)
        }
      }
      return
    }
    if (!selected) {
      return
    }
    setStarting(true)
    setStartError('')
    setAnswerError('')
    setPollError('')
    setPendingPromptId('')
    setApplyToAll(false)
    setServiceStalled(false)
    promptGuard.current.reset()
    stopGuardRef.current = false
    const controller = new AbortController()
    abortRef.current = controller
    try {
      const response = await createTransferJob({
        from: { source: transfer.source, sessionIds: transfer.sessionIds },
        to: { source: selected.source.id },
        mode:
          selected.rule.mode && selected.rule.mode !== 'unsupported'
            ? selected.rule.mode
            : undefined,
        policy: { onConflict: 'ask', includeAttachments: true, preserveTimestamps: true },
      })
      if (!aliveRef.current || controller.signal.aborted) {
        // 创建请求返回时弹窗已关闭：把刚建的任务取消掉，绝不继续轮询或弹完成提示
        void cancelJob(response.job.id).catch(() => undefined)
        return
      }
      setJob(response.job)
      setEvents(response.job.events ?? [])
      startWatch(response.job.id)
    } catch (error) {
      if (aliveRef.current && !controller.signal.aborted) {
        setStartError(clientErrorMessage(error))
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null
      }
      if (aliveRef.current) {
        setStarting(false)
      }
    }
  }

  const answer = async (prompt: JobPrompt, optionId: string) => {
    if (!job || submitting) {
      return
    }
    const guard = promptGuard.current
    // 同一个 prompt 已经答过：别再发一次，直接把循环收掉
    if (guard.hasAnswered(prompt)) {
      await stopForLoop(job.id)
      return
    }
    guard.markAnswered(prompt)
    setSubmitting(true)
    setAnswerError('')
    setPendingPromptId(prompt.id)
    try {
      const response = await answerJobInputs(
        job.id,
        [{ promptId: prompt.id, optionId }],
        applyToAll
      )
      if (response.job) {
        setJob(response.job)
        // 服务端重新规划后又发回同一个 prompt 且已过宽限期：选择没被消费，取消任务（2.19.0 缺陷）
        if ((response.job.prompts ?? []).some((item) => guard.isLoop(item))) {
          await stopForLoop(response.job.id)
        }
      }
    } catch (error) {
      // 提交失败：把签名和占位都回滚，让用户能重新选
      guard.unmark(prompt)
      setPendingPromptId('')
      setAnswerError(clientErrorMessage(error))
    } finally {
      setSubmitting(false)
    }
  }

  const stopJob = async () => {
    if (!job || cancelling) {
      return
    }
    setCancelling(true)
    try {
      const response = await cancelJob(job.id)
      if (response.job) {
        setJob(response.job)
      }
      setConfirmCancel(false)
    } catch (error) {
      setPollError(clientErrorMessage(error))
    } finally {
      setCancelling(false)
    }
  }

  const handleClose = () => {
    stopRef.current?.()
    stopRef.current = null
    closeTransfer()
  }

  const openDownload = async () => {
    if (!job) {
      return
    }
    try {
      const explicitUrl = typeof result?.downloadUrl === 'string' ? result.downloadUrl : ''
      const { blob, name } = await fetchJobResult(job.id, explicitUrl)
      await saveBlob(blob, name, blob.type || 'application/octet-stream')
    } catch (error) {
      console.warn('transfer download failed', error)
      showToast({ key: 'downloadFailed', type: 'error' })
    }
  }

  const status = job?.status
  const finished = status === 'done' || status === 'cancelled' || status === 'error'
  const active = job !== null && !finished
  const progress = job?.progress
  const done = progress?.done
  const total = progress?.total
  const rawPercent = progress?.percent
  const percent =
    typeof rawPercent === 'number' && Number.isFinite(rawPercent)
      ? clampPercent(rawPercent)
      : typeof done === 'number' && typeof total === 'number' && total > 0
        ? clampPercent((done * 100) / total)
        : null
  const unitLabel = (() => {
    const key = unitKey(progress?.unit)
    return key ? t(key) : ''
  })()
  const prompts = job?.prompts ?? []
  // 队列逐个显示：提交中先隐藏，服务端消费掉或超时后再显示队首
  const currentPrompt =
    status === 'awaiting_input' && !pendingPromptId ? (prompts[0] ?? null) : null
  const waitingForServer = status === 'awaiting_input' && currentPrompt === null
  const result = job?.result ?? null
  /** Job 的 result → 统一复制结果，界面文案与「复制到本机 / 推送」共用一套 */
  const jobOutcome: CopyOutcome | null = result
    ? {
        ...emptyCopyOutcome(),
        created: Number(result.created) || 0,
        updated: Number(result.updated) || 0,
        skipped: Number(result.skipped) || 0,
        failed: Number(result.failed) || 0,
        missingFiles: Number(result.missingFiles) || 0,
      }
    : null
  const estimated = job?.plan?.estimated ?? null
  const downloadUrl = (() => {
    if (!job) {
      return ''
    }
    const serverUrl = result?.downloadUrl
    if (typeof serverUrl === 'string' && serverUrl) {
      return absoluteUrl(serverUrl)
    }
    return job.actions?.download ? job.id : ''
  })()
  const recentEvents = events.slice(-6)
  const errorMessage = (() => {
    if (!job) {
      return ''
    }
    if (job.error?.message) {
      return job.error.message
    }
    const lastError = [...events].reverse().find((event) => event.level === 'error')
    return lastError?.message ?? ''
  })()

  const phaseText = (() => {
    if (!job) {
      return ''
    }
    const fromStatus = statusKey(job.status)
    // 终态与非运行态优先按 status 说，避免 ended 时还显示「正在传输」
    const settled =
      job.status === 'done' ||
      job.status === 'cancelled' ||
      job.status === 'error' ||
      job.status === 'awaiting_input' ||
      job.status === 'awaiting_upload' ||
      job.status === 'paused'
    if (settled) {
      return fromStatus ? t(fromStatus) : t('transferInProgress')
    }
    const fromPhase = phaseKey(
      job.phase ?? (progress as { phase?: JobPhase } | null | undefined)?.phase
    )
    if (fromPhase) {
      return t(fromPhase)
    }
    return fromStatus ? t(fromStatus) : t('transferInProgress')
  })()

  const estimateText = (() => {
    if (!estimated) {
      return ''
    }
    const parts: string[] = []
    if (typeof estimated.sessions === 'number' && estimated.sessions > 0) {
      parts.push(t('transferEstSessions', { count: estimated.sessions }))
    }
    if (typeof estimated.messages === 'number' && estimated.messages > 0) {
      parts.push(t('transferEstMessages', { count: estimated.messages }))
    }
    const size = formatBytes(estimated.bytes)
    if (size) {
      parts.push(size)
    }
    if (typeof estimated.seconds === 'number' && estimated.seconds > 0) {
      parts.push(t('transferEstSeconds', { seconds: estimated.seconds }))
    }
    return parts.join(' · ')
  })()

  const outcomes = jobOutcome
    ? [
        { key: 'transferOutcomeCreated' as TranslationKey, value: jobOutcome.created },
        { key: 'transferOutcomeUpdated' as TranslationKey, value: jobOutcome.updated },
        { key: 'transferOutcomeSkipped' as TranslationKey, value: jobOutcome.skipped },
        { key: 'transferOutcomeFailed' as TranslationKey, value: jobOutcome.failed },
      ].filter((item) => item.value > 0)
    : []

  const footer = active ? (
    confirmCancel ? (
      <>
        <Button
          variant="outlined"
          size="m"
          disabled={cancelling}
          onClick={() => setConfirmCancel(false)}
        >
          {t('cancel')}
        </Button>
        <Button variant="danger" size="m" disabled={cancelling} onClick={() => void stopJob()}>
          {t('transferCancelYes')}
        </Button>
      </>
    ) : (
      <>
        <Button variant="outlined" size="m" onClick={handleClose}>
          {t('close')}
        </Button>
        <Button variant="dangerOutlined" size="m" onClick={() => setConfirmCancel(true)}>
          {t('transferCancelAction')}
        </Button>
      </>
    )
  ) : job ? (
    <>
      {downloadUrl ? (
        <Button variant="outlined" size="m" onClick={() => void openDownload()}>
          {t('transferDownloadResult')}
        </Button>
      ) : null}
      <Button size="m" onClick={handleClose}>
        {t('transferCloseAfterDone')}
      </Button>
    </>
  ) : (
    <>
      <Button variant="outlined" size="m" onClick={handleClose}>
        {t('cancel')}
      </Button>
      <Button size="m" disabled={targetOptions.length === 0 || starting} onClick={() => void start()}>
        {starting ? t('transferInProgress') : t('transferConfirmStart')}
      </Button>
    </>
  )

  return (
    <Modal
      title={t('transferDialogTitle')}
      closable
      className={styles.dialog}
      mainClassName={styles.body}
      onClose={handleClose}
      footer={footer}
    >
      {!job ? (
        <>
          <div className={styles.panel}>
            <span className={styles.conversation}>
              {transfer.title || t('transferConversationLabel')}
            </span>
            <div className={styles.row}>
              <span className={styles.fieldLabel}>{t('transferSourceLabel')}</span>
              <span className={styles.fieldValue}>{describeSource(fromSource)}</span>
            </div>
          </div>
          <div className={styles.field}>
            <span className={styles.fieldLabel}>{t('transferTargetLabel')}</span>
            {targetOptions.length > 0 ? (
              <Select
                value={target}
                options={targetOptions}
                onChange={setTarget}
                placeholder={t('transferPickHint')}
                ariaLabel={t('transferTargetLabel')}
                disabled={starting}
              />
            ) : (
              <p className={styles.state}>
                {noServerAccount
                  ? t('transferNoServerAccount')
                  : matrix
                    ? t('transferNoTargetsHint')
                    : t('transferMatrixMissing')}
              </p>
            )}
          </div>
          {rule && modeKey(rule.mode) ? (
            <div className={styles.modeRow}>
              <span className={styles.mode}>{t(modeKey(rule.mode) as TranslationKey)}</span>
              {rule.experimental ? (
                <span className={styles.badge}>{t('transferExperimentalTag')}</span>
              ) : null}
            </div>
          ) : null}
          {rule?.warnings && rule.warnings.length > 0 ? (
            <div className={styles.notes}>
              <span className={styles.notesTitle}>{t('transferNotesTitle')}</span>
              <ul className={styles.noteList}>
                {rule.warnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {startError ? (
            <p className={styles.error}>
              {t('transferStartFailed')}: {startError}
            </p>
          ) : null}
        </>
      ) : (
        <>
          <div className={styles.panel}>
            <span className={styles.conversation}>
              {transfer.title || t('transferConversationLabel')}
            </span>
            <div className={styles.row}>
              <span className={styles.fieldLabel}>{t('transferSourceLabel')}</span>
              <span className={styles.fieldValue}>{describeSource(fromSource)}</span>
            </div>
            <div className={styles.row}>
              <span className={styles.fieldLabel}>{t('transferTargetLabel')}</span>
              <span className={styles.fieldValue}>
                {selected ? describeSource(selected.source) : (job.plan?.to?.label ?? '')}
              </span>
            </div>
          </div>
          <div className={styles.progress}>
            <div className={styles.progressHead}>
              <span>{phaseText}</span>
              {percent !== null ? (
                <span className={styles.progressPercent}>{percent}%</span>
              ) : null}
            </div>
            <div className={styles.track}>
              <div
                className={clsx(styles.fill, percent === null && styles.fillIndeterminate)}
                style={percent === null ? undefined : { width: `${percent}%` }}
              />
            </div>
            {typeof done === 'number' && typeof total === 'number' && total > 0 ? (
              <div className={styles.progressMeta}>
                <span>{t('transferProgressCount', { done, total, unit: unitLabel })}</span>
                {typeof progress?.etaSec === 'number' && progress.etaSec > 0 ? (
                  <span>{t('transferEtaSeconds', { seconds: progress.etaSec })}</span>
                ) : null}
                {typeof progress?.bytes === 'number' && progress.bytes > 0 ? (
                  <span>
                    {formatBytes(progress.bytes)}
                    {typeof progress.bytesTotal === 'number' && progress.bytesTotal > 0
                      ? ` / ${formatBytes(progress.bytesTotal)}`
                      : ''}
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
          {estimated ? (
            <div className={styles.estimate}>
              <span className={styles.fieldLabel}>{t('transferEstimated')}</span>
              <span className={styles.estimateText}>{estimateText}</span>
              {estimated.costWarn ? (
                <span className={styles.costWarn}>{estimated.costWarn}</span>
              ) : null}
            </div>
          ) : null}
          {currentPrompt ? (
            <div
              className={clsx(
                styles.prompt,
                currentPrompt.level === 'warning' && styles.promptWarning,
                currentPrompt.level === 'error' && styles.promptError
              )}
            >
              <span className={styles.promptTitle}>{currentPrompt.title}</span>
              <p className={styles.promptMessage}>{currentPrompt.message}</p>
              {currentPrompt.options.length > 0 ? (
                <div className={styles.promptOptions}>
                  {currentPrompt.options.map((option) => (
                    <Button
                      key={option.id}
                      variant={optionVariant(option.style)}
                      size="m"
                      disabled={submitting}
                      onClick={() => void answer(currentPrompt, option.id)}
                    >
                      {option.label}
                    </Button>
                  ))}
                </div>
              ) : (
                <p className={styles.state}>{t('transferPromptNoOptions')}</p>
              )}
              {currentPrompt.options.length > 1 ? (
                <label className={styles.applyAll}>
                  <input
                    type="checkbox"
                    checked={applyToAll}
                    disabled={submitting}
                    onChange={(event) => setApplyToAll(event.target.checked)}
                  />
                  <span>{t('transferPromptApplyAll')}</span>
                </label>
              ) : null}
              {submitting ? <span className={styles.state}>{t('transferSubmitting')}</span> : null}
              {answerError ? (
                <p className={styles.error}>
                  {t('transferAnswerFailed')}: {answerError}
                </p>
              ) : null}
            </div>
          ) : null}
          {waitingForServer ? (
            <p className={styles.state}>{t('transferPromptWaiting')}</p>
          ) : null}
          {outcomes.length > 0 ? (
            <div className={styles.result}>
              {outcomes.map((item) => (
                <span key={item.key} className={styles.resultItem}>
                  <span className={styles.resultValue}>{String(item.value)}</span>
                  <span>{t(item.key)}</span>
                </span>
              ))}
            </div>
          ) : null}
          {result?.errors && result.errors.length > 0 ? (
            <div className={styles.notes}>
              <span className={styles.notesTitle}>{t('transferErrorsTitle')}</span>
              <ul className={styles.noteList}>
                {result.errors.map((item, index) => (
                  <li key={`${item.code ?? 'error'}-${String(index)}`} className={styles.errorItem}>
                    {item.message}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {status === 'error' && errorMessage ? (
            <p className={styles.error}>{errorMessage}</p>
          ) : null}
          {serviceStalled ? (
            <p className={styles.error}>{t('transferServerStalled')}</p>
          ) : null}
          {recentEvents.length > 0 ? (
            <div className={styles.eventsBlock}>
              <span className={styles.notesTitle}>{t('transferEventsTitle')}</span>
              <ul className={styles.events}>
                {recentEvents.map((event) => (
                  <li
                    key={event.seq}
                    className={clsx(
                      styles.event,
                      event.level === 'error' && styles.eventError,
                      event.level === 'warn' && styles.eventWarn
                    )}
                  >
                    <span className={styles.eventTime}>{formatTime(event.at)}</span>
                    <span className={styles.eventMessage}>{event.message}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {confirmCancel ? (
            <p className={styles.confirm}>{t('transferCancelConfirm')}</p>
          ) : null}
          {pollError ? (
            <p className={styles.error}>
              {t('transferPollFailed')}: {pollError}
            </p>
          ) : null}
          {active ? <p className={styles.note}>{t('transferCloseHint')}</p> : null}
        </>
      )}
    </Modal>
  )
}