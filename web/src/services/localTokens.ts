import { translate } from '../i18n/index.js'
import {
  addApiAccount,
  addDsAccount,
  addDshAccount,
  listLocalAccounts,
  notifyLocalAccountsChanged,
  setLocalAccountDefaultModel,
  setLocalAccountEnabled,
  setLocalAccountModels,
} from './localAccounts.js'

type TokenAccount = {
  type: 'api' | 'dsh' | 'ds'
  name: string
  key?: string
  token?: string
  baseUrl?: string
  avatar?: string
  email?: string
  uid?: string
  models?: string[]
  defaultModel?: string
  enabled?: boolean
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

const stamp = () => {
  const date = new Date()
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/** 导出本机保存的全部账号凭据（DSH / DS 令牌与 API Key），用于迁移或测试 */
export const exportLocalTokenBundle = () => {
  const accounts: TokenAccount[] = listLocalAccounts()
    .filter((account) => account.token || account.key)
    .map((account) => ({
      type: account.type,
      name: account.name,
      ...(account.type === 'api'
        ? { key: account.key, baseUrl: account.baseUrl }
        : { token: account.token }),
      ...(account.avatar ? { avatar: account.avatar } : {}),
      ...(account.email ? { email: account.email } : {}),
      ...(account.uid ? { uid: account.uid } : {}),
      ...(account.models?.length ? { models: account.models } : {}),
      ...(account.defaultModel ? { defaultModel: account.defaultModel } : {}),
      enabled: account.enabled !== false,
    }))
  const payload = {
    app: 'deeplink',
    version: 1,
    exportedAt: Date.now(),
    accounts,
  }
  return {
    count: accounts.length,
    json: JSON.stringify(payload, null, 2),
    filename: `deeplink-tokens-${stamp()}.json`,
  }
}

/** 导入令牌文件：按类型合并到本地账号，已有的 DSH/DS 令牌会复用原账号，重复 API Key 会跳过 */
export const importLocalTokenBundle = (
  text: string
): { ok: boolean; imported: number; error?: string } => {
  try {
    const parsed = JSON.parse(text) as unknown
    const rawList = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.accounts)
        ? parsed.accounts
        : null
    if (!rawList) {
      return { ok: false, imported: 0, error: translate('tokenBundleInvalid') }
    }
    let imported = 0
    const existing = listLocalAccounts()
    const byDsh = new Map(
      existing.filter((account) => account.type === 'dsh' && account.token).map((account) => [account.token, account])
    )
    const byDs = new Map(
      existing.filter((account) => account.type === 'ds' && account.token).map((account) => [account.token, account])
    )
    const byApi = new Map(
      existing.filter((account) => account.type === 'api' && account.key).map((account) => [account.key, account])
    )
    const applyMeta = (accountId: string, item: Record<string, unknown>) => {
      const rawModels = Array.isArray(item.models)
        ? item.models.filter((model): model is string => typeof model === 'string' && model.trim() !== '')
        : null
      if (rawModels && rawModels.length > 0) {
        setLocalAccountModels(accountId, rawModels)
      }
      if (typeof item.defaultModel === 'string' && item.defaultModel.trim() !== '') {
        setLocalAccountDefaultModel(accountId, item.defaultModel.trim())
      }
      if (typeof item.enabled === 'boolean') {
        setLocalAccountEnabled(accountId, item.enabled)
      }
    }
    for (const item of rawList) {
      if (!isRecord(item)) {
        continue
      }
      const type = String(item.type ?? '')
      const name = typeof item.name === 'string' ? item.name.trim() : ''
      const avatar = typeof item.avatar === 'string' ? item.avatar : ''
      const email = typeof item.email === 'string' ? item.email : ''
      if (type === 'dsh') {
        const token = typeof item.token === 'string' ? item.token.trim() : ''
        if (!token) {
          continue
        }
        const existingAccount = byDsh.get(token)
        if (existingAccount) {
          applyMeta(existingAccount.id, item)
          continue
        }
        const result = addDshAccount(name || translate('defaultDshAccountName'), token, avatar, email)
        if (result.ok && result.account) {
          byDsh.set(token, result.account)
          applyMeta(result.account.id, item)
          imported += 1
        }
      } else if (type === 'ds') {
        const token = typeof item.token === 'string' ? item.token.trim() : ''
        const uid = typeof item.uid === 'string' ? item.uid.trim() : ''
        if (!token) {
          continue
        }
        const existingAccount = byDs.get(token)
        if (existingAccount) {
          applyMeta(existingAccount.id, item)
          continue
        }
        const result = addDsAccount(name || translate('defaultDsAccountName'), token, avatar, uid, true)
        if (result.ok && result.account) {
          byDs.set(token, result.account)
          applyMeta(result.account.id, item)
          imported += 1
        }
      } else if (type === 'api') {
        const key = typeof item.key === 'string' ? item.key.trim() : ''
        if (!key) {
          continue
        }
        const existingAccount = byApi.get(key)
        if (existingAccount) {
          applyMeta(existingAccount.id, item)
          continue
        }
        const baseUrl =
          typeof item.baseUrl === 'string' && item.baseUrl.trim()
            ? item.baseUrl.trim()
            : 'https://api.deepseek.com'
        const result = addApiAccount(name || translate('defaultApiAccountName'), key, baseUrl)
        if (result.ok && result.account) {
          byApi.set(key, result.account)
          applyMeta(result.account.id, item)
          imported += 1
        }
      }
    }
    if (imported > 0) {
      notifyLocalAccountsChanged()
    }
    return { ok: true, imported }
  } catch (error) {
    return {
      ok: false,
      imported: 0,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
