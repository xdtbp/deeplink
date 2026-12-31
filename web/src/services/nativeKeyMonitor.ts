export type NativeKeyPayload = {
  action: number
  keyCode: number
  keyCodeName: string
  scanCode: number
  metaState: number
  ctrl: boolean
  shift: boolean
  alt: boolean
  meta: boolean
  repeatCount: number
  eventTime: number
  deviceId: number
  unicodeChar: number
}

const listeners = new Set<(payload: NativeKeyPayload) => void>()

export const isNativeKeyPayload = (value: unknown): value is NativeKeyPayload => {
  if (!value || typeof value !== 'object') {return false}
  const raw = value as Record<string, unknown>
  return typeof raw.action === 'number' && typeof raw.keyCode === 'number'
}

export const subscribeNativeKeyEvents = (
  listener: (payload: NativeKeyPayload) => void
): (() => void) => {
  listeners.add(listener)
  const target = window as unknown as { __dsNativeKeyInput?: (value: unknown) => void }
  if (!target.__dsNativeKeyInput) {
    target.__dsNativeKeyInput = (value: unknown) => {
      if (!isNativeKeyPayload(value)) {return}
      for (const current of [...listeners]) {
        try {
          current(value)
        } catch {
          // 单个监听器异常不影响其他监听器
        }
      }
    }
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) {
      delete target.__dsNativeKeyInput
    }
  }
}

export const nativeKeyLabel = (payload: NativeKeyPayload): string => {
  switch (payload.keyCode) {
    case 59:
    case 60:
      return 'Shift'
    case 113:
    case 114:
      return 'Ctrl'
    case 57:
    case 58:
      return 'Alt'
    case 117:
    case 118:
      return 'Meta'
    case 66:
    case 160:
      return 'Enter'
    case 67:
      return 'Backspace'
    case 61:
      return 'Tab'
    case 62:
      return 'Space'
    case 111:
      return 'Esc'
    default:
      break
  }
  if (payload.keyCode >= 29 && payload.keyCode <= 54) {
    return String.fromCharCode(65 + (payload.keyCode - 29))
  }
  if (payload.keyCode >= 7 && payload.keyCode <= 16) {
    return String(payload.keyCode - 7)
  }
  const name = String(payload.keyCodeName || '').replace(/^KEYCODE_/, '')
  return name || String(payload.keyCode)
}
