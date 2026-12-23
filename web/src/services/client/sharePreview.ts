import { create } from 'zustand'

export type SharePreviewItem = {
  url: string
  name: string
  width?: number
  height?: number
  /** blob: 预览在关闭时需要主动释放 */
  revoke?: boolean
}

type SharePreviewState = {
  item: SharePreviewItem | null
}

export const useSharePreview = create<SharePreviewState>(() => ({ item: null }))

const release = (item: SharePreviewItem | null) => {
  if (item?.revoke && item.url.startsWith('blob:')) {
    try {
      URL.revokeObjectURL(item.url)
    } catch {
      // 忽略释放失败
    }
  }
}

export const openSharePreview = (item: SharePreviewItem) => {
  const previous = useSharePreview.getState().item
  if (previous && previous.url !== item.url) {
    release(previous)
  }
  useSharePreview.setState({ item })
}

export const closeSharePreview = () => {
  const previous = useSharePreview.getState().item
  useSharePreview.setState({ item: null })
  // 等关闭动画播完再释放 blob，避免退出过程中图片提前消失
  if (previous?.revoke) {
    window.setTimeout(() => release(previous), 320)
  }
}

type SharePreviewWindow = {
  __dsShareImagePreview?: (raw: string) => void
  __dsShareImageDone?: (ok: boolean) => void
}

type PendingFallback = { run: () => Promise<void>; timer: number }

let pendingFallback: PendingFallback | null = null

export const armShareImageFallback = (run: () => Promise<void>, timeoutMs = 55_000) => {
  clearShareImageFallback()
  const timer = window.setTimeout(() => {
    if (!pendingFallback || pendingFallback.timer !== timer) {
      return
    }
    pendingFallback = null
    void run().catch(() => undefined)
  }, timeoutMs)
  pendingFallback = { run, timer }
}

export const clearShareImageFallback = () => {
  if (!pendingFallback) {
    return
  }
  window.clearTimeout(pendingFallback.timer)
  pendingFallback = null
}

/** 接收原生离屏渲染完成的回调，弹出手机底部弹窗 / 平板右侧预览面板 */
export const installSharePreviewBridge = () => {
  const holder = window as unknown as SharePreviewWindow
  holder.__dsShareImagePreview = (raw: string) => {
    try {
      const payload = JSON.parse(raw) as {
        ok?: boolean
        url?: string
        name?: string
        width?: number
        height?: number
      }
      if (!payload?.ok || !payload.url) {
        return
      }
      openSharePreview({
        url: payload.url,
        name: payload.name || 'deepseek-share.png',
        width: payload.width,
        height: payload.height,
      })
    } catch {
      // 忽略异常回调
    }
  }
  holder.__dsShareImageDone = (ok: boolean) => {
    const pending = pendingFallback
    pendingFallback = null
    if (pending) {
      window.clearTimeout(pending.timer)
    }
    if (!ok && pending) {
      void pending.run().catch(() => undefined)
    }
  }
  return () => {
    clearShareImageFallback()
    if (holder.__dsShareImagePreview) {
      delete holder.__dsShareImagePreview
    }
    if (holder.__dsShareImageDone) {
      delete holder.__dsShareImageDone
    }
  }
}
