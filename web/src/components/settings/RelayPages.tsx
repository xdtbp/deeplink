import { useLayoutEffect, useRef, useState } from 'react'
import { createId } from '../../utils/id.js'
import clsx from 'clsx'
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
  resolveDsSpeechRef,
  resolveServiceRefs,
} from '../../services/interfaceTargets.js'
import type { InterfaceRef, ServiceKind } from '../../services/relay.js'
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
    saveServer(target)
    const result = await testRelay(target)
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
    saveServer(target)
    const result = await testRelay(target)
    setBusy(false)
    if (result.ok) {
      showToast({ key: 'relaySaved' })
      onBack()
    } else {
      setStatus(result.message)
    }
  }

  return (
    <SubPage
      title={server ? t('relayEditTitle') : t('relayAddTitle')}
      onBack={onBack}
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
  const [confirmOff, setConfirmOff] = useState(false)
  const options = interfaceOptions()
  const defaultDsSpeech = resolveDsSpeechRef()
  const configuredDsValue = dsSpeechRef ? interfaceRefValue(dsSpeechRef) : ''
  const dsSpeechValue =
    configuredDsValue && options.some((option) => option.value === configuredDsValue)
      ? configuredDsValue
      : defaultDsSpeech
        ? interfaceRefValue(defaultDsSpeech)
        : ''

  const rowRefs = useRef(new Map<string, HTMLElement>())
  const pendingFlip = useRef<{
    positions: Map<string, number>
  } | null>(null)

  const captureRows = (kind: ServiceKind) => {
    const positions = new Map<string, number>()
    for (const [key, element] of rowRefs.current) {
      if (key.startsWith(`${kind}:`)) {
        positions.set(key, element.getBoundingClientRect().top)
      }
    }
    return positions
  }

  useLayoutEffect(() => {
    const pending = pendingFlip.current
    if (!pending) {
      return
    }
    pendingFlip.current = null
    for (const [key, previousTop] of pending.positions) {
      const element = rowRefs.current.get(key)
      if (!element) {
        continue
      }
      const delta = previousTop - element.getBoundingClientRect().top
      if (Math.abs(delta) > 0.5) {
        element.animate(
          [{ transform: `translateY(${delta}px)` }, { transform: 'translateY(0)' }],
          { duration: 190, easing: 'cubic-bezier(.2,.8,.2,1)' }
        )
      }
    }
  }, [interfaceRoutes])

  const updateRefs = (kind: ServiceKind, refs: InterfaceRef[]) => {
    pendingFlip.current = { positions: captureRows(kind) }
    setInterfaceRoutes(kind, refs)
  }

  const removeRef = (kind: ServiceKind, index: number) => {
    const ref = interfaceRoutes[kind][index]
    if (!ref) {
      return
    }
    const key = `${kind}:${interfaceRefValue(ref)}`
    const element = rowRefs.current.get(key)
    const commit = () => {
      updateRefs(
        kind,
        interfaceRoutes[kind].filter((_, item) => item !== index)
      )
    }
    if (!element) {
      commit()
      return
    }
    const height = element.offsetHeight
    element.style.height = `${height}px`
    element.style.overflow = 'hidden'
    element.style.transition =
      'height .18s var(--ds-ease-in-out), opacity .18s, transform .18s'
    void element.offsetHeight
    element.style.height = '0px'
    element.style.opacity = '0'
    element.style.transform = 'scale(.98)'
    window.setTimeout(commit, 180)
  }

  const addRef = (kind: ServiceKind) => {
    const used = new Set(interfaceRoutes[kind].map(interfaceRefValue))
    const next = options.find((option) => !used.has(option.value))
    if (next) {
      updateRefs(kind, [...interfaceRoutes[kind], next.ref])
    }
  }

  const changeRef = (kind: ServiceKind, index: number, value: string) => {
    const ref = parseInterfaceValue(value)
    if (!ref) {
      return
    }
    const next = [...interfaceRoutes[kind]]
    next[index] = ref
    updateRefs(kind, next)
  }

  const moveRef = (kind: ServiceKind, index: number, direction: -1 | 1) => {
    const next = [...interfaceRoutes[kind]]
    const target = index + direction
    if (target < 0 || target >= next.length) {
      return
    }
    ;[next[index], next[target]] = [next[target], next[index]]
    updateRefs(kind, next)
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
            {SERVICE_KINDS.map((kind) => (
              <div key={kind} className={styles.routeService}>
                <div className={styles.routeServiceHead}>
                  <span className={styles.label}>
                    {t(SERVICE_LABEL[kind])}
                    <Hint text={t(SERVICE_HINT[kind])} />
                  </span>
                </div>
                {interfaceRoutes[kind].map((ref, index) => {
                  const value = interfaceRefValue(ref)
                  const known = options.some((option) => option.value === value)
                  return (
                    <div
                      key={`${kind}:${value}`}
                      ref={(element) => {
                        if (element) {
                          rowRefs.current.set(`${kind}:${value}`, element)
                        } else {
                          rowRefs.current.delete(`${kind}:${value}`)
                        }
                      }}
                      className={styles.routeInterfaceRow}
                    >
                      <span className={styles.routeIndex}>{index + 1}</span>
                      <div className={styles.routeSelect}>
                        <Select
                          ariaLabel={t(SERVICE_LABEL[kind])}
                          value={known ? value : options[0]?.value ?? ''}
                          options={options}
                          onChange={(next) => changeRef(kind, index, next)}
                        />
                      </div>
                      <button
                        type="button"
                        className={styles.routeOrder}
                        aria-label={t('relayInterfaceMoveUp')}
                        disabled={index === 0}
                        onClick={() => moveRef(kind, index, -1)}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className={styles.routeOrder}
                        aria-label={t('relayInterfaceMoveDown')}
                        disabled={index === interfaceRoutes[kind].length - 1}
                        onClick={() => moveRef(kind, index, 1)}
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        className={styles.routeRemove}
                        aria-label={t('delete')}
                        onClick={() => removeRef(kind, index)}
                      >
                        ×
                      </button>
                    </div>
                  )
                })}
                <button
                  type="button"
                  className={styles.routeAdd}
                  disabled={options.length === 0 || interfaceRoutes[kind].length >= options.length}
                  onClick={() => addRef(kind)}
                >
                  + {t('relayInterfaceAdd')}
                </button>
              </div>
            ))}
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
          {options.length > 0 ? (
            <div className={styles.routeDsSpeechSelect}>
              <Select
                ariaLabel={t('relayDsSpeech')}
                value={dsSpeechValue}
                options={options}
                onChange={(value) => {
                  const ref = parseInterfaceValue(value)
                  if (ref) {
                    setDsSpeechRef(ref)
                  }
                }}
              />
            </div>
          ) : null}
        </div>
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
