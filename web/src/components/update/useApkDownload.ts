import { useCallback, useEffect, useSyncExternalStore } from 'react'

/** 应用内更新的各个阶段：由原生侧通过 window.__dsApkProgress 推进 */
export type ApkPhase = 'idle' | 'downloading' | 'ready' | 'install' | 'permission' | 'error'

/** 原生安装相关桥；老版本 APK 里没有这些方法，所以要逐项探测 */
type ApkBridge = {
  downloadApk?: (url: string, name: string) => boolean
  installUpdate?: () => void
  openInstallSettings?: () => void
}

const bridge = (): ApkBridge | undefined => (window as unknown as { AndroidApp?: ApkBridge }).AndroidApp

/** 当前外壳是否支持应用内下载安装；不支持时只能打开浏览器下载页 */
export const canDownloadApk = (): boolean => typeof bridge()?.downloadApk === 'function'

type ApkSnapshot = {
  phase: ApkPhase
  received: number
  total: number
}

let snapshot: ApkSnapshot = { phase: 'idle', received: 0, total: 0 }
const listeners = new Set<() => void>()

const updateSnapshot = (patch: Partial<ApkSnapshot>) => {
  snapshot = { ...snapshot, ...patch }
  listeners.forEach((listener) => listener())
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

const getSnapshot = () => snapshot

type ApkProgressHolder = {
  __dsApkProgress?: (phase: ApkPhase, received: number, total: number) => void
}

const onApkProgress = (phase: ApkPhase, received: number, total: number) => {
  updateSnapshot({
    phase,
    received: Number.isFinite(received) ? received : 0,
    total: Number.isFinite(total) ? total : 0,
  })
}

/** 回调挂到全局只安装一次；组件卸载后仍保留进度，重新打开界面能接着显示 */
const ensureBridge = () => {
  if (typeof window === 'undefined') {
    return
  }
  ;(window as unknown as ApkProgressHolder).__dsApkProgress = onApkProgress
}

const inProgress = (phase: ApkPhase) =>
  phase === 'downloading' || phase === 'ready' || phase === 'install' || phase === 'permission'

/**
 * 应用内更新：调原生下载 APK 并调起系统安装器。
 * 进度由原生侧回调 `window.__dsApkProgress(phase, received, total)` 推进；
 * 授权「安装未知应用」后原生会自动续上，这里只负责给用户展示和补按钮。
 */
export const useApkDownload = () => {
  const { phase, received, total } = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  useEffect(() => {
    ensureBridge()
  }, [])

  /** 让原生开始下载；返回 false 表示没起来（界面显示失败并给浏览器兜底） */
  const start = useCallback((url: string, name: string): boolean => {
    if (!url) {
      updateSnapshot({ phase: 'error', received: 0, total: 0 })
      return false
    }
    if (inProgress(snapshot.phase)) {
      return false
    }
    ensureBridge()
    updateSnapshot({ phase: 'downloading', received: 0, total: 0 })
    const started = bridge()?.downloadApk?.(url, name) ?? false
    if (!started) {
      updateSnapshot({ phase: 'error', received: 0, total: 0 })
    }
    return started
  }, [])

  /** 已经下载好、但上一轮被授权流程挡住时，重新调起安装器 */
  const retryInstall = useCallback(() => {
    bridge()?.installUpdate?.()
  }, [])

  /** 跳到「安装未知应用」授权页 */
  const openSettings = useCallback(() => {
    bridge()?.openInstallSettings?.()
  }, [])

  const percent = total > 0 ? Math.min(100, Math.round((received * 100) / total)) : 0

  return { phase, received, total, percent, start, retryInstall, openSettings }
}

/** 字节数转成人看的体积：0（未知）给空串，别让界面出现「0 B」 */
export const formatBytes = (bytes: number): string =>
  bytes <= 0
    ? ''
    : bytes < 1024 * 1024
      ? `${Math.max(1, Math.round(bytes / 1024))} KB`
      : `${(bytes / (1024 * 1024)).toFixed(1)} MB`
