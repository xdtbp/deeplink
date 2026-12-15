import { normalizeUrl, relayKey, syncServer, type RelayServer } from '../relay.js'
import { useSettings } from '../settings.js'
import type { ApiEnvelope, ClientErrorAction, ClientErrorBody } from './types.js'

/**
 * 中继客户端接口 v3 的请求层。
 *
 * - 所有接口都走 `{relay}/api/v1/client/*`，统一信封 `{ ok, data, error, meta }`；
 * - 鉴权只用中继密钥（`x-relay-token`），与旧接口一致；
 * - 失败统一抛 `ClientApiError`，带上 `code/status/retryable/details/actions`，UI 可直接展示 message。
 */

export class ClientApiError extends Error {
  code: string
  status: number
  retryable: boolean
  retryAfterMs?: number
  details?: Record<string, unknown>
  actions?: ClientErrorAction[]

  constructor(body: ClientErrorBody, status = 0) {
    super(body.message || body.code)
    this.name = 'ClientApiError'
    this.code = body.code
    this.status = status
    this.retryable = body.retryable === true
    this.retryAfterMs = body.retryAfterMs
    this.details = body.details
    this.actions = body.actions
  }
}

/**
 * 当前所有 /client 接口使用的中继：
 * 就是设置里选中的「中继服务器」；选「禁用」时返回 null，不再退回第一台。
 */
export const clientServer = (): RelayServer | null => syncServer()

export const hasClientServer = (): boolean => Boolean(clientServer())

export const requireClientServer = (): RelayServer => {
  const server = clientServer()
  if (!server) {
    throw new ClientApiError({ code: 'no_server', message: '尚未配置中继服务器', retryable: false })
  }
  if (!relayKey(server)) {
    throw new ClientApiError({ code: 'no_server_key', message: '请先填写中继密钥', retryable: false })
  }
  return server
}

/** 把服务端返回的相对地址（头像/附件/下载）补成可直连的绝对地址 */
export const absoluteUrl = (url: string | null | undefined, server?: RelayServer | null): string => {
  if (!url) {
    return ''
  }
  if (/^(https?:|data:|blob:)/i.test(url)) {
    return url
  }
  const base = normalizeUrl((server ?? clientServer())?.url ?? '')
  if (!base) {
    return url
  }
  return `${base}${url.startsWith('/') ? '' : '/'}${url}`
}

export const withQuery = (
  path: string,
  params: Record<string, string | number | boolean | null | undefined>
): string => {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') {
      continue
    }
    query.set(key, String(value))
  }
  const text = query.toString()
  return text ? `${path}?${text}` : path
}

type RequestOptions = {
  method?: string
  headers?: Record<string, string>
  body?: BodyInit | null
  server?: RelayServer | null
  timeoutMs?: number
  signal?: AbortSignal
}

const parseEnvelope = <T>(raw: string): ApiEnvelope<T> => {
  try {
    return JSON.parse(raw) as ApiEnvelope<T>
  } catch {
    throw new ClientApiError({ code: 'bad_response', message: '服务器返回了无效数据' })
  }
}

/** 发一个 v3 请求并返回 data；失败抛 ClientApiError */
export const clientRequest = async <T>(path: string, options: RequestOptions = {}): Promise<T> => {
  const server = options.server ?? requireClientServer()
  const base = normalizeUrl(server.url)
  const controller = new AbortController()
  const timeout = window.setTimeout(() => controller.abort(), options.timeoutMs ?? 15000)
  const onOuterAbort = () => controller.abort()
  options.signal?.addEventListener('abort', onOuterAbort, { once: true })
  try {
    let response: Response
    try {
      response = await fetch(`${base}${path}`, {
        method: options.method ?? 'GET',
        headers: {
          Accept: 'application/json',
          'x-relay-token': relayKey(server),
          'x-app-locale': useSettings.getState().locale,
          ...(options.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
          ...options.headers,
        },
        body: options.body ?? null,
        signal: controller.signal,
      })
    } catch (error) {
      if (controller.signal.aborted && !options.signal?.aborted) {
        throw new ClientApiError({ code: 'timeout', message: '请求超时，请检查中继连接', retryable: true })
      }
      throw new ClientApiError({
        code: 'network',
        message: '无法连接中继服务器，请检查地址与网络',
        retryable: true,
      })
    }
    const text = await response.text()
    if (!text) {
      if (response.ok) {
        throw new ClientApiError({ code: 'bad_response', message: '服务器返回了空响应' })
      }
      throw new ClientApiError(
        { code: `http_${response.status}`, message: `HTTP ${response.status}` },
        response.status
      )
    }
    const envelope = parseEnvelope<T>(text)
    if (envelope.ok === false || (envelope.ok !== true && envelope.error)) {
      const body: ClientErrorBody =
        envelope.error ?? { code: `http_${response.status}`, message: `HTTP ${response.status}` }
      throw new ClientApiError(body, response.status)
    }
    return (envelope.data ?? ({} as T)) as T
  } finally {
    window.clearTimeout(timeout)
    options.signal?.removeEventListener('abort', onOuterAbort)
  }
}

/** 需要原始响应体的场景（SSE 聊天、文件上传回包、任务下载） */
export const clientFetch = async (path: string, options: RequestOptions = {}): Promise<Response> => {
  const server = options.server ?? requireClientServer()
  const base = normalizeUrl(server.url)
  const headers = new Headers(options.headers)
  headers.set('x-relay-token', relayKey(server))
  headers.set('x-app-locale', useSettings.getState().locale)
  return fetch(`${base}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body ?? null,
    signal: options.signal,
  })
}

/** 任务产物下载地址（浏览器直接打开或 <a download>） */
export const jobDownloadUrl = (jobId: string): string => {
  const server = clientServer()
  return absoluteUrl(`/api/v1/client/jobs/${encodeURIComponent(jobId)}/download`, server)
}

/** 头像地址补全：服务端返回签名相对 URL */
export const avatarUrl = (url: string | null | undefined): string => absoluteUrl(url)

/** 把错误整理成可展示的文案（优先服务端中文 message） */
export const clientErrorMessage = (error: unknown): string => {
  if (error instanceof ClientApiError) {
    return error.message
  }
  if (error instanceof Error) {
    return error.message
  }
  return String(error)
}