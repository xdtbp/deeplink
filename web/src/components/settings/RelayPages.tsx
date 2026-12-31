import { useEffect, useRef, useState } from 'react'
import { createId } from '../../utils/id.js'
import { clsx } from '../../utils/clsx.js'
import { useTranslate } from '../../i18n/index.js'
import {
  findServer,
  normalizeUrl,
  relayKey,
  testRelay,
  useRelay,
  type RelayServer,
} from '../../services/relay.js'
import { IconChevronRightOutline14 } from '../base/icons.js'
import { Select } from '../base/Select.js'
import { Hint } from '../base/Hint.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { showToast } from '../base/toastState.js'
import {
  interfaceOptions,
  interfaceRefValue,
  parseInterfaceValue,
  resolveServiceRefs,
} from '../../services/interfaceTargets.js'
import type { InterfaceRef, ServiceKind } from '../../services/relay.js'
import {
  downloadLocalAsrModel,
  LOCAL_ASR_MODELS,
  LOCAL_SPEECH_VALUE,
  localAsrStatus,
  localAsrSupported,
  subscribeLocalAsrStatus,
} from '../../services/localAsr.js'
import styles from './Settings.module.css'

/**
 * 设置里的二级页面：从右侧滑入，退出时向左滑出（closing）。
 * 背景和设置弹窗用同一层（bg-layer-2），深浅色都不会割裂；
 * 不新开弹层，所以不会叠第二层模糊。
 */
export const SubPage = ({
  title,
  onBack,
  action,
  closing = false,
  zIndex,
  children,
}: {
  title: string
  onBack: () => void
  action?: React.ReactNode
  closing?: boolean
  zIndex?: number
  children: React.ReactNode
}) => {
  const t = useTranslate()
  return (
    <div className={clsx(styles.subPage, closing && styles.subPageClosing)} style={{ zIndex }}>
      <div className={styles.subPageHead}>
        <button
          type="button"
          className={styles.subPageBack}
          onClick={onBack}
          aria-label={t('relayBack')}
        >
          <span className={styles.subPageBackIcon} aria-hidden>
            <IconChevronRightOutline14 />
          </span>
          <span>{t('relayBack')}</span>
        </button>
        <div className={styles.subPageTitle}>{title}</div>
        <div className={styles.subPageAction}>{action}</div>
      </div>
      <div className={styles.subPageBody}>{children}</div>
    </div>
  )
}

/** 中继服务器列表：整行可点进入编辑，右侧删除需二次确认 */
export const RelayListPage = ({
  onBack,
  onEdit,
  closing,
  zIndex,
}: {
  onBack: () => void
  onEdit: (id: string | null) => void
  closing?: boolean
  zIndex?: number
}) => {
  const t = useTranslate()
  const servers = useRelay((state) => state.servers)
  const removeServer = useRelay((state) => state.removeServer)
  const [confirmId, setConfirmId] = useState<string | null>(null)

  return (
    <SubPage
      title={t('relaySectionTitle')}
      onBack={onBack}
      closing={closing}
      zIndex={zIndex}
      action={
        <button
          type="button"
          className={styles.subPageAdd}
          onClick={() => onEdit(null)}
          aria-label={t('relayAddTitle')}
        >
          +
        </button>
      }
    >
      {servers.length === 0 ? (
        <div className={styles.subPageEmpty}>{t('relayEmpty')}</div>
      ) : (
        <div className={styles.subPageList}>
          {servers.map((server) => (
            <div
              key={server.id}
              className={styles.relayItem}
              role="button"
              tabIndex={0}
              onClick={() => onEdit(server.id)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  onEdit(server.id)
                }
              }}
            >
              <div className={styles.relayItemMain}>
                <div className={styles.relayItemName}>{server.name || server.url}</div>
                <div
                  className={clsx(styles.description, server.lastStatus === 'error' && styles.error)}
                >
                  {server.lastStatus === 'ok'
                    ? t('relayStatusOk')
                    : server.lastStatus === 'error'
                      ? server.lastError || t('relayStatusError')
                      : server.url}
                </div>
              </div>
              {confirmId === server.id ? (
                <div
                  className={styles.relayItemActions}
                  onClick={(event) => event.stopPropagation()}
                >
                  <button
                    type="button"
                    className={styles.relayDanger}
                    onClick={() => {
                      removeServer(server.id)
                      setConfirmId(null)
                      showToast({ key: 'relayDeleted' })
                    }}
                  >
                    {t('relayConfirmDelete')}
                  </button>
                  <button
                    type="button"
                    className={styles.relayGhost}
                    onClick={() => setConfirmId(null)}
                  >
                    {t('cancel')}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className={styles.relayDanger}
                  onClick={(event) => {
                    event.stopPropagation()
                    setConfirmId(server.id)
                  }}
                >
                  {t('relayDelete')}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      <a
        className={styles.relayDownloadLink}
        href="https://github.com/xdtbp/deeplink-relay-server"
        target="_blank"
        rel="noreferrer"
      >
        {t('onboardingRelayDownload')}
      </a>
    </SubPage>
  )
}

/** 新增 / 编辑中继：地址、账号、密码，保存前先测一次连接 */
export const RelayEditPage = ({
  relayId,
  onBack,
  closing,
  zIndex,
}: {
  relayId: string | null
  onBack: () => void
  closing?: boolean
  zIndex?: number
}) => {
  const t = useTranslate()
  const saveServer = useRelay((state) => state.saveServer)
  const server = relayId ? findServer(relayId) : null
  const [name, setName] = useState(server?.name ?? '')
  const [url, setUrl] = useState(server?.url ?? '')
  const [key, setKey] = useState(relayKey(server ?? ({ key: '' } as RelayServer)))
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  // 新增时先固定一个 id：保存与测试要写回同一条记录
  const idRef = useRef(server?.id ?? createId())
  const aliveRef = useRef(true)
  const closingRef = useRef(closing)
  closingRef.current = closing
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const draft = (): RelayServer => ({
    id: idRef.current,
    name: name.trim() || normalizeUrl(url).replace(/^https?:\/\//, ''),
    url: normalizeUrl(url),
    key: key.trim(),
    userName: server?.userName ?? '',
    lastStatus: 'unknown',
    lastError: '',
    lastCheckedAt: 0,
  })

  const onTest = async () => {
    const target = draft()
    if (!target.url || !target.key) {
      setStatus(t('relayFillAll'))
      return
    }
    setBusy(true)
    const result = await testRelay(target)
    if (!aliveRef.current || closingRef.current) {
      return
    }
    setBusy(false)
    setStatus(result.message)
  }

  const onSave = async () => {
    const target = draft()
    if (!target.url || !target.key) {
      setStatus(t('relayFillAll'))
      return
    }
    setBusy(true)
    const result = await testRelay(target)
    if (!aliveRef.current || closingRef.current) {
      return
    }
    setBusy(false)
    if (result.ok) {
      saveServer(target)
      showToast({ key: 'relaySaved' })
      onBack()
    } else {
      setStatus(result.message)
    }
  }

  return (
    <SubPage
      title={server ? t('relayEditTitle') : t('relayAddTitle')}
      onBack={() => {
        if (!busy) {
          onBack()
        }
      }}
      closing={closing}
      zIndex={zIndex}
      action={
        <button type="button" className={styles.subPagePrimary} disabled={busy} onClick={onSave}>
          {t('relaySave')}
        </button>
      }
    >
      <div className={styles.relayForm}>
        <label className={styles.relayField}>
          <span>{t('relayName')}</span>
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={t('relayNamePlaceholder')}
          />
        </label>
        <label className={styles.relayField}>
          <span>{t('relayUrl')}</span>
          <input
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            placeholder="https://relay.example.com:8443"
            inputMode="url"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
          />
        </label>
        <label className={styles.relayField}>
          <span>{t('relayKey')}</span>
          <input
            value={key}
            onChange={(event) => setKey(event.target.value)}
            placeholder="shr_..."
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
          />
        </label>
        <div className={styles.relayFormActions}>
          <button type="button" className={styles.relayGhost} disabled={busy} onClick={onTest}>
            {busy ? t('relayTesting') : t('relayTest')}
          </button>
        </div>
        {status ? <div className={styles.description}>{status}</div> : null}
        <div className={styles.description}>{t('relayKeyHint')}</div>
      </div>
    </SubPage>
  )
}

const SERVICE_KINDS: ServiceKind[] = ['search', 'parse', 'speech']
const SERVICE_LABEL: Record<ServiceKind, 'relayKindSearch' | 'relayKindParse' | 'relayKindSpeech'> = {
  search: 'relayKindSearch',
  parse: 'relayKindParse',
  speech: 'relayKindSpeech',
}
const SERVICE_HINT: Record<ServiceKind, 'relayKindSearchHint' | 'relayKindParseHint' | 'relayKindSpeechHint'> = {
  search: 'relayKindSearchHint',
  parse: 'relayKindParseHint',
  speech: 'relayKindSpeechHint',
}



/** 接口设置：自动跟随模型，或为搜索/解析/语音配置有序接口列表 */
export const RoutesPage = ({
  onBack,
  closing,
  zIndex,
}: {
  onBack: () => void
  closing?: boolean
  zIndex?: number
}) => {
  const t = useTranslate()
  const followChatRoute = useRelay((state) => state.followChatRoute)
  const setFollowChatRoute = useRelay((state) => state.setFollowChatRoute)
  const interfaceRoutes = useRelay((state) => state.interfaceRoutes)
  const setInterfaceRoutes = useRelay((state) => state.setInterfaceRoutes)
  const dsSpeechRef = useRelay((state) => state.dsSpeechRef)
  const setDsSpeechRef = useRelay((state) => state.setDsSpeechRef)
  const localAsrModel = useRelay((state) => state.localAsrModel)
  const setLocalAsrModel = useRelay((state) => state.setLocalAsrModel)
  const [confirmOff, setConfirmOff] = useState(false)
  const options = interfaceOptions()
  const dsSpeechOptions = [
    ...options,
    { value: LOCAL_SPEECH_VALUE, label: t('localSpeech'), ref: { kind: 'local' as const, id: 'local' } },
  ]
  // 全新安装默认不写入任何 DS 语音接口，只有用户主动选择后才保存；运行时会按默认顺序回落
  const configuredDsValue = dsSpeechRef ? interfaceRefValue(dsSpeechRef) : ''
  const dsSpeechValue = dsSpeechOptions.some((option) => option.value === configuredDsValue)
    ? configuredDsValue
    : ''
  const localAsrSelected = dsSpeechValue === LOCAL_SPEECH_VALUE
  const [asrStatus, setAsrStatus] = useState(() => localAsrStatus(localAsrModel))

  useEffect(() => {
    if (!localAsrSelected) {
      return
    }
    const refresh = () => setAsrStatus(localAsrStatus(localAsrModel))
    refresh()
    const unsubscribe = subscribeLocalAsrStatus((payload) => {
      if (payload.modelId !== localAsrModel) {
        return
      }
      setAsrStatus((prev) => ({
        ...prev,
        ready: payload.state === 'ready',
        downloading: payload.state === 'downloading',
        progress:
          payload.state === 'ready' ? 100 : payload.progress ?? prev.progress,
        error: payload.state === 'error' ? payload.error : undefined,
      }))
    })
    const timer = window.setInterval(refresh, 1000)
    return () => {
      unsubscribe()
      window.clearInterval(timer)
    }
  }, [localAsrSelected, localAsrModel])

  const selectLocalAsrModel = (modelId: string) => {
    setLocalAsrModel(modelId)
    const status = localAsrStatus(modelId)
    setAsrStatus(status)
    if (localAsrSupported() && !status.ready && !status.downloading) {
      downloadLocalAsrModel(modelId)
      setAsrStatus((prev) => ({
        ...prev,
        downloading: true,
        progress: 0,
        error: undefined,
      }))
    }
  }

  const updateRefs = (kind: ServiceKind, refs: InterfaceRef[]) => {
    setInterfaceRoutes(kind, refs)
  }

  const confirmDisableFollow = () => {
    for (const kind of SERVICE_KINDS) {
      // 关闭自动时用当前自动出口作为初始顺序
      setInterfaceRoutes(kind, resolveServiceRefs(kind))
    }
    setFollowChatRoute(false)
    setConfirmOff(false)
  }

  return (
    <SubPage title={t('relayRoutesTitle')} onBack={onBack} closing={closing} zIndex={zIndex}>
      <div className={styles.subPageList}>
        <div className={styles.relayRouteRow}>
          <div className={styles.relayRouteText}>
            <div className={styles.label}>
              {t('relayFollowModel')}
              <Hint text={t('relayFollowModelHint')} />
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={followChatRoute}
            aria-label={t('relayFollowModel')}
            className={clsx(styles.switch, followChatRoute && styles.switchOn)}
            onClick={() => {
              if (followChatRoute) {
                setConfirmOff(true)
              } else {
                setFollowChatRoute(true)
              }
            }}
          >
            <span className={styles.switchKnob} />
          </button>
        </div>

        {!followChatRoute ? (
          <>
            {SERVICE_KINDS.map((kind) => {
              const current = interfaceRoutes[kind][0]
              const value = current ? interfaceRefValue(current) : options[0]?.value ?? ''
              const known = options.some((option) => option.value === value)
              return (
                <div key={kind} className={styles.relayRouteRow}>
                  <div className={styles.relayRouteText}>
                    <div className={styles.label}>
                      {t(SERVICE_LABEL[kind])}
                      <Hint text={t(SERVICE_HINT[kind])} />
                    </div>
                  </div>
                  {options.length > 0 ? (
                    <div className={styles.routeDsSpeechSelect}>
                      <Select
                        ariaLabel={t(SERVICE_LABEL[kind])}
                        value={known ? value : options[0].value}
                        options={options}
                        onChange={(next) => {
                          const ref = parseInterfaceValue(next)
                          if (ref) {
                            updateRefs(kind, [ref])
                          }
                        }}
                      />
                    </div>
                  ) : null}
                </div>
              )
            })}
            {options.length === 0 ? (
              <div className={styles.subPageEmpty}>{t('relayInterfaceEmpty')}</div>
            ) : null}
          </>
        ) : null}

        <div className={styles.relayRouteRow}>
          <div className={styles.relayRouteText}>
            <div className={styles.label}>
              {t('relayDsSpeech')}
              <Hint text={t('relayDsSpeechHint')} />
            </div>
          </div>
          <div className={styles.routeDsSpeechSelect}>
            <Select
              ariaLabel={t('relayDsSpeech')}
              value={dsSpeechValue}
              options={dsSpeechOptions}
              onChange={(value) => {
                const ref = parseInterfaceValue(value)
                if (ref) {
                  setDsSpeechRef(ref)
                }
              }}
            />
          </div>
        </div>
        {localAsrSelected ? (
          <>
            <div className={styles.relayRouteRow}>
              <div className={styles.relayRouteText}>
                <div className={styles.label}>
                  {t('localAsrConfig')}
                  <Hint text={t('localAsrConfigHint')} />
                </div>
              </div>
              <div className={styles.routeLocalAsrSelect}>
                <Select
                  ariaLabel={t('localAsrConfig')}
                  value={localAsrModel}
                  options={LOCAL_ASR_MODELS.map((model) => ({
                    value: model.id,
                    label: t(model.labelKey),
                  }))}
                  onChange={selectLocalAsrModel}
                />
              </div>
            </div>
            <div className={styles.description}>
              {!localAsrSupported()
                ? t('localAsrUnsupported')
                : asrStatus.ready
                  ? t('localAsrReady')
                  : asrStatus.downloading
                    ? t('localAsrDownloading')
                    : asrStatus.error
                      ? `${t('localAsrNotReady')}: ${asrStatus.error}`
                      : t('localAsrNotReady')}
            </div>
            {localAsrSupported() && !asrStatus.ready && !asrStatus.downloading ? (
              <button
                type="button"
                className={styles.localAsrDownload}
                onClick={() => {
                  downloadLocalAsrModel(localAsrModel)
                  setAsrStatus((prev) => ({
                    ...prev,
                    downloading: true,
                    progress: 0,
                    error: undefined,
                  }))
                }}
              >
                {t('localAsrDownloadModel')}
              </button>
            ) : null}
            {localAsrSupported() && asrStatus.downloading ? (
              <div className={styles.localAsrProgress}>
                <div className={styles.localAsrProgressTrack}>
                  <span
                    className={styles.localAsrProgressFill}
                    style={{
                      width: `${Math.max(2, Math.min(100, asrStatus.progress))}%`,
                    }}
                  />
                </div>
                <span className={styles.localAsrProgressText}>{asrStatus.progress}%</span>
              </div>
            ) : null}
          </>
        ) : null}
        {options.length === 0 ? (
          <div className={styles.description}>{t('relayInterfaceEmpty')}</div>
        ) : null}
      </div>

      {confirmOff ? (
        <Modal
          title={t('relayFollowModel')}
          onClose={() => setConfirmOff(false)}
          footer={
            <>
              <Button variant="outlined" size="m" onClick={() => setConfirmOff(false)}>
                {t('cancel')}
              </Button>
              <Button size="m" onClick={confirmDisableFollow}>
                {t('relayFollowModelOffConfirm')}
              </Button>
            </>
          }
        >
          <p className={styles.routeWarning}>{t('relayFollowModelOffWarning')}</p>
        </Modal>
      ) : null}
    </SubPage>
  )
}
