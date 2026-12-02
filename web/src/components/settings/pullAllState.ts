import { create } from 'zustand'
import {
  pullAllSessionsToLocal,
  type PullAllProgress,
  type PullAllResult,
} from '../../services/chat/store.js'

/**
 * 「把全部对话拉到本地」的运行状态。
 *
 * 只有用户主动点按钮才会跑，不跟在开关后面自动触发：整库拉取会下载几百 MB 附件，
 * 不能替用户做决定。状态单独放一个 store，设置页的几个单元格共用同一份进度。
 */
type PullAllState = {
  running: boolean
  progress: PullAllProgress | null
  result: PullAllResult | null
  failed: boolean
  start: () => Promise<PullAllResult | null>
}

export const usePullAll = create<PullAllState>((set, get) => ({
  running: false,
  progress: null,
  result: null,
  failed: false,
  start: async () => {
    if (get().running) {
      return null
    }
    set({
      running: true,
      failed: false,
      result: null,
      progress: { phase: 'sessions', total: 0, done: 0, saved: 0, skipped: 0, failed: 0 },
    })
    try {
      const result = await pullAllSessionsToLocal((progress) => set({ progress }))
      set({ running: false, result, progress: null })
      return result
    } catch {
      set({ running: false, failed: true, progress: null })
      return null
    }
  },
}))
