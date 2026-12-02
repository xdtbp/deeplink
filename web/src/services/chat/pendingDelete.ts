import { create } from 'zustand'

/**
 * 离线删除标记：连不上同步服务器时，会话不立即删除，只记在这里。
 * 列表据此显示删除线，同步成功后由 relaySync 清除并真正删除本地数据。
 */
const KEY = 'chat-demo:pending-delete'

const load = (): string[] => {
  try {
    const raw = localStorage.getItem(KEY)
    const parsed = raw ? (JSON.parse(raw) as unknown) : []
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}

const save = (ids: string[]) => {
  try {
    localStorage.setItem(KEY, JSON.stringify(ids))
  } catch {
    // 配额满时忽略
  }
}

type PendingDeleteState = {
  ids: string[]
  mark: (id: string) => void
  clear: (id: string) => void
  clearAll: () => void
}

export const usePendingDelete = create<PendingDeleteState>((set) => ({
  ids: load(),
  mark: (id) =>
    set((state) => (state.ids.includes(id) ? state : { ids: [...state.ids, id] })),
  clear: (id) => set((state) => ({ ids: state.ids.filter((item) => item !== id) })),
  clearAll: () => set({ ids: [] }),
}))

usePendingDelete.subscribe((state) => save(state.ids))

export const isPendingDelete = (id: string): boolean => usePendingDelete.getState().ids.includes(id)
