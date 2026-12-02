import { useEffect } from 'react'
import { useTranslate } from '../../i18n/index.js'
import {
  hasNativeAccount,
  refreshAccount,
  signInAccount,
  signOutAccount,
  totalBalance,
  useAccount,
} from '../../services/account.js'
import { useApiBalance } from '../../services/apiBalance.js'
import { useSettings } from '../../services/settings.js'
import { useRelay } from '../../services/relay.js'
import { useLocalProfile } from '../../services/localProfile.js'
import styles from './Sider.module.css'

/**
 * 侧边栏底部账号卡片，按登录状态与 API Key 配置分三种形态：
 *
 * - 已登录：显示账号余额；同时填了 API Key 时额外显示 API 余额（两行）
 * - 未登录但填了 API Key：显示 API 余额，整行可点击去登录
 * - 未登录也没有 Key：提示未登录，右侧独立登录按钮（避免误触拉起授权）
 */
export const AccountFooter = () => {
  const t = useTranslate()
  const { status, name, avatar, balance, bonus, message, refreshing } = useAccount()
  const apiKey = useSettings((state) => state.apiKey)
  // 「用户信息」里选了中继时，头像与昵称取中继那边的账号
  const identitySource = useRelay((state) => state.identitySource)
  const relayServer = useRelay((state) =>
    state.servers.find((server) => server.id === state.identityRelayId)
  )
  const localNickname = useLocalProfile((state) => state.nickname)
  const localAvatar = useLocalProfile((state) => state.avatar)
  const relayIdentity = identitySource === 'relay' ? relayServer : null
  const localIdentity = identitySource === 'local'
  const displayName = relayIdentity
    ? `${relayIdentity.name}${relayIdentity.userName ? ` · ${relayIdentity.userName}` : ''}`
    : localIdentity
      ? localNickname || t('profileLocalDefault')
      : name || t('accountUnnamed')
  const displayAvatar = localIdentity ? localAvatar : relayIdentity ? '' : avatar
  const apiBalance = useApiBalance()

  // API Key 变化后重新查询 API 余额
  useEffect(() => {
    if (apiKey) {
      void apiBalance.refresh()
    }
  }, [apiKey, apiBalance.refresh])

  const signedIn = status === 'signed-in'
  /**
   * 用户在「用户信息」里选了本地/中继身份并且填了名字：侧边栏就显示这个人，
   * 不再催着登录 DSH 账号——本地账号本来就是可用状态，没有登录这回事。
   */
  const customIdentity = localIdentity
    ? Boolean(localNickname || localAvatar)
    : Boolean(relayIdentity)
  if (!signedIn && customIdentity) {
    return (
      <div className={styles.account}>
        <span className={styles.avatar}>
          {displayAvatar ? (
            <img src={displayAvatar} alt="" className={styles.avatarImage} />
          ) : (
            <span className={styles.avatarFallback}>
              {(displayName || 'D').slice(0, 1).toUpperCase()}
            </span>
          )}
        </span>
        <span className={styles.accountText}>
          <span className={styles.accountName}>{displayName}</span>
          <span className={styles.accountMeta}>
            {localIdentity ? t('profileLocal') : (relayIdentity?.name ?? '')}
          </span>
        </span>
      </div>
    )
  }

  if (!hasNativeAccount()) {
    return null
  }

  const hasKey = Boolean(apiKey)
  const accountAmount = totalBalance([...balance, ...bonus])
  const apiText = apiBalance.loading
    ? '…'
    : apiBalance.error
      ? t('balanceFetchFailed')
      : apiBalance.total

  const refreshBoth = () => {
    refreshAccount()
    void apiBalance.refresh()
  }

  // 已登录：账号余额；配置了 API Key 时再加一行 API 余额
  if (signedIn) {
    return (
      <div className={styles.account}>
        <button
          type="button"
          className={styles.accountMain}
          onClick={refreshBoth}
          title={t('accountTapToRefresh')}
        >
          <span className={styles.avatar}>
            {displayAvatar ? (
              <img src={displayAvatar} alt="" className={styles.avatarImage} />
            ) : (
              <span className={styles.avatarFallback}>
                {(displayName || 'D').slice(0, 1).toUpperCase()}
              </span>
            )}
          </span>
          <span className={styles.accountText}>
            <span className={styles.accountName}>{displayName}</span>
            {hasKey ? (
              <span className={styles.accountBalances}>
                <span className={styles.accountMeta}>
                  {t('accountLineAccount', {
                    amount: refreshing
                      ? t('accountRefreshing')
                      : accountAmount || t('accountBalanceUnknown'),
                  })}
                </span>
                <span className={styles.accountMeta}>
                  {t('accountLineApi', { amount: apiText || t('accountBalanceUnknown') })}
                </span>
              </span>
            ) : (
              <span className={styles.accountMeta}>
                {refreshing
                  ? t('accountRefreshing')
                  : accountAmount
                    ? `${t('accountBalance')} ${accountAmount}`
                    : t('accountBalanceUnknown')}
              </span>
            )}
          </span>
        </button>
        <button
          type="button"
          className={styles.accountAction}
          onClick={signOutAccount}
          title={t('accountSignOut')}
        >
          {t('accountSignOut')}
        </button>
      </div>
    )
  }

  // 未登录但填了 API Key：显示 API 余额，整行点击去登录
  if (hasKey) {
    return (
      <button
        type="button"
        className={`${styles.account} ${styles.accountClickable}`}
        onClick={signInAccount}
        title={t('accountTapToSignIn')}
      >
        <span className={styles.avatar}>
          <span className={styles.avatarFallback}>D</span>
        </span>
        <span className={styles.accountText}>
          <span className={styles.accountName}>
            {apiBalance.loading
              ? t('accountRefreshing')
              : apiText
                ? t('accountBalanceValue', { amount: apiText })
                : t('accountBalanceUnknown')}
          </span>
          <span className={styles.accountMeta}>{t('accountTapToSignIn')}</span>
        </span>
      </button>
    )
  }

  const authorizing = status === 'authorizing'
  return (
    <div className={styles.account}>
      <span className={styles.avatar}>
        <span className={styles.avatarFallback}>D</span>
      </span>
      <span className={styles.accountText}>
        <span className={styles.accountName}>{t('accountSignedOutTitle')}</span>
        <span className={styles.accountMeta}>
          {status === 'error' && message ? message : t('accountSignInHint')}
        </span>
      </span>
      <button
        type="button"
        className={styles.accountAction}
        onClick={signInAccount}
        disabled={authorizing}
      >
        {authorizing ? t('accountAuthorizing') : t('accountSignInShort')}
      </button>
    </div>
  )
}
