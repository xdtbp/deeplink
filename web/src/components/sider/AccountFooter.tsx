import { useEffect, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { useSources } from '../../services/client/sources.js'
import { LOCAL_ACCOUNTS_EVENT, localDsAvatarByName } from '../../services/localAccounts.js'
import { resolveLocalIdentity, useLocalProfile } from '../../services/localProfile.js'
import { avatarUrl } from '../../services/client/api.js'
import { RemoteAvatarImage } from '../client/RemoteAvatar.js'
import { useRelay } from '../../services/relay.js'
import { useGuide } from '../../services/guide.js'
import {
  isDsSource,
  isNativeDsSource,
  parseDsSource,
  relayDsSourceId,
} from '../../services/client/dsWeb.js'
import type { IdentityInfo, SourceInfo } from '../../services/client/types.js'
import { useClientUi } from '../../services/client/ui.js'
import { IconEllipsisOutline16 } from '../base/icons.js'
import { IconButton } from '../base/IconButton.js'
import styles from './Sider.module.css'

/**
 * 非本地源（中继 API / DS 账号）的底部卡片：只显示身份与昵称，
 * **不显示余额数字**；右侧「…」打开余额/用量弹窗。
 */
/** identity.effective.origin 可能是 `dsweb:<id>`，先归一成 source id 才能和 activeSource 比较 */
const originSourceId = (origin: string | undefined): string => {
  if (!origin) {
    return ''
  }
  const dsAccount = parseDsSource(origin)
  if (origin.startsWith('dsweb:') && dsAccount) {
    return relayDsSourceId(dsAccount)
  }
  return origin
}

const SourceAccountFooter = ({
  source,
  info,
  identity,
}: {
  source: string
  info: SourceInfo | null
  identity: IdentityInfo | null
}) => {
  const t = useTranslate()
  /** 中继名称优先用客户端里配置的服务器名称（如「宿舍」），服务端名字只作兜底 */
  const configuredRelayName = useRelay(
    (state) =>
      state.servers.find((item) => item.id === state.syncServerId)?.name ?? state.servers[0]?.name
  )
  const isDs = info?.kind === 'ds' || isDsSource(source)
  const localDs = isNativeDsSource(source)
  const dsAccount = isDs
    ? identity?.dsAccounts?.find((item) => parseDsSource(source) === item.accountId)
    : null
  const effective = identity?.effective
  /** 只有 identity.effective 确实是当前源的身份时才用它，否则用该源自己的身份 */
  const effectiveMatches = Boolean(effective) && originSourceId(effective?.origin) === source
  const displayName =
    (effectiveMatches ? effective?.displayName : '') ||
    dsAccount?.label ||
    (isDs ? info?.label : configuredRelayName || identity?.relay?.name) ||
    info?.label ||
    info?.shortLabel ||
    t(isDs ? 'sourceKindDs' : 'sourceKindRelay')
  const avatarSource =
    (isDs ? dsAccount?.avatar || localDsAvatarByName(displayName) : '') ||
    (effectiveMatches ? effective?.avatarUrl : '') ||
    dsAccount?.avatarUrl ||
    (isDs ? info?.avatarUrl : identity?.relay?.avatarUrl || info?.avatarUrl)
  const avatar = avatarUrl(avatarSource)
  return (
    <div className={styles.account} data-tour="balance">
      <span className={styles.accountStatic}>
        <span className={styles.avatar}>
          <RemoteAvatarImage
            src={avatar}
            name={displayName}
            className={styles.avatarImage}
            fallbackClassName={styles.avatarFallback}
          />
        </span>
        <span className={styles.accountText}>
          <span className={styles.accountName}>{displayName}</span>
          <span className={styles.accountMeta}>
            {isDs ? t('accountSourceDs') : t('accountSourceRelay')}
          </span>
        </span>
      </span>
      <IconButton
        size="m"
        icon={<IconEllipsisOutline16 />}
        tooltip={localDs ? t('dsUsageTitle') : t('balanceMore')}
        tooltipPlacement="top"
        onClick={() => useClientUi.getState().openBalance(source)}
      />
    </div>
  )
}

/**
 * 侧边栏底部账号卡片。
 * 本地源显示“用户信息”里选择的身份（DSH 账号 / 自定义），与聊天账号、模型无关。
 */
export const AccountFooter = () => {
  const t = useTranslate()
  const tourActive = useGuide((state) => state.tour)
  const activeSource = useSources((state) => state.activeSource)
  const activeSourceInfo = useSources(
    (state) => state.sources.find((item) => item.id === state.activeSource) ?? null
  )
  const clientIdentity = useSources((state) => state.identity)
  useLocalProfile((state) => state.nickname)
  useLocalProfile((state) => state.avatar)
  useLocalProfile((state) => state.identitySource)
  useLocalProfile((state) => state.identityDshId)
  const [, setLocalTick] = useState(0)
  useEffect(() => {
    const onChange = () => setLocalTick((value) => value + 1)
    window.addEventListener(LOCAL_ACCOUNTS_EVENT, onChange)
    return () => window.removeEventListener(LOCAL_ACCOUNTS_EVENT, onChange)
  }, [])

  if (tourActive) {
    return (
      <div className={styles.account} data-tour="balance">
        <span className={styles.avatar}>
          <RemoteAvatarImage
            src=""
            name={t('tourDemoUser')}
            className={styles.avatarImage}
            fallbackClassName={styles.avatarFallback}
          />
        </span>
        <span className={styles.accountText}>
          <span className={styles.accountName}>{t('tourDemoUser')}</span>
          <span className={styles.accountMeta}>DSH</span>
        </span>
      </div>
    )
  }

  if (activeSource !== 'local') {
    return <SourceAccountFooter source={activeSource} info={activeSourceInfo} identity={clientIdentity} />
  }

  const identity = resolveLocalIdentity()
  return (
    <div className={styles.account} data-tour="balance">
      <span className={styles.avatar}>
        <RemoteAvatarImage
          src={avatarUrl(identity.avatar)}
          name={identity.name}
          className={styles.avatarImage}
          fallbackClassName={styles.avatarFallback}
        />
      </span>
      <span className={styles.accountText}>
        <span className={styles.accountName}>{identity.name}</span>
        <span className={styles.accountMeta}>
          {identity.source === 'dsh' ? 'DSH' : t('profileLocal')}
        </span>
      </span>
    </div>
  )
}
