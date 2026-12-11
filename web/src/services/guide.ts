import { create } from 'zustand'

/**
 * 设置里的「引导」入口：
 * - onboarding：重新跑一遍首次使用引导
 * - tour：界面高亮指引
 */
type GuideState = {
  onboarding: boolean
  tour: boolean
  startOnboarding: () => void
  finishOnboarding: () => void
  startTour: () => void
  endTour: () => void
}

export const useGuide = create<GuideState>((set) => ({
  onboarding: false,
  tour: false,
  startOnboarding: () => set({ onboarding: true, tour: false }),
  finishOnboarding: () => set({ onboarding: false }),
  startTour: () => set({ tour: true, onboarding: false }),
  endTour: () => set({ tour: false }),
}))
