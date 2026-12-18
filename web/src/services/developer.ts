import { create } from 'zustand'

const DEV_UNLOCKED_KEY = 'chat-demo:developer-unlocked'
const KEY_FLOAT_KEY = 'chat-demo:developer-key-float'
const LIQUID_FLOAT_KEY = 'chat-demo:developer-liquid-float'

const readFlag = (key: string) => {
  try {
    return localStorage.getItem(key) === '1'
  } catch {
    return false
  }
}

const writeFlag = (key: string, value: boolean) => {
  try {
    if (value) {
      localStorage.setItem(key, '1')
    } else {
      localStorage.removeItem(key)
    }
  } catch {
    // 存储不可用时仅本次会话生效
  }
}

type DeveloperState = {
  unlocked: boolean
  keyFloatEnabled: boolean
  liquidFloatEnabled: boolean
  unlockDeveloper: () => void
  lockDeveloper: () => void
  setKeyFloatEnabled: (enabled: boolean) => void
  setLiquidFloatEnabled: (enabled: boolean) => void
}

/** 隐藏的开发者选项状态：连点头像 5 次解锁，悬浮窗开关持久化 */
export const useDeveloper = create<DeveloperState>((set) => ({
  unlocked: readFlag(DEV_UNLOCKED_KEY),
  keyFloatEnabled: readFlag(KEY_FLOAT_KEY),
  liquidFloatEnabled: readFlag(LIQUID_FLOAT_KEY),
  unlockDeveloper: () => {
    writeFlag(DEV_UNLOCKED_KEY, true)
    set({ unlocked: true })
  },
  lockDeveloper: () => {
    writeFlag(DEV_UNLOCKED_KEY, false)
    writeFlag(KEY_FLOAT_KEY, false)
    writeFlag(LIQUID_FLOAT_KEY, false)
    set({ unlocked: false, keyFloatEnabled: false, liquidFloatEnabled: false })
  },
  setKeyFloatEnabled: (enabled) => {
    writeFlag(KEY_FLOAT_KEY, enabled)
    set({ keyFloatEnabled: enabled })
  },
  setLiquidFloatEnabled: (enabled) => {
    writeFlag(LIQUID_FLOAT_KEY, enabled)
    set({ liquidFloatEnabled: enabled })
  },
}))
