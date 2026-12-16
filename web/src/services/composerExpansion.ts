import { useEffect, useRef } from 'react'

type Listener = (progress: number) => void

const listeners = new Set<Listener>()
let proximity = 1

/** 当前距离页面底部的接近程度：1 为贴底展开，0 为远离底部折叠 */
export const getComposerProximity = (): number => proximity

export const setComposerProximity = (value: number): void => {
  const next = Math.max(0, Math.min(1, value))
  if (Math.abs(next - proximity) < 0.002) {
    return
  }
  proximity = next
  for (const listener of listeners) {
    try {
      listener(next)
    } catch {
      // 单个监听器异常不影响消息列表
    }
  }
}

export const subscribeComposerProximity = (listener: Listener): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 给输入框用：订阅接近程度但不触发 React 渲染，直接更新样式 */
export const useComposerProximity = (handler: (progress: number) => void): void => {
  const handlerRef = useRef(handler)
  handlerRef.current = handler
  useEffect(() => {
    const listener = (value: number) => handlerRef.current(value)
    const unsubscribe = subscribeComposerProximity(listener)
    listener(getComposerProximity())
    return unsubscribe
  }, [])
}
