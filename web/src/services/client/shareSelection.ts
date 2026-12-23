import { create } from 'zustand'
import type { SourceId } from './types.js'

type ShareSelectionState = {
  active: boolean
  closing: boolean
  source: SourceId | ''
  sessionId: string
  selected: Set<string>
  link: string
  busy: boolean
  open: (ref: { source: SourceId; sessionId: string; messageId?: string }) => void
  close: () => void
  toggle: (id: string) => void
  selectAll: (ids: string[]) => void
  setLink: (link: string) => void
  setBusy: (busy: boolean) => void
}

let closeTimer: number | null = null
const clearCloseTimer = () => {
  if (closeTimer !== null) {
    window.clearTimeout(closeTimer)
    closeTimer = null
  }
}

/** 会话内多选分享：勾选若干「回答组」，底部出操作栏 */
export const useShareSelection = create<ShareSelectionState>((set, get) => ({
  active: false,
  closing: false,
  source: '',
  sessionId: '',
  selected: new Set(),
  link: '',
  busy: false,
  open: ({ source, sessionId, messageId }) => {
    clearCloseTimer()
    set({
      active: true,
      closing: false,
      source,
      sessionId,
      selected: new Set(messageId ? [messageId] : []),
      link: '',
      busy: false,
    })
  },
  close: () => {
    if (!get().active || get().closing) {
      return
    }
    set({ closing: true })
    const closingSession = get().sessionId
    clearCloseTimer()
    closeTimer = window.setTimeout(() => {
      closeTimer = null
      if (get().sessionId === closingSession && get().closing) {
        set({ active: false, closing: false, selected: new Set(), link: '', busy: false })
      }
    }, 220)
  },
  toggle: (id) =>
    set((state) => {
      const next = new Set(state.selected)
      if (next.has(id)) {
        next.delete(id)
      } else {
        next.add(id)
      }
      return { selected: next, link: '' }
    }),
  selectAll: (ids) =>
    set((state) => ({
      selected: state.selected.size === ids.length ? new Set() : new Set(ids),
      link: '',
    })),
  setLink: (link) => set({ link }),
  setBusy: (busy) => set({ busy }),
}))
