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

/** 会话内多选分享：勾选若干「回答组」，底部出操作栏 */
export const useShareSelection = create<ShareSelectionState>((set, get) => ({
  active: false,
  closing: false,
  source: '',
  sessionId: '',
  selected: new Set(),
  link: '',
  busy: false,
  open: ({ source, sessionId, messageId }) =>
    set({
      active: true,
      closing: false,
      source,
      sessionId,
      selected: new Set(messageId ? [messageId] : []),
      link: '',
      busy: false,
    }),
  close: () => {
    set({ closing: true })
    const closingSession = get().sessionId
    window.setTimeout(() => {
      if (get().sessionId === closingSession) {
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
