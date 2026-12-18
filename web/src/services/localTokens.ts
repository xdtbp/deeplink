import {
  addApiAccount,
  addDsAccount,
  addDshAccount,
  listLocalAccounts,
  notifyLocalAccountsChanged,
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
      return { ok: false, imported: 0, error: '文件内容不是有效的令牌数据' }
    }
    let imported = 0
    const existing = listLocalAccounts()
    const seenDsh = new Set(
      existing.filter((account) => account.type === 'dsh' && account.token).map((account) => account.token)
    )
    const seenDs = new Set(
      existing.filter((account) => account.type === 'ds' && account.token).map((account) => account.token)
    )
    const seenApi = new Set(
      existing.filter((account) => account.type === 'api' && account.key).map((account) => account.key)
    )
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
        if (!token || seenDsh.has(token)) {
          continue
        }
        const result = addDshAccount(name || 'DSH 账号', token, avatar, email)
        if (result.ok) {
          seenDsh.add(token)
          imported += 1
        }
      } else if (type === 'ds') {
        const token = typeof item.token === 'string' ? item.token.trim() : ''
        const uid = typeof item.uid === 'string' ? item.uid.trim() : ''
        if (!token || seenDs.has(token)) {
          continue
        }
        const result = addDsAccount(name || 'DS 网页账号', token, avatar, uid, true)
        if (result.ok) {
          seenDs.add(token)
          imported += 1
        }
      } else if (type === 'api') {
        const key = typeof item.key === 'string' ? item.key.trim() : ''
        if (!key || seenApi.has(key)) {
          continue
        }
        const baseUrl =
          typeof item.baseUrl === 'string' && item.baseUrl.trim()
            ? item.baseUrl.trim()
            : 'https://api.deepseek.com'
        const result = addApiAccount(name || '官方 API', key, baseUrl)
        if (result.ok) {
          seenApi.add(key)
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
