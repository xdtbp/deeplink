import clsx from 'clsx'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { avatarUrl, hasClientServer } from '../../services/client/api.js'
import { RemoteAvatarImage } from '../client/RemoteAvatar.js'
import { useSources } from '../../services/client/sources.js'
import { isNativeDsSource, parseDsSource } from '../../services/client/dsWeb.js'
import { useChatStore } from '../../services/chat/store.js'
import {
  getActiveLocalAccount,
  LOCAL_ACCOUNTS_EVENT,
  localChatAccounts,
  localDsAvatarByName,
  localDshAccounts,
  modelLabel,
  refreshLocalAccountAvatars,
} from '../../services/localAccounts.js'
import { resolveLocalIdentity, useLocalProfile } from '../../services/localProfile.js'
import { useRelay } from '../../services/relay.js'
import { useGuide } from '../../services/guide.js'
import { haptic } from '../../services/haptics.js'
import { showToast } from '../base/toastState.js'
import type { SourceInfo } from '../../services/client/types.js'
import { useDismiss } from '../base/anchored.js'
import { useTouchClick } from '../../utils/useTouchClick.js'
import { IconCheckedOutline14, IconChevronRightOutline14, IconEllipsisOutline16, IconRefreshOutline16 } from '../base/icons.js'
import { useClientUi } from '../../services/client/ui.js'
import styles from './Sider.module.css'

/**
 * 侧边栏底部的账号卡片与切换器。
 *
 * 点击账号区域向上弹出切换列表：一级为本地账号 / 中继服务器；
 * 点击本地账号后再分「本地」与「DS 账号」。右侧三个点是独立的余额/用量入口，
 * 使用更大的透明点击区域，避免手机误触。
 */
type MenuLevel = 'root' | 'local' | 'relay'

/** 账号不可用（中继未配置上游 / DS 令牌失效）时，把服务端原因显示在副标题上 */
const statusText = (source: SourceInfo | null): string =>
  source?.status?.state === 'error'
    ? source.status.message || source.status.lastError || ''
    : ''

const SourceAvatar = ({
  source,
  name,
  small = false,
  avatarUrl: avatarOverride,
}: {
  source: SourceInfo | null
  name: string
  small?: boolean
  /** 显式指定头像；传空串可屏蔽服务端头像（中继用备注名首字） */
  avatarUrl?: string
}) => {
  const url = avatarUrl(avatarOverride !== undefined ? avatarOverride : source?.avatarUrl)
  return (
    <span className={clsx(styles.sourceAvatar, small && styles.sourceAvatarSmall)}>
      <RemoteAvatarImage
        src={url}
        name={name}
        className={styles.sourceAvatarImage}
        fallbackClassName={styles.sourceAvatarFallback}
      />
    </span>
  )
}

const ActiveCheck = () => (
  <span className={styles.sourceRowTrailing} aria-hidden>
    <IconCheckedOutline14 />
  </span>
)

export const SourceSwitcher = () => {
  const t = useTranslate()
  const tourActive = useGuide((state) => state.tour)
  const sources = useSources((state) => state.sources)
  const activeSource = useSources((state) => state.activeSource)
  const identity = useSources((state) => state.identity)
  const serverName = useSources((state) => state.serverName)
  const sourcesLoading = useSources((state) => state.loading)
  const sourcesRefreshing = useSources((state) => state.refreshing)
  /** 手动刷新时本地多保持一会儿忙碌态，让旋转动画和禁用态看得见 */
  const [holdBusy, setHoldBusy] = useState(false)
  const busy = sourcesLoading || sourcesRefreshing || holdBusy
  /** closed / open / closing：closing 期间保留面板播收起动画 */
  const [menuState, setMenuState] = useState<'closed' | 'open' | 'closing'>('closed')
  const [level, setLevel] = useState<MenuLevel>('root')
  const [levelDir, setLevelDir] = useState<'forward' | 'back'>('forward')
  const wrapRef = useRef<HTMLDivElement>(null)
  const closeTimer = useRef<number | null>(null)
  const [, setAccountTick] = useState(0)

  // 设置页切换账号/模型、接口管理增删账号后，侧边栏标签立即跟上
  useEffect(() => {
    const onChange = () => setAccountTick((value) => value + 1)
    window.addEventListener(LOCAL_ACCOUNTS_EVENT, onChange)
    return () => window.removeEventListener(LOCAL_ACCOUNTS_EVENT, onChange)
  }, [])

  const clearCloseTimer = () => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }

  const close = useCallback(() => {
    setMenuState((state) => (state === 'open' ? 'closing' : state))
    if (closeTimer.current === null) {
      closeTimer.current = window.setTimeout(() => {
        closeTimer.current = null
        setMenuState('closed')
        setLevel('root')
      }, 150)
    }
  }, [])

  useEffect(() => () => clearCloseTimer(), [])
  useDismiss(menuState !== 'closed', [wrapRef], close)

  const relayServer = useMemo(() => sources.find((item) => item.kind === 'relay') ?? null, [sources])
  /** 中继名称优先用客户端里配置的服务器名称（如「宿舍」），服务端返回的名字只作兜底 */
  const configuredRelayName = useRelay(
    (state) => state.servers.find((item) => item.id === state.syncServerId)?.name ?? state.servers[0]?.name
  )
  const syncRelay = useRelay(
    (state) => state.servers.find((item) => item.id === state.syncServerId) ?? state.servers[0] ?? null
  )
  const patchServer = useRelay((state) => state.patchServer)
  const dsSources = useMemo(
    () => sources.filter((item) => item.kind === 'ds' && !isNativeDsSource(item.id)),
    [sources]
  )
  const localDsSources = useMemo(
    () => sources.filter((item) => isNativeDsSource(item.id)),
    [sources]
  )
  const localChatList = localChatAccounts()
  const activeLocalAccount = getActiveLocalAccount()
  useLocalProfile((state) => state.nickname)
  useLocalProfile((state) => state.avatar)
  useLocalProfile((state) => state.identitySource)
  useLocalProfile((state) => state.identityDshId)
  const [cardEpoch, setCardEpoch] = useState(0)
  const previousSourceRef = useRef(activeSource)
  useEffect(() => {
    if (previousSourceRef.current === activeSource) {
      return
    }
    previousSourceRef.current = activeSource
    setCardEpoch((value) => value + 1)
  }, [activeSource])
  const localIdentity = resolveLocalIdentity()
  const activeInfo = useMemo(
    () => sources.find((item) => item.id === activeSource) ?? null,
    [sources, activeSource]
  )
  const activeLocalDs = activeInfo && isNativeDsSource(activeInfo.id) ? activeInfo : null
  const canRefresh = hasClientServer()
  const showRelay = canRefresh || dsSources.length > 0 || relayServer !== null
  const canSwitch =
    canRefresh || localDsSources.length > 0 || localChatList.length > 0 || localDshAccounts().length > 0
  const relayName = configuredRelayName || identity?.relay?.name || serverName || t('sourceKindRelay')
  const relayOffline = syncRelay?.lastStatus === 'error'
  const relayDsAvatar = (source: SourceInfo): string => {
    const account = identity?.dsAccounts?.find((item) => parseDsSource(source.id) === item.accountId)
    return account?.avatar || account?.avatarUrl || localDsAvatarByName(source.label) || source.avatarUrl
  }
  const inLocal = activeSource === 'local' || isNativeDsSource(activeSource)

  const current = useMemo(() => {
    if (tourActive) {
      return {
        label: t('tourDemoAccount'),
        name: t('tourDemoUser'),
        source: null,
        avatar: '',
      }
    }
    if (activeSource === 'local') {
      return {
        label: t('sessionSourceLocal'),
        name: localIdentity.name,
        source: activeInfo,
        avatar: localIdentity.avatar,
      }
    }
    if (activeLocalDs) {
      const label = activeLocalDs.label || t('sourceKindDs')
      return {
        label,
        name: label,
        source: activeLocalDs,
        avatar: activeLocalDs.avatarUrl || localDsAvatarByName(label),
      }
    }
    if (!activeInfo || activeInfo.kind === 'local') {
      return {
        label: activeLocalAccount?.name || t('sessionSourceLocal'),
        name: activeLocalAccount?.name || t('sessionSourceLocal'),
        source: activeInfo,
        avatar: activeLocalAccount?.avatar,
      }
    }
    if (activeInfo.kind === 'relay') {
      return {
        label: relayName,
        name: relayName,
        source: activeInfo,
        // 中继用备注名首字，不再使用服务端头像（服务端可能返回别人的头像）
        avatar: '',
      }
    }
    return {
      label: activeInfo.shortLabel || activeInfo.label || t('sourceKindDs'),
      name: activeInfo.label || activeInfo.shortLabel || t('sourceKindDs'),
      source: activeInfo,
      avatar: relayDsAvatar(activeInfo),
    }
  }, [tourActive, activeSource, activeLocalAccount, activeLocalDs, activeInfo, relayName, t])

  // 除当前账号外的其它账号：给头像右下角的药丸缩略图提示“可切换账号”
  const otherAccounts: { id: string; name: string; avatar: string }[] = []
  if (!tourActive) {
    const addOther = (id: string, name: string, avatar: string) => {
      if (!id || id === activeSource || otherAccounts.some((item) => item.id === id)) {
        return
      }
      otherAccounts.push({ id, name, avatar })
    }
    if (activeSource !== 'local') {
      addOther('local', localIdentity.name, localIdentity.avatar || '')
    }
    for (const source of localDsSources) {
      const label = source.label || t('sourceKindDs')
      addOther(source.id, label, source.avatarUrl || localDsAvatarByName(label))
    }
    if (showRelay) {
      addOther('relay', relayName, identity?.relay?.avatarUrl || '')
    }
    for (const source of dsSources) {
      const label = source.shortLabel || source.label || t('sourceKindDs')
      addOther(source.id, label, relayDsAvatar(source))
    }
  }
  const otherStack = otherAccounts.slice(0, 3)

  /** 一级「本地账号」的副标题：当前本地账号 + 模型 */
  const localGroupDesc = useMemo(() => {
    if (activeSource === 'local' && activeLocalAccount) {
      return modelLabel(activeLocalAccount.defaultModel)
    }
    if (activeLocalDs) {
      return `${activeLocalDs.label} · ${t('sourceKindDs')}`
    }
    return t('sourceMenuLocalGroupDesc')
  }, [activeSource, activeLocalAccount, activeLocalDs, t])

  const localGroupAvatar =
    activeSource === 'local' ? localIdentity.avatar : activeLocalDs?.avatarUrl ?? localIdentity.avatar

  /** 切源：先收掉上一个源的远端会话与本地选中，再交给 sources store 拉新数据 */
  const select = useCallback(
    (id: string) => {
      close()
      if (useSources.getState().activeSource === id) {
        return
      }
      // 侧边栏保持打开，但主界面回到新建对话
      useChatStore.setState({ activeId: null })
      useSources.getState().setActiveSource(id)
    },
    [close]
  )

  const refresh = useCallback(async (notify: boolean) => {
    if (notify) {
      haptic()
    }
    if (useSources.getState().refreshing) {
      return
    }
    const startedAt = Date.now()
    if (notify) {
      setHoldBusy(true)
    }
    let ok = true
    try {
      // 手动刷新时强制重新向官方请求本地 DS 头像；展开菜单只走自动补全
      if (notify) {
        refreshLocalAccountAvatars()
      }
      if (hasClientServer()) {
        ok = await useSources.getState().refreshSources()
        if (ok) {
          await useSources.getState().loadIdentity()
        }
      }
    } catch {
      ok = false
    } finally {
      // 网络太快时也至少转半秒，让「按下 → 刷新中 → 完成」有可感知的反馈
      if (notify) {
        const remain = 520 - (Date.now() - startedAt)
        if (remain > 0) {
          await new Promise((resolve) => window.setTimeout(resolve, remain))
        }
        setHoldBusy(false)
      }
    }
    if (hasClientServer() && syncRelay) {
      // 刷新失败通常只是中继离线：标记状态即可，不弹错误打扰用户
      patchServer(syncRelay.id, {
        lastStatus: ok ? 'ok' : 'error',
        lastError: ok ? '' : t('sourceOffline'),
        lastCheckedAt: Date.now(),
      })
    }
    if (!notify) {
      return
    }
    if (ok) {
      showToast({ key: 'sourceRefreshDone' })
    }
  }, [patchServer, syncRelay, t])

  const openMenu = () => {
    clearCloseTimer()
    setLevelDir('forward')
    // 当前在本地 / 本地 DS 账号时直接打开本地清单，其他情况打开中继清单
    setLevel(inLocal ? 'local' : 'relay')
    setMenuState('open')
    // 每次展开顺手刷新一次账号列表：备注名在 WebUI 改过之后这里能立刻跟上
    useSources.getState().syncNativeSources()
    void refresh(false)
  }

  const toggle = () => {
    if (menuState === 'open') {
      close()
      return
    }
    openMenu()
  }

  // 真机触摸/输入法收起时首次点击容易被 WebView 吞掉，触摸抬手直接触发并吞掉合成 click
  const accountTap = useTouchClick<HTMLButtonElement>(toggle)
  const openBalanceSheet = () => {
    close()
    useClientUi.getState().openBalance(activeSource)
  }
  const moreTap = useTouchClick<HTMLButtonElement>(openBalanceSheet)

  const open = menuState === 'open'
  const closing = menuState === 'closing'
  const disabled = !canSwitch

  return (
    <div className={styles.accountSwitchWrap} ref={wrapRef} data-tour="switcher">
      <button
        type="button"
        className={clsx(
          styles.accountSwitchButton,
          open && styles.accountSwitchButtonOpen,
          disabled && styles.sourceSwitchDisabled
        )}
        aria-label={t('sourceSwitcherAria')}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-disabled={disabled}
        disabled={disabled}
        title={disabled ? t('sourceSwitcherDisabled') : undefined}
        {...accountTap}
      >
        <span
          key={`${activeSource}:${cardEpoch}`}
          className={clsx(styles.accountCardInner, cardEpoch > 0 && styles.accountCardSwitch)}
        >
          <span className={styles.accountAvatarWrap}>
            <span className={styles.avatar}>
              <RemoteAvatarImage
                src={avatarUrl(current.avatar)}
                name={current.name}
                className={styles.avatarImage}
                fallbackClassName={styles.avatarFallback}
              />
            </span>
            {otherStack.length > 0 ? (
              <span className={styles.accountStackPill} aria-hidden>
                {otherStack.map((account) => (
                  <span key={account.id} className={styles.accountStackCard}>
                    <RemoteAvatarImage
                      src={avatarUrl(account.avatar)}
                      name={account.name}
                      className={styles.accountStackImage}
                      fallbackClassName={styles.accountStackFallback}
                    />
                  </span>
                ))}
              </span>
            ) : null}
          </span>
          <span className={styles.accountText}>
            <span className={styles.accountName}>{current.name}</span>
          </span>
        </span>
      </button>
      <button
        type="button"
        className={styles.accountMoreButton}
        aria-label={t('balanceMore')}
        title={t('balanceMore')}
        {...moreTap}
      >
        <IconEllipsisOutline16 />
      </button>
      {menuState !== 'closed' ? (
        <div
          className={clsx(styles.sourceMenu, styles.accountMenu, closing && styles.sourceMenuClosing)}
          role="menu"
          aria-label={t('sourceSwitcherAria')}
        >
          {level === 'root' ? (
            <div
              key="root"
              className={styles.sourceMenuList}
              data-level-dir={levelDir === 'back' ? 'back' : undefined}
            >
              <button
                type="button"
                role="menuitem"
                className={styles.sourceRow}
                onClick={() => {
                  setLevelDir('forward')
                  setLevel('local')
                }}
              >
                <SourceAvatar
                  source={null}
                  name={activeLocalAccount?.name || t('sourceMenuLocalAccountsSection')}
                  avatarUrl={localGroupAvatar ?? ''}
                />
                <span className={styles.sourceRowText}>
                  <span className={styles.sourceRowName}>{t('sourceMenuLocalAccountsSection')}</span>
                  <span className={styles.sourceRowDesc}>{localGroupDesc}</span>
                </span>
                <span className={styles.sourceRowTrailing} aria-hidden>
                  <IconChevronRightOutline14 />
                </span>
              </button>
              {showRelay ? (
                <button
                  type="button"
                  role="menuitem"
                  className={styles.sourceRow}
                  onClick={() => {
                    setLevelDir('forward')
                    setLevel('relay')
                  }}
                >
                  <SourceAvatar source={relayServer} name={relayName} avatarUrl="" />
                  <span className={styles.sourceRowText}>
                    <span className={styles.sourceRowName}>{relayName}</span>
                    <span className={styles.sourceRowDesc}>
                      {/* 当前就在中继下时，直接把选中的子账号显示出来 */}
                      {relayOffline
                        ? t('sourceOffline')
                        : activeInfo && activeInfo.kind !== 'local' && !activeLocalDs
                          ? activeInfo.shortLabel || activeInfo.label
                          : t('sourceMenuRelayDesc')}
                    </span>
                  </span>
                  <span className={styles.sourceRowTrailing} aria-hidden>
                    <IconChevronRightOutline14 />
                  </span>
                </button>
              ) : canRefresh && !sourcesLoading ? (
                <div className={styles.sourceMenuHint}>{t('sourceMenuEmpty')}</div>
              ) : null}
              {canSwitch ? (
                <button
                  type="button"
                  className={styles.sourceRefreshRow}
                  disabled={busy}
                  aria-busy={busy}
                  data-busy={busy ? 'true' : undefined}
                  onClick={() => void refresh(true)}
                >
                  <span className={styles.sourceRefreshIcon} data-busy={busy ? 'true' : undefined}>
                    <IconRefreshOutline16 />
                  </span>
                  <span>{busy ? t('sourceLoading') : t('sourceMenuRefresh')}</span>
                </button>
              ) : null}
            </div>
          ) : level === 'local' ? (
            <div key="local" className={styles.sourceMenuList} data-level-dir={levelDir}>
              <button
                type="button"
                className={styles.sourceBackRow}
                onClick={() => {
                  setLevelDir('back')
                  setLevel('root')
                }}
              >
                <span className={styles.sourceBackIcon} aria-hidden>
                  <IconChevronRightOutline14 />
                </span>
                <span>{t('sourceMenuBack')}</span>
                <span className={styles.sourceBackName}>{t('sourceMenuLocalAccountsSection')}</span>
              </button>
              {/* 所有 DSH / 官方 API 共用同一份本地历史，合并成一个「本地」入口 */}
              <button
                type="button"
                role="menuitem"
                className={clsx(
                  styles.sourceRow,
                  activeSource === 'local' && styles.sourceRowActive
                )}
                onClick={() => select('local')}
              >
                <SourceAvatar
                  source={null}
                  name={localIdentity.name}
                  avatarUrl={localIdentity.avatar}
                  small
                />
                <span className={styles.sourceRowText}>
                  <span className={styles.sourceRowName}>{t('sessionSourceLocal')}</span>
                  <span className={styles.sourceRowDesc}>{t('sourceMenuLocalDesc')}</span>
                </span>
                {activeSource === 'local' ? <ActiveCheck /> : null}
              </button>
              {localDsSources.length > 0 ? (
                <>
                  <div className={styles.sourceMenuSection}>{t('sourceMenuLocalDsSection')}</div>
                  {localDsSources.map((source) => (
                    <button
                      key={source.id}
                      type="button"
                      role="menuitem"
                      className={clsx(
                        styles.sourceRow,
                        activeSource === source.id && styles.sourceRowActive
                      )}
                      onClick={() => select(source.id)}
                    >
                      <SourceAvatar source={source} name={source.label} small />
                      <span className={styles.sourceRowText}>
                        <span className={styles.sourceRowName}>{source.label}</span>
                        <span
                          className={clsx(
                            styles.sourceRowDesc,
                            statusText(source) && styles.sourceRowDescError
                          )}
                        >
                          {statusText(source) || t('sourceKindDs')}
                        </span>
                      </span>
                      {activeSource === source.id ? <ActiveCheck /> : null}
                    </button>
                  ))}
                </>
              ) : null}
              {localChatList.length === 0 && localDsSources.length === 0 ? (
                <div className={styles.sourceMenuHint}>{t('sourceMenuLocalEmpty')}</div>
              ) : null}
              {canSwitch ? (
                <button
                  type="button"
                  className={styles.sourceRefreshRow}
                  disabled={busy}
                  aria-busy={busy}
                  data-busy={busy ? 'true' : undefined}
                  onClick={() => void refresh(true)}
                >
                  <span className={styles.sourceRefreshIcon} data-busy={busy ? 'true' : undefined}>
                    <IconRefreshOutline16 />
                  </span>
                  <span>{busy ? t('sourceLoading') : t('sourceMenuRefresh')}</span>
                </button>
              ) : null}
            </div>
          ) : (
            <div key="relay" className={styles.sourceMenuList} data-level-dir={levelDir}>
              <button
                type="button"
                className={styles.sourceBackRow}
                onClick={() => {
                  setLevelDir('back')
                  setLevel('root')
                }}
              >
                <span className={styles.sourceBackIcon} aria-hidden>
                  <IconChevronRightOutline14 />
                </span>
                <span>{t('sourceMenuBack')}</span>
                <span className={styles.sourceBackName}>{relayName}</span>
              </button>
              <div className={styles.sourceMenuSection}>{t('sourceMenuRelaySection')}</div>
              <button
                type="button"
                role="menuitem"
                className={clsx(styles.sourceRow, activeSource === 'relay' && styles.sourceRowActive)}
                onClick={() => select('relay')}
              >
                <SourceAvatar source={relayServer} name={relayName} avatarUrl="" small />
                <span className={styles.sourceRowText}>
                  <span className={styles.sourceRowName}>{t('sourceMenuApi')}</span>
                  {statusText(relayServer) || relayOffline ? (
                    <span
                      className={clsx(
                        styles.sourceRowDesc,
                        statusText(relayServer) && styles.sourceRowDescError
                      )}
                    >
                      {statusText(relayServer) || t('sourceOffline')}
                    </span>
                  ) : null}
                </span>
                {activeSource === 'relay' ? <ActiveCheck /> : null}
              </button>
              {dsSources.map((source) => {
                const name = source.shortLabel || source.label || t('sourceKindDs')
                const account = identity?.dsAccounts?.find(
                  (item) => parseDsSource(source.id) === item.accountId
                )
                const avatar =
                  account?.avatar ||
                  account?.avatarUrl ||
                  localDsAvatarByName(source.label) ||
                  source.avatarUrl
                return (
                  <button
                    key={source.id}
                    type="button"
                    role="menuitem"
                    className={clsx(
                      styles.sourceRow,
                      activeSource === source.id && styles.sourceRowActive
                    )}
                    onClick={() => select(source.id)}
                  >
                    <SourceAvatar source={source} name={name} avatarUrl={avatar} small />
                    <span className={styles.sourceRowText}>
                      <span className={styles.sourceRowName}>{name}</span>
                      <span
                        className={clsx(
                          styles.sourceRowDesc,
                          statusText(source) && styles.sourceRowDescError
                        )}
                      >
                        {statusText(source) ||
                          (source.label && source.label !== name ? source.label : t('sourceKindDs'))}
                      </span>
                    </span>
                    {activeSource === source.id ? <ActiveCheck /> : null}
                  </button>
                )
              })}
              {dsSources.length === 0 ? (
                <div className={styles.sourceMenuHint}>{t('sourceMenuEmpty')}</div>
              ) : null}
              {canRefresh ? (
                <button
                  type="button"
                  className={styles.sourceRefreshRow}
                  disabled={busy}
                  aria-busy={busy}
                  data-busy={busy ? 'true' : undefined}
                  onClick={() => void refresh(true)}
                >
                  <span className={styles.sourceRefreshIcon} data-busy={busy ? 'true' : undefined}>
                    <IconRefreshOutline16 />
                  </span>
                  <span>{busy ? t('sourceLoading') : t('sourceMenuRefresh')}</span>
                </button>
              ) : null}
            </div>
          )}
        </div>
      ) : null}
    </div>
  )
}
