import { useCallback, useEffect, useState } from 'react'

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

/**
 * 应用内更新：调原生下载 APK 并调起系统安装器。
 * 进度由原生侧回调 `window.__dsApkProgress(phase, received, total)` 推进；
 * 授权「安装未知应用」后原生会自动续上，这里只负责给用户展示和补按钮。
 */
export const useApkDownload = () => {
  const [phase, setPhase] = useState<ApkPhase>('idle')
  const [received, setReceived] = useState(0)
  const [total, setTotal] = useState(0)

  useEffect(() => {
    const holder = window as unknown as {
      __dsApkProgress?: (phase: ApkPhase, received: number, total: number) => void
    }
    holder.__dsApkProgress = (nextPhase, nextReceived, nextTotal) => {
      setPhase(nextPhase)
      setReceived(nextReceived)
      setTotal(nextTotal)
    }
    return () => {
      delete holder.__dsApkProgress
    }
  }, [])

  /** 让原生开始下载；返回 false 表示没起来（界面显示失败并给浏览器兜底） */
  const start = useCallback((url: string, name: string): boolean => {
    if (!url) {
      setPhase('error')
      return false
    }
    const started = bridge()?.downloadApk?.(url, name) ?? false
    if (!started) {
      setPhase('error')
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