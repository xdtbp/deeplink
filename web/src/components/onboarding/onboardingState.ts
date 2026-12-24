export const ONBOARDED_KEY = 'chat-demo:onboarded'

/** 是否已经完成首次引导 */
export const isOnboarded = (): boolean => {
  try {
    return localStorage.getItem(ONBOARDED_KEY) === 'true'
  } catch {
    return false
  }
}

export const markOnboarded = () => {
  try {
    localStorage.setItem(ONBOARDED_KEY, 'true')
  } catch {
    /* 隐私模式下写入失败时，本次会话内仍可正常使用 */
  }
}
