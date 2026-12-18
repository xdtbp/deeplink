import { useEffect, useRef, useState } from 'react'

/**
 * 流式 Markdown 按帧节流：内容变化时合并到下一帧渲染，既保持即时输出，
 * 又避免单帧内反复解析/重建 Markdown 造成的卡顿。
 */
export const useThrottleMarkdownRender = (content: string, enable: boolean) => {
  const [output, setOutput] = useState(content)
  const latestRef = useRef(content)
  latestRef.current = content
  const frameRef = useRef(0)
  const timerRef = useRef(0)
  const enableRef = useRef(enable)
  enableRef.current = enable

  useEffect(() => {
    if (!enable) {
      if (frameRef.current) {
        window.cancelAnimationFrame(frameRef.current)
        frameRef.current = 0
      }
      if (timerRef.current) {
        window.clearTimeout(timerRef.current)
        timerRef.current = 0
      }
      setOutput(content)
      return
    }
    if (frameRef.current || timerRef.current) {
      return
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = 0
      if (!enableRef.current) {
        return
      }
      frameRef.current = window.requestAnimationFrame(() => {
        frameRef.current = 0
        if (enableRef.current) {
          setOutput(latestRef.current)
        }
      })
    }, 16)
  }, [content, enable])

  useEffect(
    () => () => {
      if (frameRef.current) {
        window.cancelAnimationFrame(frameRef.current)
      }
      if (timerRef.current) {
        window.clearTimeout(timerRef.current)
      }
    },
    []
  )

  return enable ? output : content
}
