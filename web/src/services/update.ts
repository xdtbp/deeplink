export const GITHUB_OWNER = 'xdtbp'
export const GITHUB_REPO = 'deeplink'
export const GITHUB_HOME = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}`

/** Gitee 镜像仓库：国内直连可达，作为默认下载入口 */
export const GITEE_OWNER = 'xdtbp'
export const GITEE_REPO = 'deeplink'
export const GITEE_HOME = `https://gitee.com/${GITEE_OWNER}/${GITEE_REPO}`

const GITHUB_LATEST = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`
const GITEE_LATEST = `https://gitee.com/api/v5/repos/${GITEE_OWNER}/${GITEE_REPO}/releases/latest`

/** 单个源最多等 6 秒：GitHub 在国内常常超时，Gitee 通常很快 */
const TIMEOUT_MS = 6000

const SKIP_KEY = 'chat-demo:skip-version'

/** 当前版本号：优先从原生壳读取 versionName，回退到固定值 */
export const getAppVersion = (): string => {
  const bridge = (window as unknown as { AndroidApp?: { version?: () => string } }).AndroidApp
  try {
    const version = bridge?.version?.()
    if (version) {
      return version
    }
  } catch {
    /* 回退到默认 */
  }
  return '1.0.0'
}

/** 语义化版本比较：a > b 返回正数，a < b 返回负数，相等返回 0 */
export const compareVersion = (a: string, b: string): number => {
  const left = a.split('.').map((part) => Number.parseInt(part, 10) || 0)
  const right = b.split('.').map((part) => Number.parseInt(part, 10) || 0)
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0)
    if (diff !== 0) {
      return diff
    }
  }
  return 0
}

export type UpdateSource = 'gitee' | 'github'

export type UpdateLink = {
  source: UpdateSource
  url: string
}

export type UpdateInfo = {
  /** 线上版本不高于本地（无需更新） */
  upToDate: boolean
  version: string
  /** 首选下载页：Gitee 优先 */
  url: string
  /** 可用的下载页，Gitee 在前、GitHub 在后 */
  links: UpdateLink[]
  /** 版本号来自哪个源；用于排障日志 */
  source: UpdateSource
}

const releasePage = (source: UpdateSource, version: string): string =>
  source === 'gitee'
    ? `${GITEE_HOME}/releases/tag/v${version}`
    : `${GITHUB_HOME}/releases/tag/v${version}`

type LatestRelease = {
  source: UpdateSource
  version: string
  /** 接口返回的发行版页面，可能为空 */
  page: string
}

/** 读某个源的最新发行版；网络错误、超时、限流都当作「这个源没有结果」，不抛错 */
const fetchLatest = async (source: UpdateSource, endpoint: string): Promise<LatestRelease | null> => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const response = await fetch(endpoint, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    })
    if (!response.ok) {
      return null
    }
    const data = (await response.json()) as { tag_name?: unknown; html_url?: unknown }
    const tag = typeof data.tag_name === 'string' ? data.tag_name : ''
    const version = tag.replace(/^v/i, '').trim()
    if (!version) {
      return null
    }
    return {
      source,
      version,
      page: typeof data.html_url === 'string' ? data.html_url : '',
    }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 同时问 Gitee 和 GitHub：任一可用就能检查更新（国内 GitHub 经常连不上）。
 * 取两者中更高的版本；同版本优先采信 Gitee。
 */
export const checkUpdate = async (): Promise<UpdateInfo> => {
  const [gitee, github] = await Promise.all([
    fetchLatest('gitee', GITEE_LATEST),
    fetchLatest('github', GITHUB_LATEST),
  ])
  const available = [gitee, github].filter((item): item is LatestRelease => item !== null)
  if (available.length === 0) {
    throw new Error('no-source')
  }
  let best = available[0]
  for (const item of available.slice(1)) {
    if (compareVersion(item.version, best.version) > 0) {
      best = item
    }
  }
  const { version } = best
  // 两个入口都给出：Gitee 在前。某个源还没同步到该版本时仍给 tag 地址，
  // 因为发布流程会同时推两个仓库，比只留一个入口可用性更高。
  const links: UpdateLink[] = [
    {
      source: 'gitee',
      url: gitee && gitee.version === version && gitee.page ? gitee.page : releasePage('gitee', version),
    },
    {
      source: 'github',
      url: github && github.version === version && github.page ? github.page : releasePage('github', version),
    },
  ]
  return {
    upToDate: compareVersion(version, getAppVersion()) <= 0,
    version,
    url: links[0].url,
    links,
    source: best.source,
  }
}

/** 用户选择「跳过此版本」后记住，等更高版本出现时再提示 */
export const skippedVersion = (): string => {
  try {
    return localStorage.getItem(SKIP_KEY) ?? ''
  } catch {
    return ''
  }
}

export const skipVersion = (version: string) => {
  try {
    localStorage.setItem(SKIP_KEY, version)
  } catch {
    /* 存储不可用时本次会话内不再提示 */
  }
}
