import { create } from 'zustand'
import { appPermissionGranted, requestAppPermission } from './appPermission.js'

/**
 * 相册最近照片缓存。
 *
 * 以前是每次点「+」才让原生一次性解码 12 张缩略图，面板要等、图还糊。
 * 现在：
 *  - 原生只负责「列 id」（不解码）与「单张预览」（解码 + LRU 缓存）；
 *  - 前端常驻一份 12 张的列表，定时比对 id，有新图就静默取一张、插到最前、挤掉最后一张；
 *  - 打开面板时直接用缓存渲染，动画结束后再比对一次，避免「刚拍的照片没出现」。
 */

export type CachedPhoto = {
  id: string
  /** 长边 512 的 JPEG data URI：格子是 80dp，这个分辨率足够锐利 */
  preview: string
}

const LIMIT = 12
const PREVIEW_SIZE = 512

type Bridge = {
  listRecentPhotos?: (limit: number) => string
  getPhotoPreview?: (id: string, size: number) => string
  getPhotoData?: (id: string) => string
  listRecentPhotosAsync?: (limit: number) => Promise<string>
  getPhotoPreviewAsync?: (id: string, size: number) => Promise<string>
  getPhotoDataAsync?: (id: string) => Promise<string>
  /** 老接口，兜底用 */
  getRecentPhotos?: (limit: number) => string
}

const bridge = () =>
  (window as unknown as { AndroidMedia?: Bridge }).AndroidMedia ?? undefined

const readPreview = async (id: string): Promise<string> => {
  const api = bridge()
  if (!api) {
    return ''
  }
  try {
    if (api.getPhotoPreviewAsync) {
      return (await api.getPhotoPreviewAsync(id, PREVIEW_SIZE)) || ''
    }
    return api.getPhotoPreview?.(id, PREVIEW_SIZE) ?? ''
  } catch {
    return ''
  }
}

type PhotoCacheState = {
  photos: CachedPhoto[]
  /** 本轮新增的 id，用来播「插入 + 后移」动画 */
  fresh: string[]
  /** 缓存第一次填充完成 */
  ready: boolean
  /** 相册读取权限：未知 / 已授权 / 被拒绝（面板里给一个重新授权入口） */
  permission: 'unknown' | 'granted' | 'denied'
}

export const usePhotoCache = create<PhotoCacheState>(() => ({
  photos: [],
  fresh: [],
  ready: false,
  permission: appPermissionGranted('media') ? 'granted' : 'unknown',
}))

const parseList = (raw: string): { id: string }[] => {
  try {
    const list = JSON.parse(raw || '[]')
    return Array.isArray(list) ? (list as { id: string }[]) : []
  } catch {
    return []
  }
}

const releasePhotoPreviews = () => {
  queue.length = 0
  usePhotoCache.setState({ photos: [], fresh: [], ready: false })
}

if (typeof window !== 'undefined') {
  const memoryHolder = window as unknown as { __dsMemoryTrim?: () => void }
  const previousTrim = memoryHolder.__dsMemoryTrim
  memoryHolder.__dsMemoryTrim = () => {
    previousTrim?.()
    releasePhotoPreviews()
  }
}

/** 待解码的预览：异步逐张来，别在启动时一口气解 12 张，也不阻塞主线程 */
const queue: string[] = []
let pumping = false

/** 每次最多解几张，解完让出主线程 */
const PER_TICK = 3

const pump = () => {
  if (pumping) {
    return
  }
  pumping = true
  const step = async () => {
    for (let i = 0; i < PER_TICK; i++) {
      const id = queue.shift()
      if (!id) {
        break
      }
      const preview = await readPreview(id)
      if (!preview || document.hidden) {
        continue
      }
      const { photos, ready, fresh } = usePhotoCache.getState()
      if (photos.some((photo) => photo.id === id)) {
        continue
      }
      usePhotoCache.setState({
        // 新图插到最前，挤掉最后一张
        photos: [{ id, preview }, ...photos].slice(0, LIMIT),
        fresh: ready ? [id, ...fresh.filter((item) => item !== id)].slice(0, 3) : [],
        ready: true,
      })
    }
    if (queue.length > 0 && !document.hidden) {
      window.setTimeout(() => {
        void step()
      }, 8)
    } else {
      pumping = false
    }
  }
  void step()
}

/**
 * 与相册比对一次：只做「查 id + 排队」，真正的解码分帧进行。
 * @returns 是否有新增（调用方据此播动画）
 */
let refreshInFlight: Promise<boolean> | null = null

const refreshPhotosInner = async (): Promise<boolean> => {
  const api = bridge()
  if (!api) {
    return false
  }
  // 权限结果有缓存：避免 8 秒轮询每次都走同步桥；面板打开时 ensurePhotoPermission 会重新确认
  const state = usePhotoCache.getState()
  const granted = state.permission === 'granted' ? true : appPermissionGranted('media')
  // 没有相册读取权限时原生查询只会返回空列表，先别做无用功
  if (!granted) {
    if (state.permission !== 'denied') {
      usePhotoCache.setState({ permission: 'denied' })
    }
    return false
  }
  if (state.permission !== 'granted') {
    usePhotoCache.setState({ permission: 'granted' })
  }
  // 优先用轻量的 id 列表；老原生只有 getRecentPhotos 时退回旧接口
  let rawList = ''
  try {
    if (api.listRecentPhotosAsync) {
      rawList = await api.listRecentPhotosAsync(LIMIT)
    } else if (api.listRecentPhotos) {
      rawList = api.listRecentPhotos(LIMIT)
    } else {
      rawList = api.getRecentPhotos?.(LIMIT) ?? ''
    }
  } catch {
    return false
  }
  const ids = parseList(rawList).map((item) => item.id)
  if (ids.length === 0) {
    const current = usePhotoCache.getState()
    if (current.photos.length > 0 || current.fresh.length > 0) {
      usePhotoCache.setState({ photos: [], fresh: [] })
    }
    if (!current.ready) {
      usePhotoCache.setState({ ready: true })
    }
    return false
  }

  const { photos, ready } = usePhotoCache.getState()
  const known = new Map(photos.map((photo) => [photo.id, photo]))
  // 顺序跟着相册走；已解码的保留，缺的排队
  const next: CachedPhoto[] = []
  const missing: string[] = []
  for (const id of ids) {
    const cached = known.get(id)
    if (cached) {
      next.push(cached)
    } else if (!missing.includes(id)) {
      missing.push(id)
    }
  }
  const changed = next.length !== photos.length || next.some((photo, i) => photo.id !== photos[i]?.id)
  if (changed) {
    usePhotoCache.setState({ photos: next })
  }
  if (!ready) {
    usePhotoCache.setState({ ready: true })
  }
  for (const id of missing) {
    if (!queue.includes(id)) {
      queue.push(id)
    }
  }
  if (missing.length > 0) {
    pump()
  }
  return missing.length > 0
}

export const refreshPhotos = (): Promise<boolean> => {
  if (refreshInFlight) {
    return refreshInFlight
  }
  const task = refreshPhotosInner()
  refreshInFlight = task.finally(() => {
    refreshInFlight = null
  })
  return refreshInFlight
}

/** 打开面板前调用：把当前列表读进缓存（解码同样分帧） */
export const hydratePhotos = (): void => {
  void refreshPhotos()
}

/** 用户主动点了「允许访问相册」：不管之前拒绝过都再申请一次 */
export const requestPhotoPermission = async (): Promise<boolean> => {
  if (appPermissionGranted('media')) {
    usePhotoCache.setState({ permission: 'granted' })
    void refreshPhotos()
    return true
  }
  const granted = await requestAppPermission('media')
  usePhotoCache.setState({ permission: granted ? 'granted' : 'denied' })
  if (granted) {
    void refreshPhotos()
  }
  return granted
}

let mediaAsked = false

/**
 * 打开「+」面板时调用：已授权就直接读相册；没授权则自动申请一次。
 * 被拒绝后不再每次打开都弹系统框，改由面板里的「允许访问相册」按钮再次申请。
 */
export const ensurePhotoPermission = async (): Promise<boolean> => {
  if (appPermissionGranted('media')) {
    usePhotoCache.setState({ permission: 'granted' })
    void refreshPhotos()
    return true
  }
  if (mediaAsked) {
    usePhotoCache.setState({ permission: 'denied' })
    return false
  }
  mediaAsked = true
  return requestPhotoPermission()
}

let timer: number | null = null

/** 常驻轮询：应用在前台时每 8 秒比对一次，新照片静默进缓存 */
export const startPhotoWatcher = (intervalMs = 8_000) => {
  if (timer !== null || !bridge()) {
    return
  }
  // 常驻预加载：尽早把最近照片缩略图填进缓存，打开「+」面板时直接显示
  window.setTimeout(() => {
    const warmup = () => {
      void refreshPhotos()
    }
    const idle = (
      window as unknown as {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void
      }
    ).requestIdleCallback
    if (idle) {
      idle(warmup, { timeout: 1200 })
    } else {
      warmup()
    }
  }, 200)
  timer = window.setInterval(() => {
    if (!document.hidden) {
      void refreshPhotos()
    }
  }, intervalMs)
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      // 退到后台时释放已解码的预览图（data URI），回前台由刷新逻辑按需重新填充
      releasePhotoPreviews()
      return
    }
    void refreshPhotos()
  })
  window.addEventListener('focus', () => {
    void refreshPhotos()
  })
}
