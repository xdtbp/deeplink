import { create } from 'zustand'
import type { SourceId } from './types.js'

/**
 * v3 多源相关的浮层状态（详情 / 迁移 / 余额）。
 *
 * 会话列表、侧边栏、设置页都可以从这里打开浮层；浮层组件在 App 里统一挂载，
 * 避免各组件互相 import 造成循环依赖。
 */

export type SessionRef = { source: SourceId; id: string; title?: string }

export type TransferRequestState = {
  source: SourceId
  /** 单个会话或多选批量迁移 */
  sessionIds: string[]
  title: string
}

type ClientUiState = {
  meta: SessionRef | null
  transfer: TransferRequestState | null
  balance: { source: SourceId } | null
  openMeta: (ref: SessionRef) => void
  closeMeta: () => void
  openTransfer: (ref: TransferRequestState) => void
  closeTransfer: () => void
  openBalance: (source: SourceId) => void
  closeBalance: () => void
}

export const useClientUi = create<ClientUiState>((set) => ({
  meta: null,
  transfer: null,
  balance: null,
  openMeta: (ref) => set({ meta: ref }),
  closeMeta: () => set({ meta: null }),
  openTransfer: (ref) => set({ transfer: ref }),
  closeTransfer: () => set({ transfer: null }),
  openBalance: (source) => set({ balance: { source } }),
  closeBalance: () => set({ balance: null }),
}))