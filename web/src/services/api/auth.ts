import { useAccount } from '../account.js'
import { useSettings } from '../settings.js'
import { ensureRelayToken, isKindDisabled, normalizeUrl, relayFor, relayKey, type ApiKind } from '../relay.js'

/**
 * 官方接口的鉴权头。
 *
 * 三条通道：
 * - API Key：`x-api-key`（Anthropic 兼容）/ `Authorization: Bearer`（OpenAI 兼容与工具接口）
 * - Harness 账号：`x-dsh-auth-token`，令牌由原生侧在登录后保存
 * - 中继：`x-relay-token` 用来过中继自己的鉴权，Authorization / x-api-key 继续留给上游 Key，
 *   这样中继无论有没有配服务端 Key 都能工作。
 */

export type AuthStyle = 'anthropic' | 'bearer'

/** 本地账号强制走指定凭证，不经过中继 */
export type LocalAuthOverride = {
  mode: 'account' | 'apikey'
  token?: string
  apiKey?: string
  baseUrl?: string | null
}

/** 本地源当前账号的凭证：上传附件/解析等没有显式 override 的调用也跟随它 */
let ambientLocalAuth: LocalAuthOverride | null = null
export const setAmbientLocalAuth = (auth: LocalAuthOverride | null) => {
  ambientLocalAuth = auth
}

/** 当前是否走账号通道，并且确实拿到了令牌 */
export const usingAccountAuth = (): boolean =>
  useSettings.getState().authRoute === 'account' && useAccount.getState().token !== ''

const FILES_BETA = 'files-api-2025-04-14'

/**
 * 解析一次请求要用的地址与鉴权头。
 *
 * 返回值里的 base 是「拼接口路径的前缀」：直连时是空串（调用方用 API_ORIGIN），
 * 走中继时是中继的转发前缀；接口路径（/anthropic/v1/messages 等）两边完全一致。
 */
export const resolveAuth = async (
  kind: ApiKind,
  apiKey: string,
  style: AuthStyle,
  beta = false,
  override?: LocalAuthOverride | null
): Promise<{ base: string | null; headers: Record<string, string> }> => {
  const activeOverride = override ?? ambientLocalAuth
  // 本地账号选定了凭证：直连该账号，不走中继路由
  if (activeOverride) {
    const headers: Record<string, string> = {}
    if (activeOverride.mode === 'account' && activeOverride.token) {
      headers['x-dsh-auth-token'] = activeOverride.token
    } else if (activeOverride.apiKey) {
      if (style === 'anthropic') {
        headers['x-api-key'] = activeOverride.apiKey
      } else {
        headers.authorization = `Bearer ${activeOverride.apiKey}`
      }
    }
    if (beta) {
      headers['anthropic-beta'] = FILES_BETA
    }
    return {
      base: activeOverride.baseUrl ? activeOverride.baseUrl.trim().replace(/\/+$/, '') : null,
      headers,
    }
  }
  // 用户把这路接口关掉了：直接拒绝，不要偷偷回落到别的通道
  if (isKindDisabled(kind)) {
    throw new Error('此接口已被禁用')
  }
  const relay = relayFor(kind)
  if (relay) {
    // 令牌快过期时先换一张新的，避免聊到一半 401
    const ready = await ensureRelayToken(relay)
    const headers: Record<string, string> = { 'x-relay-token': relayKey(ready) }
    if (usingAccountAuth()) {
      // 账号模式 + 走中继：用中继托管的那份账号，客户端不再各带一份令牌
      headers['x-relay-dsh'] = 'default'
    } else if (apiKey) {
      // 中继没配服务端 Key 时，上游用的是这枚客户端 Key
      if (style === 'anthropic') {
        headers['x-api-key'] = apiKey
      } else {
        headers.authorization = `Bearer ${apiKey}`
      }
    }
    if (beta) {
      headers['anthropic-beta'] = FILES_BETA
    }
    return { base: `${normalizeUrl(ready.url)}/api/v1/proxy`, headers }
  }

  const headers: Record<string, string> = {}
  if (usingAccountAuth()) {
    headers['x-dsh-auth-token'] = useAccount.getState().token
  } else if (style === 'anthropic') {
    headers['x-api-key'] = apiKey
  } else {
    headers.authorization = `Bearer ${apiKey}`
  }
  if (beta) {
    headers['anthropic-beta'] = FILES_BETA
  }
  return { base: null, headers }
}

/** Anthropic 兼容接口（messages / files）的鉴权头（同步版，供不支持异步的调用点使用） */
export const messageAuthHeaders = (
  apiKey: string,
  beta: boolean,
  override?: LocalAuthOverride | null
): Record<string, string> => {
  const activeOverride = override ?? ambientLocalAuth
  if (activeOverride) {
    const headers: Record<string, string> = {}
    if (activeOverride.mode === 'account' && activeOverride.token) {
      headers['x-dsh-auth-token'] = activeOverride.token
    } else if (activeOverride.apiKey) {
      headers['x-api-key'] = activeOverride.apiKey
    }
    if (beta) headers['anthropic-beta'] = FILES_BETA
    return headers
  }
  if (isKindDisabled('chat')) {
    throw new Error('此接口已被禁用')
  }
  const headers: Record<string, string> = {}
  if (usingAccountAuth()) {
    headers['x-dsh-auth-token'] = useAccount.getState().token
  } else {
    headers['x-api-key'] = apiKey
  }
  if (beta) {
    headers['anthropic-beta'] = FILES_BETA
  }
  return headers
}

/** OpenAI 兼容与工具接口（asr / tts / balance）的鉴权头（同步版） */
export const bearerAuthHeaders = (
  apiKey: string,
  override?: LocalAuthOverride | null
): Record<string, string> => {
  const activeOverride = override ?? ambientLocalAuth
  if (activeOverride) {
    return activeOverride.mode === 'account' && activeOverride.token
      ? { 'x-dsh-auth-token': activeOverride.token }
      : { Authorization: `Bearer ${activeOverride.apiKey ?? apiKey}` }
  }
  return usingAccountAuth()
    ? { 'x-dsh-auth-token': useAccount.getState().token }
    : { Authorization: `Bearer ${apiKey}` }
}
